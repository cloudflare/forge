//! Normalizes one document, in YAML or JSON.
//!
//! The key a tool writes is looked up in the sources of [`super::vendor`], at
//! the kinds of OpenAPI object where its native replacement belongs. A key
//! elsewhere is left alone, since rewriting it would give it a meaning it did
//! not have.
//!
//! A native key is never replaced. When a document says the same thing with a
//! native key and another, the native one is kept.
//!
//! YAML edits are applied to the source only when they produce the same
//! document as the walk. Otherwise the writer uses the original [`YamlStyle`].

use std::collections::BTreeMap;

use forge::{Err, Syntax};
use serde::Serialize;
use serde_json::Value;
use serde_json::ser::PrettyFormatter;

use super::vendor::{Change, Detail, Source};
use super::{walk, yaml};
use crate::syntax::YamlStyle;

/// What [`normalize`] does.
#[derive(Clone, Copy)]
pub(super) struct Options<'a> {
    /// When absent, keep the input syntax.
    pub(super) output: Option<Syntax>,
    /// Keeps each key that is rewritten, beside the native key that replaces
    /// it, for what still reads the old one.
    pub(super) leave_old_extensions: bool,
    /// The compatibility sources whose keys are rewritten.
    pub(super) sources: &'a [&'static dyn Source],
}

/// What [`normalize`] did.
#[derive(Debug, Default)]
pub(super) struct Report {
    /// How many times each key was rewritten, or removed because a native key
    /// already said the same thing.
    pub(super) migrated: BTreeMap<String, usize>,
    /// How many times each unsupported key of a selected compatibility source
    /// was seen and left unchanged.
    pub(super) unsupported: BTreeMap<String, usize>,
    details: BTreeMap<Detail, usize>,
}

impl Report {
    /// Returns whether the document is different from what it was.
    pub(super) fn changed(&self) -> bool {
        !self.migrated.is_empty()
    }

    /// Returns the additional descriptions of changes, and how many times
    /// each happened.
    pub(super) fn details(&self) -> impl Iterator<Item = (usize, &'static str)> + '_ {
        self.details.iter().map(|(detail, count)| {
            let description = if *count == 1 { detail.one } else { detail.many };
            (*count, description)
        })
    }

    pub(super) fn record(&mut self, original: &str, change: Change) {
        *self.migrated.entry(original.to_owned()).or_insert(0) += 1;
        if let Some(detail) = change.detail {
            *self.details.entry(detail).or_insert(0) += 1;
        }
    }

    pub(super) fn record_unsupported(&mut self, key: &str) {
        *self.unsupported.entry(key.to_string()).or_insert(0) += 1;
    }
}

/// A document after [`normalize`].
#[derive(Debug)]
pub(super) struct Normalized {
    /// The bytes to write, absent when checking or when nothing changed.
    pub(super) document: Option<Vec<u8>>,
    /// What was done to it.
    pub(super) report: Report,
}

/// Rewrites the keys of `document`, written in `syntax`, that a native key
/// replaces.
pub(super) fn normalize(
    document: &[u8],
    syntax: Option<Syntax>,
    options: &Options,
    check: bool,
) -> Result<Normalized, Err> {
    let (syntax, mut value): (_, Value) = match syntax {
        Some(syntax) => (syntax, syntax.read(document)?),
        None => Syntax::parse(document)?,
    };
    let mut edits = Vec::new();
    let output = options.output.unwrap_or(syntax);
    let record = !check && syntax == Syntax::Yaml && output == Syntax::Yaml;
    let report = walk::walk(&mut value, options, record.then_some(&mut edits));
    if check || (output == syntax && !report.changed()) {
        return Ok(Normalized { document: None, report });
    }
    let document = match (syntax, output) {
        (Syntax::Json, Syntax::Yaml) => YamlStyle::default().write(&value)?.into_bytes(),
        (Syntax::Yaml, Syntax::Json) => {
            let mut json = serde_json::to_vec_pretty(&value)?;
            json.push(b'\n');
            json
        }
        (Syntax::Json, Syntax::Json) => encode_json(&value, document)?,
        (Syntax::Yaml, Syntax::Yaml) => match yaml::surgical(document, &edits) {
            Some(bytes) if Syntax::Yaml.read::<Value>(&bytes).is_ok_and(|parsed| parsed == value) => bytes,
            _ => encode_yaml(&value, document)?,
        },
    };
    Ok(Normalized {
        document: Some(document),
        report,
    })
}

/// Encodes `document` as the YAML `original` was written, as far as that is
/// known: in its [`YamlStyle`], and starting with `---` if it did.
fn encode_yaml(document: &Value, original: &[u8]) -> Result<Vec<u8>, Err> {
    let yaml = YamlStyle::of(original).write(document)?;
    let starts = original
        .split(|&byte| byte == b'\n')
        .map(|line| line.trim_ascii_end())
        .find(|line| !line.is_empty() && !line.starts_with(b"#"));
    let mut out = Vec::with_capacity(yaml.len() + 4);
    let marked = starts.is_some_and(|line| {
        line.strip_prefix(b"---")
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(b" ") || rest.starts_with(b"\t"))
    });
    if marked && !yaml.starts_with("---") {
        out.extend_from_slice(b"---\n");
    }
    out.extend_from_slice(yaml.as_bytes());
    Ok(out)
}

/// Encodes `document` as the JSON `original` was written, as far as that is
/// known: with its indentation, which is that of the first line that is
/// indented, on one line if it was, and with a newline at the end if it had
/// one.
fn encode_json(document: &Value, original: &[u8]) -> Result<Vec<u8>, Err> {
    let mut out = Vec::with_capacity(original.len() + original.len() / 16);
    match indentation(original) {
        Some(indent) => {
            let mut serializer = serde_json::Serializer::with_formatter(&mut out, PrettyFormatter::with_indent(indent));
            document.serialize(&mut serializer)?;
        }
        None => serde_json::to_writer(&mut out, document)?,
    }
    if original.ends_with(b"\n") {
        out.push(b'\n');
    }
    Ok(out)
}

/// Returns what `original` is indented with, or none if it is on one line.
fn indentation(original: &[u8]) -> Option<&[u8]> {
    let first = original.iter().position(|&byte| byte == b'\n')?;
    for line in original[first + 1..].split(|byte| *byte == b'\n') {
        let blanks = line.iter().take_while(|byte| matches!(byte, b' ' | b'\t')).count();
        if blanks > 0 && blanks < line.len() {
            return Some(&line[..blanks]);
        }
    }
    Some(b"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_indentation_is_that_of_the_first_line_that_is_indented() {
        assert_eq!(indentation(b"{\n  \"a\": {\n      \"b\": 1\n  }\n}"), Some(&b"  "[..]));
        assert_eq!(indentation(b"{\n\t\"a\": 1\n}"), Some(&b"\t"[..]));
        assert_eq!(indentation(b"{\n    \"a\": 1\n}"), Some(&b"    "[..]));
    }

    #[test]
    fn a_document_on_one_line_is_written_on_one_line() {
        assert_eq!(indentation(br#"{"a":1}"#), None);
        assert_eq!(
            encode_json(&serde_json::json!({"a": 1, "b": [1, 2]}), br#"{"a":1}"#).unwrap(),
            br#"{"a":1,"b":[1,2]}"#
        );
    }

    #[test]
    fn a_document_with_no_indented_line_is_written_with_none() {
        assert_eq!(indentation(b"{\n\"a\": 1\n}\n"), Some(&b""[..]));
    }

    #[test]
    fn a_blank_line_with_spaces_is_not_the_indentation() {
        assert_eq!(indentation(b"{\n   \n  \"a\": 1\n}"), Some(&b"  "[..]));
    }

    #[test]
    fn yaml_is_written_as_yaml_in_the_style_it_was_in() {
        let original = b"# The pets.\n---\npaths:\n    /a:\n        get:\n            tags:\n            - a\n";
        let document = serde_json::json!({"paths": {"/a": {"get": {"tags": ["a"], "x-forge-hidden": true}}}});
        assert_eq!(
            String::from_utf8(encode_yaml(&document, original).unwrap()).unwrap(),
            "---\npaths:\n    /a:\n        get:\n            tags:\n            - a\n            x-forge-hidden: true\n"
        );
    }

    #[test]
    fn a_document_marked_with_a_comment_on_the_line_is_still_marked() {
        let document = serde_json::json!({"a": 1});
        for original in [&b"--- # pets\na: 1\n"[..], b"---\ta: 1\n", b"---\na: 1\n"] {
            let yaml = encode_yaml(&document, original).unwrap();
            assert!(yaml.starts_with(b"---\n"), "{}", String::from_utf8_lossy(&yaml));
        }
        assert!(!encode_yaml(&document, b"---x: 1\n").unwrap().starts_with(b"---"));
    }

    #[test]
    fn the_newline_at_the_end_is_kept_if_there_was_one() {
        let document = serde_json::json!({"a": 1});
        assert!(encode_json(&document, b"{\n  \"a\": 1\n}\n").unwrap().ends_with(b"}\n"));
        assert!(encode_json(&document, b"{\n  \"a\": 1\n}").unwrap().ends_with(b"}"));
    }
}
