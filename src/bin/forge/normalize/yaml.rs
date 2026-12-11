//! YAML parsing and encoding for [`super::json::normalize`].
//!
//! Parsing goes through `serde_saphyr` into the same `serde_json::Value` the
//! JSON path uses, so [`super::walk`] runs unchanged. An unchanged document
//! is handed back as its original bytes, byte for byte. A changed document
//! is rewritten surgically from the walk's ops, by locating each key in the
//! source bytes with `serde_saphyr::granit_parser` and editing just those
//! bytes. Anything the surgical path can't safely edit (aliases, flow-style
//! removals) falls back to a full re-serialize.

use std::str;

use forge::Err;
use serde_json::Value;
use serde_saphyr::granit_parser::{self as granit, Event, StrInput, StructureStyle};

use super::json::{Format, Normalized, Options, encode_json};
use super::walk::{self, Op, Step};

/// Rewrites the YAML in `yaml`, encoding the result in `output`.
pub(super) fn normalize(yaml: &[u8], output: Format, options: &Options) -> Result<Normalized, Err> {
    let mut document: Value = serde_saphyr::from_slice(yaml).map_err(|err| err.to_string())?;
    let (report, ops) = walk::walk(&mut document, options);
    if !report.changed() && output == Format::Yaml {
        return Ok(Normalized { bytes: None, report });
    }
    let bytes = match output {
        Format::Yaml => match surgical(yaml, &ops) {
            Some(bytes) => bytes,
            None => reformat(&document)?,
        },
        Format::Json => encode_json(&document, yaml),
    };
    Ok(Normalized {
        bytes: Some(bytes),
        report,
    })
}

/// Encodes `document` as block YAML. Used as the fallback path when surgery
/// cannot reproduce the walk's changes on the source bytes.
pub(super) fn encode(document: &Value) -> Result<Vec<u8>, Err> {
    reformat(document)
}

fn reformat(document: &Value) -> Result<Vec<u8>, Err> {
    let text = serde_saphyr::to_string(document).map_err(|err| format!("could not serialize YAML: {err}"))?;
    Ok(text.into_bytes())
}

/// Attempts to reproduce `ops` as byte-level edits on `yaml`. Returns `None`
/// when the YAML has features the surgical path does not handle (aliases,
/// non-UTF-8 bytes) or an op lands on a flow-style collection the path cannot
/// safely edit.
fn surgical(yaml: &[u8], ops: &[Op]) -> Option<Vec<u8>> {
    let text = str::from_utf8(yaml).ok()?;
    let tree = Spans::parse(text).ok()??;
    let mut edits = Vec::with_capacity(ops.len());
    for op in ops {
        let edit = plan(op, &tree, yaml)?;
        edits.push(edit);
    }
    Some(apply(yaml, edits))
}

/// A byte-level replacement in the source.
struct Edit {
    start: usize,
    end: usize,
    with: Vec<u8>,
}

/// Plans one surgical edit for `op`, or returns `None` when the tree does not
/// support the edit (flow-style removal/insertion, missing key).
fn plan(op: &Op, tree: &Node, yaml: &[u8]) -> Option<Edit> {
    match op {
        Op::Rename { path, old, new } => {
            let mapping = tree.descend(path)?.as_mapping()?;
            let entry = mapping.find(old)?;
            Some(Edit {
                start: entry.key.span.start,
                end: entry.key.span.end,
                with: new.as_bytes().to_vec(),
            })
        }
        Op::Replace { path, old, new, value } => {
            let mapping = tree.descend(path)?.as_mapping()?;
            let entry = mapping.find(old)?;
            let new_value = render_scalar_value(value)?;
            // Edit from the key through the last non-whitespace byte of the
            // value, so the trailing newline and the next entry's indent stay
            // in place.
            let end = trim_trailing_whitespace(yaml, entry.value.outer_end());
            Some(Edit {
                start: entry.key.span.start,
                end,
                with: format!("{new}: {new_value}").into_bytes(),
            })
        }
        Op::Remove { path, old } => {
            let mapping = tree.descend(path)?.as_mapping()?;
            if mapping.style != StructureStyle::Block {
                return None; // Flow removals require comma bookkeeping; not worth it.
            }
            let entry = mapping.find(old)?;
            let (start, end) = block_entry_range(yaml, entry, mapping);
            Some(Edit {
                start,
                end,
                with: Vec::new(),
            })
        }
        Op::Insert {
            path,
            before,
            new,
            value,
        } => {
            let mapping = tree.descend(path)?.as_mapping()?;
            if mapping.style != StructureStyle::Block {
                return None; // Flow inserts need commas and bracket-aware spacing.
            }
            let entry = mapping.find(before)?;
            let indent = line_indent(yaml, entry.key.span.start);
            let rendered = render_scalar_value(value)?;
            let bytes = format!("{new}: {rendered}\n{indent}").into_bytes();
            let line_start = line_start_of(yaml, entry.key.span.start);
            Some(Edit {
                start: line_start + indent.len(),
                end: line_start + indent.len(),
                with: bytes,
            })
        }
    }
}

/// Renders a JSON value as a single-line YAML scalar. Only scalars are
/// supported; arrays and objects fall back to a full re-serialize.
fn render_scalar_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(quote_if_needed(text)),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Null => Some("null".to_owned()),
        Value::Array(_) | Value::Object(_) => None,
    }
}

/// Returns a YAML representation of `text` that reads back as the same string.
/// Uses a double-quoted form whenever a plain scalar would be misread.
fn quote_if_needed(text: &str) -> String {
    if is_plain_safe(text) {
        text.to_owned()
    } else {
        let mut out = String::with_capacity(text.len() + 2);
        out.push('"');
        for ch in text.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\x{:02x}", c as u32)),
                c => out.push(c),
            }
        }
        out.push('"');
        out
    }
}

fn is_plain_safe(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    // Reserved scalars and look-alikes that a plain parser would resolve
    // to a non-string.
    matches!(text, "" | "~" | "null" | "true" | "false" | "yes" | "no" | "on" | "off")
        .then_some(false)
        .unwrap_or(true)
        && text.parse::<f64>().is_err()
        && text.chars().next().is_some_and(|c| {
            !matches!(
                c,
                '!' | '&' | '*' | '"' | '\'' | '|' | '>' | '%' | '@' | '`' | '{' | '[' | ',' | '#' | '?' | '-' | ':'
            )
        })
        && !text
            .chars()
            .any(|c| matches!(c, ':' | '#' | '\n' | '\r' | '\t' | ',' | '[' | ']' | '{' | '}'))
}

/// Walks back from `end` to just past the last non-whitespace byte, so a
/// span that includes a trailing newline and the next entry's indent trims
/// to the bytes of the value itself.
fn trim_trailing_whitespace(yaml: &[u8], end: usize) -> usize {
    let mut end = end;
    while end > 0 {
        let byte = yaml[end - 1];
        if byte == b' ' || byte == b'\t' || byte == b'\n' || byte == b'\r' {
            end -= 1;
        } else {
            break;
        }
    }
    end
}

/// Returns the byte range to delete when removing a block-style entry: from the
/// start of the key's line to the start of the next entry's line (or past the
/// last line's trailing newline when it is the last entry).
fn block_entry_range(yaml: &[u8], entry: &Entry, mapping: &Mapping) -> (usize, usize) {
    let start = line_start_of(yaml, entry.key.span.start);
    // Find the next entry's key, if any, and delete up to its line's start.
    let value_end = entry.value.outer_end();
    let position = mapping
        .entries
        .iter()
        .position(|e| e.key.span.start == entry.key.span.start);
    let next = position.and_then(|i| mapping.entries.get(i + 1));
    let end = match next {
        Some(next) => line_start_of(yaml, next.key.span.start),
        None => {
            // Last entry: delete through the trailing newline (if any) so the
            // previous line keeps its own newline.
            let mut end = value_end;
            if yaml.get(end) == Some(&b'\n') {
                end += 1;
            }
            end
        }
    };
    (start, end)
}

/// Returns the byte offset of the start of the line containing `offset`.
fn line_start_of(yaml: &[u8], offset: usize) -> usize {
    yaml[..offset].iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)
}

/// Returns the leading ASCII spaces/tabs of the line containing `offset`.
fn line_indent(yaml: &[u8], offset: usize) -> String {
    let start = line_start_of(yaml, offset);
    let end = yaml[start..offset]
        .iter()
        .take_while(|&&b| b == b' ' || b == b'\t')
        .count();
    String::from_utf8_lossy(&yaml[start..start + end]).into_owned()
}

/// Applies a list of non-overlapping edits to `bytes`, ordered by start.
fn apply(bytes: &[u8], mut edits: Vec<Edit>) -> Vec<u8> {
    edits.sort_by_key(|e| e.start);
    let extra = edits
        .iter()
        .map(|e| e.with.len().saturating_sub(e.end - e.start))
        .sum::<usize>();
    let mut out = Vec::with_capacity(bytes.len() + extra);
    let mut cursor = 0;
    for edit in edits {
        if edit.start > cursor {
            out.extend_from_slice(&bytes[cursor..edit.start]);
        }
        out.extend_from_slice(&edit.with);
        cursor = edit.end.max(cursor);
    }
    if cursor < bytes.len() {
        out.extend_from_slice(&bytes[cursor..]);
    }
    out
}

// ----- the span tree -----

/// Byte range in the source.
#[derive(Clone, Copy, Debug)]
struct Span {
    start: usize,
    end: usize,
}

/// A parsed node with its source spans.
enum Node {
    Scalar(Scalar),
    Sequence(Sequence),
    Mapping(Mapping),
}

#[derive(Clone)]
struct Scalar {
    text: String,
    span: Span,
}

struct Sequence {
    elements: Vec<Node>,
    span: Span,
}

struct Mapping {
    entries: Vec<Entry>,
    span: Span,
    style: StructureStyle,
}

struct Entry {
    key: Scalar,
    value: Node,
}

impl Node {
    fn span(&self) -> Span {
        match self {
            Node::Scalar(s) => s.span,
            Node::Sequence(s) => s.span,
            Node::Mapping(m) => m.span,
        }
    }

    /// End of the node's source span (one past the last byte).
    fn outer_end(&self) -> usize {
        self.span().end
    }

    fn as_mapping(&self) -> Option<&Mapping> {
        match self {
            Node::Mapping(m) => Some(m),
            _ => None,
        }
    }

    fn descend<'a>(&'a self, path: &[Step]) -> Option<&'a Node> {
        let mut cursor = self;
        for step in path {
            cursor = match (cursor, step) {
                (Node::Mapping(m), Step::Key(k)) => &m.find(k)?.value,
                (Node::Sequence(s), Step::Index(i)) => s.elements.get(*i)?,
                _ => return None,
            };
        }
        Some(cursor)
    }
}

impl Mapping {
    fn find(&self, key: &str) -> Option<&Entry> {
        self.entries.iter().find(|e| e.key.text == key)
    }
}

/// A wrapper over the YAML event parser that resolves spans to byte offsets.
struct Spans;

impl Spans {
    /// Parses `yaml` into a span tree. Returns `None` when the document uses
    /// features the surgical path does not model (aliases, multiple documents,
    /// missing byte offsets).
    fn parse(yaml: &str) -> Result<Option<Node>, Err> {
        let mut parser = granit::Parser::new_from_str(yaml).peekable();
        skip_until_document(&mut parser)?;
        if peek_is_document_end(&mut parser) {
            return Ok(None);
        }
        let node = match parse_node(&mut parser)? {
            Some(node) => node,
            None => return Ok(None),
        };
        Ok(Some(node))
    }
}

type Iter<'a> = std::iter::Peekable<granit::Parser<'a, StrInput<'a>>>;

fn skip_until_document(iter: &mut Iter) -> Result<(), Err> {
    loop {
        let Some(peek) = iter.peek() else {
            return Err("unexpected end of YAML stream".into());
        };
        match peek {
            Ok((Event::StreamStart | Event::DocumentStart(_, _) | Event::Comment(_, _), _)) => {
                iter.next();
            }
            Ok(_) => return Ok(()),
            Err(err) => return Err(format!("{err}").into()),
        }
    }
}

fn peek_is_document_end(iter: &mut Iter) -> bool {
    matches!(iter.peek(), Some(Ok((Event::DocumentEnd | Event::StreamEnd, _))))
}

fn parse_node(iter: &mut Iter) -> Result<Option<Node>, Err> {
    skip_comments(iter);
    let Some(next) = iter.next() else {
        return Ok(None);
    };
    let (event, span) = next.map_err(|err| format!("{err}"))?;
    let span = to_bytes(span)?;
    match event {
        Event::Scalar(text, _, _, _) => Ok(Some(Node::Scalar(Scalar {
            text: text.into_owned(),
            span,
        }))),
        Event::SequenceStart(_, _, _) => {
            let mut elements = Vec::new();
            loop {
                skip_comments(iter);
                let Some(peek) = iter.peek() else {
                    return Err("unterminated YAML sequence".into());
                };
                match peek {
                    Ok((Event::SequenceEnd, _)) => break,
                    Ok(_) => {
                        let node = match parse_node(iter)? {
                            Some(node) => node,
                            None => return Err("missing YAML sequence element".into()),
                        };
                        elements.push(node);
                    }
                    Err(err) => return Err(format!("{err}").into()),
                }
            }
            let Some(Ok((_, end_span))) = iter.next() else {
                return Err("missing sequence end".into());
            };
            let end_span = to_bytes(end_span)?;
            Ok(Some(Node::Sequence(Sequence {
                elements,
                span: Span {
                    start: span.start,
                    end: end_span.end.max(span.end),
                },
            })))
        }
        Event::MappingStart(style, _, _) => {
            let mut entries = Vec::new();
            loop {
                skip_comments(iter);
                let Some(peek) = iter.peek() else {
                    return Err("unterminated YAML mapping".into());
                };
                match peek {
                    Ok((Event::MappingEnd, _)) => break,
                    Ok(_) => {
                        let (text, key_span) = next_scalar_key(iter)?;
                        let value = match parse_node(iter)? {
                            Some(node) => node,
                            None => return Err("missing YAML mapping value".into()),
                        };
                        entries.push(Entry {
                            key: Scalar { text, span: key_span },
                            value,
                        });
                    }
                    Err(err) => return Err(format!("{err}").into()),
                }
            }
            let Some(Ok((_, end_span))) = iter.next() else {
                return Err("missing mapping end".into());
            };
            let end_span = to_bytes(end_span)?;
            Ok(Some(Node::Mapping(Mapping {
                entries,
                span: Span {
                    start: span.start,
                    end: end_span.end.max(span.end),
                },
                style,
            })))
        }
        // Aliases and anchors are rare in OpenAPI and break our one-to-one
        // model; signal fallback.
        Event::Alias(_) => Err("YAML alias".into()),
        other => Err(format!("unexpected YAML event {other:?}").into()),
    }
}

fn skip_comments(iter: &mut Iter) {
    while let Some(Ok((Event::Comment(_, _), _))) = iter.peek() {
        iter.next();
    }
}

fn next_scalar_key(iter: &mut Iter) -> Result<(String, Span), Err> {
    skip_comments(iter);
    let Some(next) = iter.next() else {
        return Err("missing YAML mapping key".into());
    };
    let (event, span) = next.map_err(|err| format!("{err}"))?;
    let span = to_bytes(span)?;
    match event {
        Event::Scalar(text, _, _, _) => Ok((text.into_owned(), span)),
        other => Err(format!("mapping key is not a scalar ({other:?})").into()),
    }
}

fn to_bytes(span: granit::Span) -> Result<Span, Err> {
    let start = span
        .start
        .byte_offset()
        .ok_or_else(|| "YAML span has no byte offset".to_owned())?;
    let end = span
        .end
        .byte_offset()
        .ok_or_else(|| "YAML span has no byte offset".to_owned())?;
    Ok(Span { start, end })
}
