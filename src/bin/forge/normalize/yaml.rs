//! Apply the walk's changes to the original YAML without reformatting unrelated entries.

use std::borrow::Cow;
use std::collections::HashMap;
use std::ops::Range;

use serde_json::Value;
use serde_saphyr::granit_parser::{Event, Options, Parser, StrInput, StructureStyle};

use super::walk::{Op, Step};

pub(super) fn surgical(yaml: &[u8], ops: &[Op]) -> Option<Vec<u8>> {
    let text = str::from_utf8(yaml).ok()?;
    let mut options = Options::default();
    options.set_emit_comments(false);
    let mut parser = Parser::new_from_str_with_options(text, options);
    let (Event::StreamStart, _) = parser.next()?.ok()? else {
        return None;
    };
    let (Event::DocumentStart(..), _) = parser.next()?.ok()? else {
        return None;
    };
    let root = parse(&mut parser, 0)?;
    let (Event::DocumentEnd, _) = parser.next()?.ok()? else {
        return None;
    };
    let (Event::StreamEnd, _) = parser.next()?.ok()? else {
        return None;
    };

    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut edits = Vec::with_capacity(ops.len());
    for op in ops {
        edits.push(plan(text, &root, op, newline)?);
    }
    edits.sort_unstable_by_key(|edit| edit.range.start);
    let mut output = Vec::with_capacity(yaml.len());
    let mut cursor = 0;
    let mut previous = None;
    for edit in edits {
        if previous == Some(edit.range.start) {
            return None;
        }
        output.extend_from_slice(yaml.get(cursor..edit.range.start)?);
        output.extend_from_slice(edit.replacement.as_bytes());
        previous = Some(edit.range.start);
        cursor = edit.range.end;
    }
    output.extend_from_slice(yaml.get(cursor..)?);
    Some(output)
}

struct Edit {
    range: Range<usize>,
    replacement: String,
}

fn plan(text: &str, root: &Node, op: &Op, newline: &str) -> Option<Edit> {
    let (path, key) = match op {
        Op::Rename { path, old, .. } | Op::Replace { path, old, .. } | Op::Remove { path, old } => (path, old),
        Op::Insert { path, before, .. } => (path, before),
    };
    let Children::Mapping(style, entries) = &root.descend(path)?.children else {
        return None;
    };
    let entry = entries.get(key.as_str())?;
    let range = entry.key.clone();
    let raw = text.get(range.clone())?;
    let render_key = |new: &str| match raw.as_bytes().first()? {
        b'\'' => Some(format!("'{new}'")),
        b'"' => Some(format!("\"{new}\"")),
        _ if raw == key => Some(new.to_owned()),
        _ => None,
    };
    if let Op::Rename { new, .. } = op {
        return Some(Edit {
            replacement: render_key(new)?,
            range,
        });
    }
    if let Op::Replace { new, value, .. } = op {
        let end = entry.value_end(text)?;
        return Some(Edit {
            range: range.start..end,
            replacement: format!("{}: {}", render_key(new)?, scalar(value, *style)?),
        });
    }

    let prefix = text.get(..range.start)?;
    let indent = prefix.rsplit('\n').next()?;
    if *style != StructureStyle::Block || !indent.bytes().all(|byte| byte == b' ') {
        return None;
    }
    if let Op::Insert { new, value, .. } = op {
        return Some(Edit {
            range: range.start..range.start,
            replacement: format!("{}: {}{newline}{indent}", render_key(new)?, scalar(value, *style)?),
        });
    }

    let end = entry.value_end(text)?;
    let tail = text.get(end..)?.split_inclusive('\n').next().unwrap_or_default();
    let rest = tail.trim_start_matches([' ', '\t']);
    let range = if rest.starts_with('#') {
        range.start..end + tail.len() - rest.len()
    } else if matches!(rest, "" | "\n" | "\r\n") {
        range.start - indent.len()..end + tail.len()
    } else {
        return None;
    };
    Some(Edit {
        range,
        replacement: String::new(),
    })
}

fn scalar(value: &Value, style: StructureStyle) -> Option<String> {
    if value.is_array() || value.is_object() {
        return None;
    }
    if style == StructureStyle::Block && value.is_string() {
        let yaml = serde_saphyr::to_string(value).ok()?;
        let scalar = yaml.trim_end_matches(['\r', '\n']);
        if !scalar.contains(['\r', '\n']) && !scalar.starts_with(['|', '>']) {
            return Some(scalar.to_owned());
        }
    }
    serde_json::to_string(value).ok()
}

struct Entry<'a> {
    key: Range<usize>,
    value: Node<'a>,
}

impl Entry<'_> {
    fn value_end(&self, text: &str) -> Option<usize> {
        let source = text
            .get(self.key.end..self.value.end)?
            .trim_end_matches([' ', '\t', '\r', '\n']);
        let value = source.trim_start().strip_prefix(':')?.trim_start();
        if value.is_empty() || (source.contains(['\r', '\n']) && source.contains('#')) {
            return None;
        }
        Some(self.key.end + source.len())
    }
}

struct Node<'a> {
    end: usize,
    children: Children<'a>,
}

enum Children<'a> {
    Scalar,
    Sequence(Vec<Node<'a>>),
    Mapping(StructureStyle, HashMap<Cow<'a, str>, Entry<'a>>),
}

impl Node<'_> {
    fn descend(&self, path: &[Step]) -> Option<&Self> {
        let mut node = self;
        for step in path {
            node = match (&node.children, step) {
                (Children::Mapping(_, entries), Step::Key(key)) => &entries.get(key.as_str())?.value,
                (Children::Sequence(elements), Step::Index(index)) => elements.get(*index)?,
                _ => return None,
            };
        }
        Some(node)
    }
}

fn parse<'a>(parser: &mut Parser<'a, StrInput<'a>>, depth: usize) -> Option<Node<'a>> {
    if depth > 128 {
        return None;
    }
    let (event, span) = parser.next()?.ok()?;
    let mut end = span.end.byte_offset()?;
    let children = match event {
        Event::Scalar(_, _, 0, None) => Children::Scalar,
        Event::SequenceStart(style, 0, None) => {
            let mut elements = Vec::new();
            while !matches!(parser.peek()?.ok()?.0, Event::SequenceEnd) {
                let element = parse(parser, depth + 1)?;
                end = element.end;
                elements.push(element);
            }
            let (_, close) = parser.next()?.ok()?;
            if style == StructureStyle::Flow {
                end = close.end.byte_offset()?;
            }
            Children::Sequence(elements)
        }
        Event::MappingStart(style, 0, None) => {
            let mut entries = HashMap::new();
            loop {
                let (event, span) = parser.next()?.ok()?;
                if matches!(event, Event::MappingEnd) {
                    if style == StructureStyle::Flow {
                        end = span.end.byte_offset()?;
                    }
                    break;
                }
                let Event::Scalar(name, _, 0, None) = event else {
                    return None;
                };
                let key = span.start.byte_offset()?..span.end.byte_offset()?;
                let value = parse(parser, depth + 1)?;
                end = value.end;
                if entries.insert(name, Entry { key, value }).is_some() {
                    return None;
                }
            }
            Children::Mapping(style, entries)
        }
        _ => return None,
    };
    Some(Node { end, children })
}
