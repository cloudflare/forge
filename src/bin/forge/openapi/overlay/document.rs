//! A spec document that tracks its original format (JSON or YAML) and its
//! unmutated source bytes, so a no-op overlay round-trips byte-identically.

use std::borrow::Cow;
use std::path::{Path, PathBuf};

use forge::{Err, Syntax};
use serde_json::Value;

use crate::syntax::YamlStyle;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Format {
    Json,
    /// YAML, indented as the style says, which it is written back in.
    Yaml(YamlStyle),
}

/// A parsed document plus the bytes it came from, so an unmutated document
/// can be serialized back byte-identically.
pub struct Document {
    value: Value,
    format: Format,
    /// Original input bytes, kept only until the first mutation so a no-op
    /// round-trips byte-identically without re-serializing and a mutated
    /// document releases the raw buffer immediately.
    original: Option<Vec<u8>>,
    /// Original input byte length, used to pre-size the output buffer on
    /// serialization and avoid repeated reallocations on large specs.
    original_len: usize,
    mutated: bool,
    /// Retrieval URI the document was loaded from (a `file:` URI for a path
    /// on disk, or an absolute `file:` URI for CWD when the input was stdin).
    /// Used by overlay apply to re-express rebased relative `$ref`s as paths
    /// relative to this location, falling back to an absolute `file:` URI
    /// when a relative expression is not possible.
    base_uri: Option<String>,
    /// Filesystem path this document was loaded from, if not stdin. Used to
    /// detect in-place `--out` rewrites in both Mode A and Mode B.
    source_path: Option<PathBuf>,
}

impl Document {
    pub fn parse(bytes: Vec<u8>) -> Result<Document, Err> {
        let (syntax, value) = Syntax::parse(&bytes).map_err(|err| format!("could not parse document: {err}"))?;
        let format = match syntax {
            Syntax::Json => Format::Json,
            Syntax::Yaml => Format::Yaml(YamlStyle::of(&bytes)),
        };
        let original_len = bytes.len();
        Ok(Document {
            value,
            format,
            original: Some(bytes),
            original_len,
            mutated: false,
            base_uri: None,
            source_path: None,
        })
    }

    /// Chainable setter for the retrieval base URI.
    pub fn with_base_uri(mut self, base: Option<String>) -> Document {
        self.base_uri = base;
        self
    }

    /// Chainable setter for the on-disk source path.
    pub fn with_source_path(mut self, path: Option<PathBuf>) -> Document {
        self.source_path = path;
        self
    }

    pub fn base_uri(&self) -> Option<&str> {
        self.base_uri.as_deref()
    }

    pub fn source_path(&self) -> Option<&Path> {
        self.source_path.as_deref()
    }

    pub fn value(&self) -> &Value {
        &self.value
    }

    pub fn value_mut(&mut self) -> &mut Value {
        &mut self.value
    }

    pub fn mark_mutated(&mut self) {
        if !self.mutated {
            self.mutated = true;
            // No longer needed for byte-identical no-op round-trips; release now.
            self.original = None;
        }
    }

    pub fn mutated(&self) -> bool {
        self.mutated
    }

    pub fn to_bytes(&self) -> Result<Cow<'_, [u8]>, Err> {
        if !self.mutated
            && let Some(orig) = self.original.as_deref()
        {
            return Ok(Cow::Borrowed(orig));
        }
        match self.format {
            Format::Json => {
                let mut buf = Vec::with_capacity(self.original_len);
                serde_json::to_writer_pretty(&mut buf, &self.value)
                    .map_err(|e| format!("could not serialize JSON: {e}"))?;
                Ok(Cow::Owned(buf))
            }
            Format::Yaml(style) => Ok(Cow::Owned(
                style
                    .write(&self.value)
                    .map_err(|e| format!("could not serialize YAML: {e}"))?
                    .into_bytes(),
            )),
        }
    }
}

pub(super) fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}
