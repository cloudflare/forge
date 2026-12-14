//! Which syntax a document is read in, and how YAML is written back in the
//! style it was read in.

use std::path::Path;

use forge::{Err, Syntax};
use serde::Serialize;
use serde_saphyr::SerializerOptions;

/// Returns the syntax of `document`, read from `path`: YAML for a `.yaml` or
/// `.yml` file and JSON for a `.json` file. A file with any other extension,
/// or none, is an error. Standard input, which `path` is when it is `-`, has
/// no name to say, so its syntax is what [`Syntax::of`] says.
pub fn of(path: &Path, document: &[u8]) -> Result<Syntax, Err> {
    if path == Path::new("-") {
        return Ok(Syntax::of(document));
    }
    for_file(path)
}

pub fn for_file(path: &Path) -> Result<Syntax, Err> {
    let Some(extension) = path.extension() else {
        return Err("a document is named .yaml, .yml or .json, to say its syntax".into());
    };
    match extension.to_str() {
        Some(extension) if extension.eq_ignore_ascii_case("yaml") || extension.eq_ignore_ascii_case("yml") => {
            Ok(Syntax::Yaml)
        }
        Some(extension) if extension.eq_ignore_ascii_case("json") => Ok(Syntax::Json),
        _ => Err(format!(
            "a document is named .yaml, .yml or .json, to say its syntax, not .{}",
            extension.to_string_lossy()
        )
        .into()),
    }
}

/// How a YAML document is indented, so that it is written back as it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct YamlStyle {
    /// The spaces a nested mapping is indented by.
    indent: usize,
    /// Whether the items of a sequence in a mapping are at the indentation
    /// of its key, as in `tags:\n- a`, or further in, as in `tags:\n  - a`.
    compact_lists: bool,
}

impl Default for YamlStyle {
    fn default() -> YamlStyle {
        YamlStyle {
            indent: 2,
            compact_lists: false,
        }
    }
}

impl YamlStyle {
    /// Returns the style of `document`, as its first nested mapping and its
    /// first sequence in a mapping are written. One it doesn't have is
    /// written as the default has it: two spaces, and items further in.
    pub fn of(document: &[u8]) -> YamlStyle {
        let text = String::from_utf8_lossy(document);
        // The lines that are structure: not blank, not comments, and not the
        // text of a block scalar, which is any line further in than the one
        // that opens it with `|` or `>`.
        let mut lines: Vec<(usize, &str)> = Vec::new();
        let mut block = None;
        for line in text.lines() {
            let content = line.trim_start_matches(' ');
            let indent = line.len() - content.len();
            let content = content.trim_end();
            if content.is_empty() {
                continue;
            }
            if let Some(opener) = block {
                if indent > opener {
                    continue;
                }
                block = None;
            }
            let content = without_comment(content);
            if content.is_empty() {
                continue;
            }
            if opens_block_scalar(content) {
                block = Some(indent);
            }
            lines.push((indent, content));
        }
        let (mut indent, mut compact_lists) = (None, None);
        for pair in lines.windows(2) {
            let [(parent, key), (child, content)] = [pair[0], pair[1]];
            // An item's key is further in than its mapping, by the `- `.
            if !key.ends_with(':') || key.starts_with("- ") {
                continue;
            }
            let item = content == "-" || content.starts_with("- ");
            if item && compact_lists.is_none() && child >= parent {
                compact_lists = Some(child == parent);
            }
            if !item && indent.is_none() && child > parent {
                indent = Some(child - parent);
            }
            if indent.is_some() && compact_lists.is_some() {
                break;
            }
        }
        let default = YamlStyle::default();
        YamlStyle {
            indent: indent
                .filter(|indent| (1..=64).contains(indent))
                .unwrap_or(default.indent),
            compact_lists: compact_lists.unwrap_or(default.compact_lists),
        }
    }

    /// Writes `value` as a YAML document in this style. A string with a line
    /// break is written as a literal block (`|`), and any other string on one
    /// line, quoted only when YAML 1.1 or 1.2 would read it as something
    /// else, such as `"200"` or `"off"`.
    pub fn write(self, value: &impl Serialize) -> Result<String, Err> {
        let mut options = SerializerOptions::default();
        options.indent_step = self.indent;
        options.compact_list_indent = self.compact_lists;
        options.folded_wrap_chars = usize::MAX;
        Ok(serde_saphyr::to_string_with_options(value, options)?)
    }
}

/// Returns `line` without the comment at its end, if it has one: a `#` at
/// its start, or after a space or a tab.
fn without_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let at = (0..bytes.len()).find(|&at| bytes[at] == b'#' && (at == 0 || matches!(bytes[at - 1], b' ' | b'\t')));
    at.map_or(line, |at| line[..at].trim_end())
}

/// Reports whether `line` ends with the indicator of a block scalar, as in
/// `description: |`, `- >-` or `text: |2 # comment`.
fn opens_block_scalar(line: &str) -> bool {
    let line = without_comment(line);
    let (before, indicator) = line.rsplit_once([' ', '\t']).unwrap_or(("", line));
    let before = before.trim_end();
    let mut chars = indicator.chars();
    matches!(chars.next(), Some('|' | '>'))
        && chars.all(|c| matches!(c, '-' | '+' | '1'..='9'))
        && (before.is_empty() || before.ends_with(':') || before.ends_with('-'))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    #[test]
    fn the_extension_says_which_syntax_a_file_is_in_before_its_content_does() {
        let of = |path: &str, document: &[u8]| of(Path::new(path), document).map_err(|err| err.to_string());
        assert_eq!(of("a.yaml", b"{}"), Ok(Syntax::Yaml));
        assert_eq!(of("a.YML", b"{}"), Ok(Syntax::Yaml));
        assert_eq!(of("a.json", b"openapi: 3.1.0"), Ok(Syntax::Json));
        assert_eq!(of("-", b" {}"), Ok(Syntax::Json));
        assert_eq!(of("-", b"openapi: 3.1.0"), Ok(Syntax::Yaml));
    }

    #[test]
    fn a_file_with_another_extension_or_none_is_an_error() {
        assert_eq!(
            of(Path::new("a.txt"), b"{}").unwrap_err().to_string(),
            "a document is named .yaml, .yml or .json, to say its syntax, not .txt"
        );
        assert_eq!(
            of(Path::new("openapi"), b"{}").unwrap_err().to_string(),
            "a document is named .yaml, .yml or .json, to say its syntax"
        );
    }

    #[test]
    fn the_style_is_that_of_the_first_nested_mapping_and_sequence() {
        let style = |document: &str| YamlStyle::of(document.as_bytes());
        assert_eq!(
            style("a:\n    b: 1\ntags:\n- x\n"),
            YamlStyle {
                indent: 4,
                compact_lists: true
            }
        );
        assert_eq!(
            style("# a: comment\na:\n\n   b:\n     - x\n"),
            YamlStyle {
                indent: 3,
                compact_lists: false
            }
        );
        assert_eq!(
            style("description: |\n      text\na:\n  b: 1\n"),
            YamlStyle {
                indent: 2,
                compact_lists: false
            }
        );
        assert_eq!(
            style("tags:\n- name: a\n  x:\n      y: 1\n"),
            YamlStyle {
                indent: 4,
                compact_lists: true
            }
        );
        assert_eq!(style("{}"), YamlStyle::default());
    }

    #[test]
    fn the_text_of_a_block_scalar_is_not_structure() {
        let style = |document: &str| YamlStyle::of(document.as_bytes());
        let lists = "\
info:
  description: |
    Examples:
    - one
    - two
  tags:
    - a
";
        assert_eq!(
            style(lists),
            YamlStyle {
                indent: 2,
                compact_lists: false
            }
        );
        let mappings = "\
description: >-
  Fields:
        name: the name
paths:
    /a: {}
";
        assert_eq!(
            style(mappings),
            YamlStyle {
                indent: 4,
                compact_lists: false
            }
        );
        let items = "\
tags:
- |2 # kept
    Indented:
        text
- b
x:
   y: 1
";
        assert_eq!(
            style(items),
            YamlStyle {
                indent: 3,
                compact_lists: true
            }
        );
    }

    #[test]
    fn a_comment_after_a_key_does_not_hide_it() {
        let style = |document: &str| YamlStyle::of(document.as_bytes());
        assert_eq!(
            style("tags: # top-level tags\n- name: pets\ninfo:\t# about\n    title: t\n"),
            YamlStyle {
                indent: 4,
                compact_lists: true
            }
        );
        assert_eq!(without_comment("a: b # c"), "a: b");
        assert_eq!(without_comment("a: b#c"), "a: b#c");
        assert_eq!(without_comment("# c"), "");
    }

    #[test]
    fn a_block_scalar_indicator_is_after_a_key_or_a_dash() {
        for line in [
            "a: |", "a: >", "- |-", "a: |+", "a: >2", "a: | # c", "|", "a:  |", "-\t>",
        ] {
            assert!(opens_block_scalar(line), "{line}");
        }
        for line in ["a: b", "a: x |", "a: '|'", "a: |x", "a"] {
            assert!(!opens_block_scalar(line), "{line}");
        }
    }

    #[test]
    fn yaml_is_written_in_the_style_and_reads_back_as_it_was() {
        let long = ["word"; 40].join(" ");
        let value = json!({
            "openapi": "3.1.0",
            "paths": {"/a": {"get": {
                "tags": ["a", "off", "200", "null", "#x"],
                "description": "Two\nlines.\n",
                "long": long,
                "responses": {"200": {"description": "ok"}},
                "x-empty": {}
            }}}
        });
        let style = YamlStyle {
            indent: 4,
            compact_lists: true,
        };
        let yaml = style.write(&value).unwrap();
        assert_eq!(YamlStyle::of(yaml.as_bytes()), style, "{yaml}");
        assert!(yaml.contains("description: |\n"), "{yaml}");
        assert!(yaml.contains(&format!("long: {long}\n")), "{yaml}");
        assert_eq!(Syntax::Yaml.read::<Value>(yaml.as_bytes()).unwrap(), value, "{yaml}");
    }
}
