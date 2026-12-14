//! What a document means, which is where a key is to be rewritten or checked.
//!
//! The walk follows the document down from `paths` and `components` to the
//! operations, the parameters and the schemas, which are the objects that have
//! keys to rewrite, and also visits `info`, `servers`, `tags`, `headers`, and
//! `securitySchemes` to report unsupported extensions from selected sources.
//! What is below an object is found by what kind of object it is and what the
//! key is, in [`child`].

use serde_json::{Map, Value};

use super::document::{Options, Report};
use super::vendor::{Change, Native};

/// A kind of object that is read.
#[derive(Clone, Copy)]
enum Kind {
    Document,
    Components,
    PathItem,
    Operation,
    /// An alias of an operation, which has the keys of one.
    Alias,
    Parameter,
    /// A request body or a response, with `content` and (on responses) `headers`.
    Body,
    /// A media type, which has nothing but a `schema` to read.
    Media,
    Schema,
    /// Any other OpenAPI object where nothing is rewritten, walked only to
    /// report unsupported extensions from selected sources.
    Other,
}

/// How what is read is held by the key that has it.
#[derive(Clone, Copy)]
enum Shape {
    /// The value is one object.
    One(Kind),
    /// The value is an object, and each of its members is.
    Values(Kind),
    /// The value is an object, and each member that is not an extension is.
    Entries(Kind),
    /// The value is an array, and each of its elements is.
    Elements(Kind),
}

/// Returns what the member `key` of an object of the kind `kind` holds, if
/// `forge` reads it or checks it for unsupported compatibility extensions.
fn child(kind: Kind, key: &str, value: &Value) -> Option<Shape> {
    use Kind::*;
    use Shape::*;
    Some(match (kind, key) {
        (Document, "info") => One(Other),
        (Document, "servers" | "tags") => Elements(Other),
        (Document, "paths") => Entries(PathItem),
        (Document, "components") => One(Components),
        (Components, "schemas") => Values(Schema),
        (Components, "parameters") => Values(Parameter),
        (Components, "requestBodies" | "responses") => Values(Body),
        (Components, "headers" | "securitySchemes") => Values(Other),
        (Components, "pathItems") => Values(PathItem),
        (PathItem, "servers") => Elements(Other),
        (PathItem, "parameters") => Elements(Parameter),
        (
            PathItem,
            "get" | "put" | "post" | "delete" | "options" | "head" | "patch" | "trace" | "query" | "connect",
        ) => One(Operation),
        (PathItem, "additionalOperations") => Values(Operation),
        (Operation, "servers") => Elements(Other),
        (Operation, "parameters") => Elements(Parameter),
        (Operation, "requestBody") => One(Body),
        (Operation, "responses") => Entries(Body),
        (Operation, "x-forge-aliases") => Elements(Alias),
        (Parameter, "schema") => One(Schema),
        (Parameter, "content") => Values(Media),
        (Body, "content") => Values(Media),
        (Body, "headers") => Values(Other),
        (Media, "schema") => One(Schema),
        (Schema, "properties" | "$defs") => Values(Schema),
        (Schema, "additionalProperties" | "unevaluatedProperties") => One(Schema),
        (Schema, "items") if value.is_object() => One(Schema),
        (Schema, "items" | "allOf" | "anyOf" | "oneOf") => Elements(Schema),
        _ => return None,
    })
}

/// One step of the path from the document root to a value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Step {
    Key(String),
    Index(usize),
}

/// A key rewrite the YAML path can apply surgically.
#[derive(Debug)]
pub(super) enum Op {
    /// Replace the key name of an existing entry; the value is kept.
    Rename {
        path: Vec<Step>,
        old: String,
        new: &'static str,
    },
    /// Replace both the key name and the value of an existing entry.
    Replace {
        path: Vec<Step>,
        old: String,
        new: &'static str,
        value: Value,
    },
    /// Remove an entry (its native equivalent is already present).
    Remove { path: Vec<Step>, old: String },
    /// Insert a new entry right before `before` (`--leave-old-extensions`).
    Insert {
        path: Vec<Step>,
        before: String,
        new: &'static str,
        value: Value,
    },
}

/// Walks a document, which is changed, and returns what was done.
pub(super) fn walk(document: &mut Value, options: &Options, edits: Option<&mut Vec<Op>>) -> Report {
    let mut walk = Walk {
        options,
        report: Report::default(),
        edits,
        path: Vec::new(),
    };
    walk.visit(Kind::Document, document);
    walk.report
}

struct Walk<'o> {
    options: &'o Options<'o>,
    report: Report,
    edits: Option<&'o mut Vec<Op>>,
    path: Vec<Step>,
}

impl Walk<'_> {
    fn at(&mut self, step: impl FnOnce() -> Step, visit: impl FnOnce(&mut Self)) {
        if self.edits.is_some() {
            self.path.push(step());
            visit(self);
            self.path.pop();
        } else {
            visit(self);
        }
    }

    /// Reads an object of the kind `kind`: its keys that are to be rewritten
    /// are, and then what is in it that is read.
    fn visit(&mut self, kind: Kind, value: &mut Value) {
        let Some(members) = value.as_object_mut() else {
            return;
        };
        match kind {
            Kind::Operation | Kind::Alias => self.rewrite(members, Kind::Operation),
            Kind::Parameter => self.rewrite(members, Kind::Parameter),
            Kind::Schema => self.rewrite(members, Kind::Schema),
            Kind::Document | Kind::Components | Kind::PathItem | Kind::Body | Kind::Media | Kind::Other => {
                self.check_unsupported(members);
            }
        }
        for (key, member) in members.iter_mut() {
            let Some(shape) = child(kind, key, member) else {
                continue;
            };
            self.at(
                || Step::Key(key.clone()),
                |walk| match shape {
                    Shape::One(kind) => walk.visit(kind, member),
                    Shape::Values(kind) | Shape::Entries(kind) => {
                        if let Some(members) = member.as_object_mut() {
                            for (key, member) in members {
                                if matches!(shape, Shape::Entries(_)) && key.starts_with("x-") {
                                    walk.record_if_unsupported(key);
                                } else {
                                    walk.at(|| Step::Key(key.clone()), |walk| walk.visit(kind, member));
                                }
                            }
                        }
                    }
                    Shape::Elements(kind) => {
                        if let Some(elements) = member.as_array_mut() {
                            for (index, element) in elements.iter_mut().enumerate() {
                                walk.at(|| Step::Index(index), |walk| walk.visit(kind, element));
                            }
                        }
                    }
                },
            );
        }
    }

    /// Decides what to do to the compatibility keys of one object and does it.
    fn rewrite(&mut self, members: &mut Map<String, Value>, kind: Kind) {
        let normalizers: Vec<_> = members
            .keys()
            .filter(|key| key.starts_with("x-"))
            .filter_map(|key| {
                // The first source with a normalizer for the key wins.
                let normalizer = self.options.sources.iter().find_map(|source| match kind {
                    Kind::Operation => source.definition(key),
                    Kind::Parameter => source.parameter(key),
                    Kind::Schema => source.schema(key),
                    Kind::Document
                    | Kind::Components
                    | Kind::PathItem
                    | Kind::Alias
                    | Kind::Body
                    | Kind::Media
                    | Kind::Other => None,
                });
                normalizer.map_or_else(
                    || {
                        self.record_if_unsupported(key);
                        None
                    },
                    |normalizer| Some((key.clone(), normalizer)),
                )
            })
            .collect();

        for (original, normalizer) in normalizers {
            let Some(Native {
                key: native,
                value,
                change,
            }) = members.get(&original).and_then(|value| normalizer.normalize(value))
            else {
                self.record_if_unsupported(&original);
                continue;
            };

            // The native value wins when both are present. Keeping
            // compatibility keys makes this object already normalized;
            // otherwise the old key is removed without touching the native one.
            if members.contains_key(native) {
                if !self.options.leave_old_extensions {
                    members.shift_remove(&original);
                    self.report.record(&original, Change::plain());
                    if let Some(edits) = &mut self.edits {
                        edits.push(Op::Remove {
                            path: self.path.clone(),
                            old: original,
                        });
                    }
                }
                continue;
            }

            let at = members
                .keys()
                .position(|key| *key == original)
                .expect("the compatibility key was found in its container");
            let removed = if self.options.leave_old_extensions {
                None
            } else {
                members.shift_remove(&original)
            };
            let replace = value.is_some();
            let value = value.or(removed).unwrap_or_else(|| members[&original].clone());
            self.report.record(&original, change);
            if let Some(edits) = &mut self.edits {
                let path = self.path.clone();
                edits.push(if self.options.leave_old_extensions {
                    Op::Insert {
                        path,
                        before: original,
                        new: native,
                        value: value.clone(),
                    }
                } else if replace {
                    Op::Replace {
                        path,
                        old: original,
                        new: native,
                        value: value.clone(),
                    }
                } else {
                    Op::Rename {
                        path,
                        old: original,
                        new: native,
                    }
                });
            }
            members.shift_insert(at, native.to_owned(), value);
        }
    }

    /// Records every unsupported extension of a selected source on `members`.
    fn check_unsupported(&mut self, members: &Map<String, Value>) {
        for key in members.keys() {
            if key.starts_with("x-") {
                self.record_if_unsupported(key);
            }
        }
    }

    /// Records `key` as unsupported if any selected compatibility source owns it.
    fn record_if_unsupported(&mut self, key: &str) {
        if self.options.sources.iter().any(|source| source.owns(key)) {
            self.report.record_unsupported(key);
        }
    }
}
