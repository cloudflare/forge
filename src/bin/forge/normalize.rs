//! `forge normalize`, which rewrites the extensions other tools' metadata is
//! written with into the native ones, in the files it is given. How one
//! document is rewritten is in [`document`].

mod document;
mod vendor;
mod walk;
mod yaml;

use std::collections::HashSet;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use forge::{Err, Syntax};

use document::{Normalized, Options, Report, normalize};
use vendor::Source;

/// What `forge normalize` is given, which says what it does in `main.rs`.
#[derive(clap::Args)]
pub struct Args {
    /// The OpenAPI documents, in YAML or JSON, as paths. A pattern such as
    /// `specs/*.yaml` is expanded by the shell. Each is written back in the
    /// syntax it is in. One document is printed to standard output,
    /// with nothing changed, unless `--write` is given. Or - to read one from
    /// standard input and print it.
    #[arg(required = true)]
    inputs: Vec<String>,
    /// Rewrite the files in place, each only if there is something to rewrite
    /// in it. Without it nothing is changed, and one document is printed.
    #[arg(short, long, conflicts_with = "check")]
    write: bool,
    /// Keep each key that is rewritten, beside the native key that replaces
    /// it, for what still reads the old one.
    #[arg(long)]
    leave_old_extensions: bool,
    /// Rewrite only keys from cloudflare, fern, or stainless. May be repeated.
    /// Without it, keys from every source are rewritten.
    #[arg(long = "from", value_parser = source, value_name = "SOURCE")]
    from: Vec<&'static dyn Source>,
    /// Say what would be rewritten, and write nothing. It fails if there is
    /// anything to rewrite, to check that documents are normalized.
    #[arg(long)]
    check: bool,
    /// Choose the output syntax. With --write, it must match every input.
    #[arg(
        long,
        value_enum,
        default_value = "preserve",
        conflicts_with = "check",
        value_name = "FORMAT"
    )]
    output_format: OutputFormat,
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum OutputFormat {
    Preserve,
    Json,
    Yaml,
}

/// A file to rewrite.
struct Input {
    /// The path it was given by, which is how it is named.
    shown: PathBuf,
    /// The file it is, with every link followed, which is what is read and
    /// written: a link stays a link, and a file given twice is rewritten once.
    real: PathBuf,
}

/// How a run says what it did.
#[derive(Clone, Copy)]
struct Say {
    check: bool,
    verbose: bool,
    /// Whether the document is printed to standard output, and no file is
    /// rewritten, so that is what is said.
    printed: bool,
}

pub fn run(args: Args) -> Result<(), Err> {
    let options = Options {
        output: match args.output_format {
            OutputFormat::Preserve => None,
            OutputFormat::Json => Some(Syntax::Json),
            OutputFormat::Yaml => Some(Syntax::Yaml),
        },
        leave_old_extensions: args.leave_old_extensions,
        sources: if args.from.is_empty() { vendor::ALL } else { &args.from },
    };
    let say = Say {
        check: args.check,
        verbose: crate::log::enabled(crate::log::Level::Info),
        printed: !args.write && !args.check,
    };
    if args.inputs.iter().any(|input| input == "-") {
        if args.inputs.len() > 1 {
            return Err("- cannot be given with other inputs".into());
        }
        if args.write {
            return Err("- cannot be given with --write: standard input is not a file to rewrite".into());
        }
        return filter(&options, say);
    }

    let files = unique_files(&args.inputs)?;
    if args.write
        && let Some(output) = options.output
    {
        for file in &files {
            let name = file.shown.display();
            if crate::syntax::for_file(&file.shown).map_err(|err| format!("{name}: {err}"))? != output {
                return Err(format!(
                    "{name}: --output-format must match the file syntax with --write. Redirect output to a new file to convert it."
                ).into());
            }
        }
    }
    if !args.write && !args.check {
        // Nothing is changed, so there is one document to print.
        let [file] = &files[..] else {
            return Err("several files are only rewritten with --write, or checked with --check".into());
        };
        return print_file(file, &options, say);
    }

    let (mut rewritten, mut unchanged, mut failed) = (0, 0, 0);
    // One file at a time: each is held as a tree of several times its size.
    for input in files {
        let name = input.shown.display().to_string();
        let result = rewrite(&input, &options, say).map_err(|err| format!("{name}: {err}"));
        match result {
            Ok(report) => {
                if report.changed() {
                    rewritten += 1;
                } else {
                    unchanged += 1;
                }
                print(&name, &report, say);
            }
            Err(err) => {
                failed += 1;
                eprintln!("forge: {err}");
            }
        }
    }
    let total = rewritten + unchanged;
    if failed > 0 {
        return Err(format!("{failed} {} could not be processed", plural(failed, "file", "files")).into());
    }
    if say.check {
        if rewritten > 0 {
            return Err(format!(
                "{rewritten} of {total} {} would be rewritten",
                plural(total, "file", "files")
            )
            .into());
        }
        eprintln!(
            "forge: {total} {} checked, none would be rewritten",
            plural(total, "file", "files")
        );
    } else {
        eprintln!(
            "forge: {total} {}: {rewritten} rewritten, {unchanged} unchanged",
            plural(total, "file", "files")
        );
    }
    Ok(())
}

/// Returns the compatibility source called `name`.
fn source(name: &str) -> Result<&'static dyn Source, String> {
    vendor::named(name)
        .ok_or_else(|| format!("unknown compatibility source {name:?}; expected cloudflare, fern, or stainless"))
}

/// Returns `one` if `n` is 1, and `many` if it is not.
fn plural<'a>(n: usize, one: &'a str, many: &'a str) -> &'a str {
    if n == 1 { one } else { many }
}

/// Rewrites the document read from standard input to standard output.
fn filter(options: &Options, say: Say) -> Result<(), Err> {
    let mut document = Vec::new();
    io::stdin().read_to_end(&mut document)?;
    let syntax = Syntax::of(&document);
    print_document(&document, syntax, "stdin", options, say)
}

/// Prints the document in the file to standard output, rewritten, and leaves
/// the file as it is.
fn print_file(input: &Input, options: &Options, say: Say) -> Result<(), Err> {
    let name = input.shown.display().to_string();
    let document = fs::read(&input.real).map_err(|err| format!("{name}: {err}"))?;
    let syntax = crate::syntax::for_file(&input.shown).map_err(|err| format!("{name}: {err}"))?;
    print_document(&document, syntax, &name, options, say)
}

/// Rewrites `document`, written in `syntax` and called `name`, to standard
/// output.
fn print_document(document: &[u8], syntax: Syntax, name: &str, options: &Options, say: Say) -> Result<(), Err> {
    let normalized = normalize(document, syntax, options, say.check).map_err(|err| format!("{name}: {err}"))?;
    if say.check {
        print(name, &normalized.report, say);
        if normalized.report.changed() {
            return Err("the document would be rewritten".into());
        }
        return Ok(());
    }
    let mut out = io::stdout().lock();
    match &normalized.document {
        Some(edited) => out.write_all(edited)?,
        None => out.write_all(document)?,
    }
    // Standard output is held until a line is whole, and what is left at the
    // end, which is all of a document that is one line, is not otherwise
    // known to have been written.
    out.flush()?;
    print(name, &normalized.report, say);
    Ok(())
}

/// Returns the files `inputs` name, each once. A path that is not there is
/// left for reading it to say so, and a pattern such as `specs/*.json` is for
/// the shell to expand, so one that was not is a path that is not there.
fn unique_files(inputs: &[String]) -> Result<Vec<Input>, Err> {
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    for input in inputs {
        if Path::new(input).is_dir() {
            return Err(format!("{input}: is a folder, not a file").into());
        }
        let shown = PathBuf::from(input);
        let real = fs::canonicalize(&shown).unwrap_or_else(|_| shown.clone());
        if seen.insert(Identity::of(&real)) {
            files.push(Input { shown, real });
        }
    }
    Ok(files)
}

/// Which file a path is, so that a file with more than one name, which a hard
/// link is, is found to be one and rewritten once.
#[derive(PartialEq, Eq, Hash)]
enum Identity {
    /// The device it is on, and where on it.
    #[cfg(unix)]
    Inode(u64, u64),
    Path(PathBuf),
}

impl Identity {
    fn of(real: &Path) -> Identity {
        #[cfg(unix)]
        if let Ok(metadata) = fs::metadata(real) {
            use std::os::unix::fs::MetadataExt;

            return Identity::Inode(metadata.dev(), metadata.ino());
        }
        Identity::Path(real.to_owned())
    }
}

/// Rewrites the file `input`, if it has a key to rewrite, and says what it
/// found, which is all it does when it is only checking.
fn rewrite(input: &Input, options: &Options, say: Say) -> Result<Report, Err> {
    let document = fs::read(&input.real)?;
    let syntax = crate::syntax::for_file(&input.shown)?;
    let Normalized { document, report } = normalize(&document, syntax, options, say.check)?;
    if let Some(edited) = &document {
        crate::file::replace_in_place(&input.real, edited)?;
    }
    Ok(report)
}

/// Says what was done to the document called `name`, and what was not.
fn print(name: &str, report: &Report, say: Say) {
    if report.changed() {
        let total: usize = report.migrated.values().sum();
        let keys = plural(total, "key", "keys");
        if say.check {
            eprintln!("{name}: would rewrite {total} {keys}");
        } else if say.printed {
            eprintln!("{name}: {total} {keys} rewritten in the output");
        } else {
            eprintln!("{name}: rewrote {total} {keys}");
        }
        if say.verbose {
            for (key, count) in &report.migrated {
                eprintln!("  {key}: {count}");
            }
            for (count, description) in report.details() {
                eprintln!("  {count} {description}");
            }
        }
    }
    for (key, &count) in &report.unsupported {
        let occurrences = plural(count, "occurrence", "occurrences");
        crate::log::warn!("{name}: unsupported extension {key} ({count} {occurrences}), left unchanged");
    }
}
