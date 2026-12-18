//! Project method inputs, not any particular generator's runtime options.

use forge::{Json, Location, Method, Model, Name, Scalar, Type};
use serde::Serialize;

#[derive(Serialize)]
pub(super) struct Flag {
    name: String,
    required: bool,
    positional: bool,
    #[serde(skip)]
    renamed: bool,
}

/// `x-forge-params` keys use wire names, even when a field has been renamed.
struct Overrides<'f>(Option<&'f Json>);

impl<'f> Overrides<'f> {
    fn get(&self, key: &str) -> Self {
        Self(self.0.and_then(|o| o.get(key)))
    }

    fn boolean(&self, key: &str, default: bool) -> bool {
        self.get(key).0.and_then(Json::as_bool).unwrap_or(default)
    }

    fn flag(&self, natural: String, required: bool, positional: bool) -> Flag {
        let name = self.get("flagName").0.and_then(Json::as_str).filter(|s| !s.is_empty());
        Flag {
            name: name.map_or(natural, |name| Name::new(name).kebab()),
            required,
            positional,
            renamed: name.is_some(),
        }
    }
}

/// A parameter and a body field can share an input. Keep the first slot
/// and its requiredness. Leave explicit flagName collisions visible.
fn push_input(flags: &mut Vec<Flag>, input: Flag) {
    if input.renamed || !flags.iter().any(|f| !f.renamed && f.name == input.name) {
        flags.push(input);
    }
}

pub(super) fn of(method: Method<'_>) -> Vec<Flag> {
    let mut flags = Vec::new();
    let overrides = Overrides(method.extension("x-forge-params"));
    // A request with both parameters and a flattened object body places
    // the parameter object first in an intersection. Only parameters have
    // a location, so a body-only object never contributes parameters.
    let params = match method.request() {
        Some(Type::Intersection(i)) => i.members().next(),
        request => request,
    };
    if let Some(Type::Object(object)) = params {
        let name = method.name().kebab();
        let subject = if name == "list" || name.starts_with("bulk") {
            None
        } else {
            object
                .fields()
                .filter(|&f| method.location(f) == Some(Location::Path))
                .last()
                .map(|f| f.wire_name())
        };
        for field in object.fields() {
            let Some(location) = method.location(field) else {
                continue;
            };
            let options = overrides.get(field.wire_name());
            if options.boolean("hidden", false) {
                continue;
            }
            let path = location == Location::Path;
            let defaulted = path && options.get("default").0.is_some_and(|v| !v.is_null());
            flags.push(options.flag(
                field.name().kebab(),
                !defaulted && options.boolean("required", field.is_required()),
                path && !defaulted && options.boolean("positional", Some(field.wire_name()) == subject),
            ));
        }
    }
    if let Some(headers) = method.headers() {
        for field in headers.fields() {
            let options = overrides.get(field.wire_name());
            // Header names are case-insensitive. Only a distinct SDK
            // name introduces word boundaries from mixed case.
            let natural = if field.name() == &Name::new(field.wire_name()) {
                Name::new(&field.wire_name().to_ascii_lowercase()).kebab()
            } else {
                field.name().kebab()
            };
            push_input(&mut flags, options.flag(natural, field.is_required(), false));
        }
    }
    if let Some(body) = method.body() {
        let mut inputs = Vec::new();
        // Forge selects a single JSON schema. A multipart form is an
        // alternative to it, even if the JSON schema has no fields.
        let forms = body.contents().filter(|c| c.media_type() == "multipart/form-data");
        for (index, content) in body.json().into_iter().chain(forms).enumerate() {
            let fields = body_flags(content.ty(), "", "", &overrides, &mut Vec::new(), !content.is_json());
            merge(&mut inputs, fields, index > 0);
        }
        for input in inputs {
            push_input(&mut flags, input);
        }
    }
    flags
}

/// Return writable leaves in declaration order. Follow a model once per
/// path: two siblings can reference the same model, and a model can recurse.
fn body_flags<'f>(
    ty: Type<'f>,
    wire: &str,
    prefix: &str,
    overrides: &Overrides<'f>,
    active: &mut Vec<Model<'f>>,
    multipart: bool,
) -> Vec<Flag> {
    let mut flags = Vec::new();
    match ty {
        Type::Model(model) if !active.contains(&model) => {
            active.push(model);
            flags = body_flags(model.ty(), wire, prefix, overrides, active, multipart);
            active.pop();
        }
        Type::Object(object) if object.fields().len() > 0 => {
            for field in object.fields().filter(|f| !f.is_read_only()) {
                if multipart {
                    let options = overrides.get(field.wire_name());
                    // An object-valued part is sent as a single field.
                    let name = Name::new(field.wire_name()).kebab();
                    flags.push(options.flag(name, options.boolean("required", field.is_required()), false));
                    continue;
                }
                let mut key = field.wire_name().to_owned();
                let mut name = field.name().kebab();
                if !wire.is_empty() {
                    key = format!("{wire}.{key}");
                    name = format!("{prefix}-{name}");
                }
                let mut children = body_flags(field.ty(), &key, &name, overrides, active, false);
                let required = overrides.get(&key).boolean("required", field.is_required());
                for child in &mut children {
                    child.required &= required;
                }
                flags.extend(children);
            }
        }
        Type::Intersection(i) => {
            for member in i.members() {
                merge(
                    &mut flags,
                    body_flags(member, wire, prefix, overrides, active, multipart),
                    false,
                );
            }
        }
        Type::Union(u) => {
            let members = u.members().filter(|t| !matches!(t, Type::Scalar(Scalar::Null)));
            for (index, member) in members.enumerate() {
                merge(
                    &mut flags,
                    body_flags(member, wire, prefix, overrides, active, multipart),
                    index > 0,
                );
            }
        }
        _ if !wire.is_empty() => {
            let options = overrides.get(wire);
            let positional = !wire.contains('.')
                && match ty {
                    Type::Scalar(Scalar::Boolean) | Type::Object(_) | Type::Model(_) => false,
                    Type::Array(a) => !matches!(a.elem(), Type::Array(_) | Type::Object(_)),
                    _ => true,
                };
            flags.push(options.flag(
                prefix.to_owned(),
                true,
                positional && options.boolean("positional", false),
            ));
        }
        _ => {}
    }
    flags
}

/// An intersection requires a flag if any member does. A union requires
/// it only if all members do, including those that omit the field.
fn merge(flags: &mut Vec<Flag>, others: Vec<Flag>, union: bool) {
    if union {
        for flag in flags.iter_mut() {
            flag.required &= others.iter().any(|other| flag.name == other.name && other.required);
        }
    }
    for mut other in others {
        if let Some(flag) = flags.iter_mut().find(|f| f.name == other.name) {
            if !union {
                flag.required |= other.required;
            }
        } else {
            other.required &= !union;
            flags.push(other);
        }
    }
}
