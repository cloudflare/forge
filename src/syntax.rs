//! The syntaxes a document is written in, and how each is read.

use serde::de::DeserializeOwned;
use serde_saphyr::{Budget, DuplicateKeyPolicy, Options};

use crate::Err;

/// The syntax an OpenAPI document is written in.
///
/// A [`Forge`](crate::Forge) is read from either with [`Syntax::read`], and
/// reads the same from a document written in each:
///
/// ```
/// use forge::{Forge, Syntax};
///
/// let yaml = b"openapi: 3.1.0\ninfo:\n  title: Pets\n  version: '1'\npaths: {}\n";
/// let (syntax, forge) = Syntax::parse::<Forge>(yaml)?;
/// assert_eq!(syntax, Syntax::Yaml);
/// # Ok::<(), forge::Err>(())
/// ```
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Syntax {
    /// JSON, read with `serde_json`.
    Json,
    /// YAML 1.2, read with `serde-saphyr`.
    ///
    /// Plain scalars are read with the YAML 1.2 core schema, so `yes`, `no`,
    /// `on` and `off` are strings, and the only booleans are `true`, `True`
    /// and `TRUE`, and `false`, `False` and `FALSE`.
    /// A key written more than once in a mapping is read as it is in JSON,
    /// where forge decides. Anchors, aliases and `<<` merge keys are
    /// expanded. Only one document is read, and a document has no limit on
    /// its size, but is nested at most 128 deep, and aliases are limited so
    /// that a small document does not expand into a huge one.
    Yaml,
}

impl Syntax {
    /// Returns the syntax to try first. A YAML flow mapping or sequence can
    /// also start with `{` or `[`. Use [`Syntax::parse`] to read either.
    pub fn of(document: &[u8]) -> Syntax {
        let text = document.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(document);
        match text.iter().find(|byte| !matches!(byte, b' ' | b'\t' | b'\r' | b'\n')) {
            Some(b'{' | b'[') => Syntax::Json,
            _ => Syntax::Yaml,
        }
    }

    /// Reads a document of unknown syntax and returns the syntax that worked.
    /// JSON takes precedence when both syntaxes accept a mapping or sequence.
    /// A valid JSON document that fails to deserialize keeps its JSON error.
    pub fn parse<T: DeserializeOwned>(document: &[u8]) -> Result<(Syntax, T), Err> {
        let document = document.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(document);
        if Self::of(document) == Self::Yaml {
            return Ok((Self::Yaml, Self::Yaml.read(document)?));
        }
        match serde_json::from_slice(document) {
            Ok(value) => Ok((Self::Json, value)),
            Err(err) if err.is_data() && serde_json::from_slice::<serde::de::IgnoredAny>(document).is_ok() => {
                Err(err.into())
            }
            Err(json_err) => match Self::Yaml.read(document) {
                Ok(value) => Ok((Self::Yaml, value)),
                Err(yaml_err) => Err(format!("JSON ({json_err}) or YAML ({yaml_err})").into()),
            },
        }
    }

    /// Reads a `T` from `document`, written in this syntax. A YAML error says
    /// where it is, as `at line 3, column 7`, and a JSON one as
    /// `at line 3 column 7`.
    pub fn read<T: DeserializeOwned>(self, document: &[u8]) -> Result<T, Err> {
        match self {
            Syntax::Json => Ok(serde_json::from_slice(document)?),
            Syntax::Yaml => serde_saphyr::from_slice_with_options(document, yaml_options()).map_err(yaml_error),
        }
    }
}

/// Returns `err` in forge's words where serde-saphyr's would name its own API.
fn yaml_error(err: serde_saphyr::Error) -> Err {
    match err.without_snippet() {
        serde_saphyr::Error::MultipleDocuments { location, .. } => format!(
            "a second YAML document starts at line {}, column {}: only one is read",
            location.line(),
            location.column()
        )
        .into(),
        _ => err.into(),
    }
}

/// How YAML is read, as [`Syntax::Yaml`] says.
fn yaml_options() -> Options {
    // The defaults are for configuration files: a large OpenAPI document has
    // millions of nodes. The limits on aliases are kept.
    let mut budget = Budget::default();
    budget.max_events = usize::MAX;
    budget.max_nodes = usize::MAX;
    budget.max_total_scalar_bytes = usize::MAX;
    budget.max_depth = 128;
    let mut options = Options::default();
    options.budget = Some(budget);
    options.strict_booleans = true;
    options.duplicate_keys = DuplicateKeyPolicy::PassThrough;
    options.with_snippet = false;
    options
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn yaml(document: &str) -> Result<Value, String> {
        Syntax::Yaml.read(document.as_bytes()).map_err(|err| err.to_string())
    }

    #[test]
    fn the_first_character_says_which_syntax_a_document_is_in() {
        assert_eq!(Syntax::of(b"{}"), Syntax::Json);
        assert_eq!(Syntax::of(b" \r\n\t[1]"), Syntax::Json);
        assert_eq!(Syntax::of(b"\xEF\xBB\xBF{}"), Syntax::Json);
        assert_eq!(Syntax::of(b"openapi: 3.1.0\n"), Syntax::Yaml);
        assert_eq!(Syntax::of(b"# {\nopenapi: 3.1.0\n"), Syntax::Yaml);
        assert_eq!(Syntax::of(b"---\n{}\n"), Syntax::Yaml);
        assert_eq!(Syntax::of(b""), Syntax::Yaml);
    }

    #[test]
    fn flow_collections_can_switch_to_yaml_after_a_json_prefix() {
        for document in [r#"{"a": 1, b: 2}"#, r#"[1, {b: 2}]"#] {
            assert_eq!(
                Syntax::parse::<Value>(document.as_bytes()).unwrap(),
                (Syntax::Yaml, yaml(document).unwrap())
            );
        }
        assert_eq!(
            Syntax::parse::<Value>(b"\xEF\xBB\xBF{}").unwrap(),
            (Syntax::Json, json!({}))
        );
    }

    #[test]
    fn a_json_type_error_is_not_reinterpreted_as_yaml() {
        let document = b"[1, false]";
        let error = Syntax::parse::<Vec<u32>>(document).unwrap_err();
        assert_eq!(
            error.to_string(),
            Syntax::Json.read::<Vec<u32>>(document).unwrap_err().to_string()
        );
    }

    #[test]
    fn yaml_reads_as_the_json_it_means() {
        let document = "\
openapi: 3.1.0
paths:
  /a:
    get:
      responses:
        200:
          description: |
            Two
            lines.
      x-list: [1, 2.5, -3]
      x-nothing: ~
";
        assert_eq!(
            yaml(document).unwrap(),
            json!({
                "openapi": "3.1.0",
                "paths": {"/a": {"get": {
                    "responses": {"200": {"description": "Two\nlines.\n"}},
                    "x-list": [1, 2.5, -3],
                    "x-nothing": null
                }}}
            })
        );
    }

    #[test]
    fn only_the_core_schema_booleans_are_booleans() {
        assert_eq!(
            yaml("[true, True, TRUE, false, False, FALSE, yes, no, on, off, y, n, tRUE]").unwrap(),
            json!([
                true, true, true, false, false, false, "yes", "no", "on", "off", "y", "n", "tRUE"
            ])
        );
    }

    #[test]
    fn aliases_and_merge_keys_are_expanded() {
        let document = "\
base: &base {type: string, minLength: 1}
copy: *base
merged:
  <<: *base
  maxLength: 9
";
        assert_eq!(
            yaml(document).unwrap(),
            json!({
                "base": {"type": "string", "minLength": 1},
                "copy": {"type": "string", "minLength": 1},
                "merged": {"type": "string", "minLength": 1, "maxLength": 9}
            })
        );
    }

    #[test]
    fn a_key_written_twice_is_read_as_json_reads_it() {
        assert_eq!(
            yaml("a: 1\na: 2\n").unwrap(),
            serde_json::from_str::<Value>(r#"{"a": 1, "a": 2}"#).unwrap()
        );
    }

    #[test]
    fn a_large_document_is_read() {
        // Over serde-saphyr's default limit of 250,000 nodes.
        let mut document = String::from("schemas:\n");
        for n in 0..100_000 {
            document.push_str(&format!("  S{n}: {{type: string}}\n"));
        }
        let value = yaml(&document).unwrap();
        assert_eq!(value["schemas"].as_object().unwrap().len(), 100_000);
    }

    #[test]
    fn an_alias_that_expands_into_a_huge_document_is_an_error() {
        let mut document = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n");
        for n in 1..10 {
            let previous = n - 1;
            let aliases = vec![format!("*a{previous}"); 10].join(", ");
            document.push_str(&format!("a{n}: &a{n} [{aliases}]\n"));
        }
        assert!(yaml(&document).is_err());
    }

    #[test]
    fn a_yaml_error_says_where_it_is_on_one_line() {
        assert_eq!(
            yaml("a:\n  b: [1, 2\n").unwrap_err(),
            "unclosed bracket '[' at line 2, column 6"
        );
    }

    #[test]
    fn only_one_yaml_document_is_read() {
        assert_eq!(yaml("---\na: 1\n").unwrap(), json!({"a": 1}));
        assert_eq!(
            yaml("a: 1\n---\nb: 2\n").unwrap_err(),
            "a second YAML document starts at line 3, column 1: only one is read"
        );
    }

    #[test]
    fn json_is_read_as_serde_json_reads_it() {
        assert_eq!(
            Syntax::Json.read::<Value>(br#"{"a": [1, "b"]}"#).unwrap(),
            json!({"a": [1, "b"]})
        );
        let err = Syntax::Json.read::<Value>(b"{\n  \"a\": \n").unwrap_err();
        assert_eq!(err.to_string(), "EOF while parsing a value at line 3 column 0");
    }
}
