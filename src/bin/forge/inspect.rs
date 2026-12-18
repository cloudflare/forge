//! `forge inspect`, which prints what forge reads in a document.

mod inputs;

use std::io::{self, Write};
use std::path::PathBuf;

use forge::{Err, Forge, Method, Name};
use serde::Serializer;
use serde_json::{Value, json};

use inputs::{Inputs, extensions};

#[derive(clap::Args)]
pub struct Args {
    #[command(subcommand)]
    command: Command,
}

/// What `forge inspect` prints.
#[derive(clap::Subcommand)]
enum Command {
    /// Print the methods a document makes, as JSON.
    ///
    /// Each method has its group path and name, in kebab-case, as forge
    /// resolves them from x-forge-group-name, x-forge-method-name and the
    /// operationId, with its HTTP method and path.
    /// Run `forge normalize` first for other tools' extensions.
    Methods(Spec),
}

#[derive(clap::Args)]
struct Spec {
    /// Include resolved request types, headers, body contents, models and extensions.
    #[arg(long)]
    inputs: bool,

    /// The OpenAPI document, in YAML or JSON, or - to read it from standard
    /// input.
    spec: PathBuf,
}

pub fn run(args: Args) -> Result<(), Err> {
    match args.command {
        Command::Methods(Spec { spec, inputs }) => print(&super::read(&spec)?, inputs),
    }
}

/// Write one method at a time, in group order and by name within a group.
fn print(forge: &Forge, inputs: bool) -> Result<(), Err> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    let methods = forge
        .groups()
        .flat_map(|group| group.methods())
        .map(|m| method(m, inputs));
    serde_json::Serializer::pretty(&mut out).collect_seq(methods)?;
    writeln!(out)?;
    out.flush()?;
    Ok(())
}

fn method(method: Method<'_>, include_inputs: bool) -> Value {
    let mut entry = json!({
        "group": method.group().path().map(Name::kebab).collect::<Vec<_>>(),
        "name": method.name().kebab(),
        "method": method.http_method().as_str(),
        "path": method.path(),
        "hidden": method.is_hidden(),
        "deprecated": method.is_deprecated(),
        "availability": method.availability().map(|availability| availability.as_str()),
    });
    if !include_inputs {
        return entry;
    }
    let mut inputs = Inputs::new(method);
    entry["extensions"] = extensions(method.extensions());
    entry["request"] = method.request().map_or(Value::Null, |ty| inputs.ty(ty));
    entry["headers"] = method.headers().map_or(Value::Null, |object| inputs.object(object));
    entry["body"] = method.body().map_or(Value::Null, |body| inputs.body(body));
    entry["models"] = inputs.models();
    entry
}
