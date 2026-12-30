//! `forge inspect`, which prints what forge reads in a document.

use std::io::{self, Write};
use std::path::PathBuf;

use forge::{Err, Field, Forge, Json, Location, Method, Model, Name, Scalar, Type};
use serde_json::{Value, json};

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
    /// operationId, with its HTTP method, path and parameters. Other tools'
    /// extensions are not read: run `forge normalize` on the document first.
    Methods(Spec),
}

#[derive(clap::Args)]
struct Spec {
    /// The OpenAPI document, in YAML or JSON, or - to read it from standard
    /// input.
    spec: PathBuf,
}

pub fn run(args: Args) -> Result<(), Err> {
    match args.command {
        Command::Methods(Spec { spec }) => print(&methods(&super::read(&spec)?)),
    }
}

/// Prints `value` to standard output.
fn print(value: &Value) -> Result<(), Err> {
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, value)?;
    writeln!(out)?;
    Ok(())
}

/// Returns every method of `forge` as JSON, in the order of
/// [`Forge::groups`], and by name within a group.
fn methods(forge: &Forge) -> Value {
    forge.groups().flat_map(|group| group.methods()).map(method).collect()
}

fn method(method: Method<'_>) -> Value {
    json!({
        "group": method.group().path().map(Name::kebab).collect::<Vec<_>>(),
        "name": method.name().kebab(),
        "method": method.http_method().as_str(),
        "path": method.path(),
        "parameters": parameters(method).map_or(Value::Null, Value::Array),
        "hidden": method.is_hidden(),
        "deprecated": method.is_deprecated(),
        "availability": method.availability().map(|availability| availability.as_str()),
    })
}

/// Keep an ambiguous method in the output, but never return a partial list.
fn parameters(method: Method<'_>) -> Option<Vec<Value>> {
    let mut result = Vec::new();
    let overrides = match method.extension("x-forge-params") {
        None => &Json::Null,
        Some(o @ Json::Object(_)) => o,
        Some(_) => return None,
    };
    // Forge puts the parameter object first when it combines it with a body.
    let request = match method.request() {
        Some(Type::Intersection(i)) => i.members().next(),
        other => other,
    };
    if let Some(Type::Object(object)) = request {
        for field in object.fields() {
            let Some(location) = method.location(field) else {
                continue;
            };
            let options = overrides.get(field.wire_name());
            let path = location == Location::Path;
            let defaulted = if path {
                match options.and_then(|o| o.get("default")) {
                    None | Some(Json::Null) => false,
                    Some(Json::Bool(_) | Json::Number(_) | Json::String(_)) => true,
                    Some(_) => return None,
                }
            } else {
                false
            };
            let name = field.name().kebab();
            parameter(&mut result, options, name, field.is_required(), path, defaulted)?;
        }
    }
    if let Some(headers) = method.headers() {
        for field in headers.fields() {
            let name = if field.name() == &Name::new(field.wire_name()) {
                Name::new(&field.wire_name().to_ascii_lowercase()).kebab()
            } else {
                field.name().kebab()
            };
            let options = overrides.get(field.wire_name());
            parameter(&mut result, options, name, field.is_required(), false, false)?;
        }
    }
    if let Some(body) = method.body() {
        if body.contents().any(|c| !c.is_json() && !is_multipart(c.media_type())) {
            return None;
        }
        let forms: Vec<_> = body.contents().filter(|c| is_multipart(c.media_type())).collect();
        let json = body.json();
        if (json.is_some() && !forms.is_empty()) || forms.len() > 1 {
            return None;
        }
        if let Some(content) = json.or_else(|| forms.into_iter().next()) {
            properties(
                content.ty(),
                !content.is_json(),
                body.is_required(),
                &mut Vec::new(),
                &mut Vec::new(),
                overrides,
                &mut result,
            )?;
        } else if body.is_required() {
            return None;
        }
    }
    Some(result)
}

fn is_multipart(media_type: &str) -> bool {
    media_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .eq_ignore_ascii_case("multipart/form-data")
}

/// Overrides use the original wire path, even for renamed properties.
fn parameter(
    out: &mut Vec<Value>,
    options: Option<&Json>,
    name: String,
    required: bool,
    positional: bool,
    defaulted: bool,
) -> Option<()> {
    let options = match options {
        None => &Json::Null,
        Some(o @ Json::Object(_)) => o,
        Some(_) => return None,
    };
    let boolean = |key, fallback| match options.get(key) {
        None => Some(fallback),
        Some(value) => value.as_bool(),
    };
    if boolean("hidden", false)? {
        return Some(());
    }
    let name = match options.get("flagName") {
        Some(n) => n.as_str()?,
        None => &name,
    };
    if name.is_empty() || Name::new(name).kebab() != name || out.iter().any(|p| p["name"] == name) {
        return None;
    }
    let required = boolean("required", required)? && !defaulted;
    let mut entry = json!({"name": name, "required": required});
    if let Some(value) = options.get("positional") {
        let flag = value.as_bool()?;
        if positional && !defaulted {
            entry["positional"] = flag.into();
        }
    }
    out.push(entry);
    Some(())
}

/// Reports whether `ty` resolves to a field-bearing object that should be flattened.
fn has_fields<'f>(ty: Type<'f>, active: &mut Vec<Model<'f>>) -> Option<bool> {
    match ty {
        Type::Model(model) => {
            if active.contains(&model) {
                return None;
            }
            active.push(model);
            let result = has_fields(model.ty(), active);
            active.pop();
            result
        }
        Type::Intersection(i) => {
            let mut saw_fields = None;
            for member in i.members() {
                let member_fields = has_fields(member, active)?;
                if saw_fields.is_some_and(|prev| prev != member_fields) {
                    return None;
                }
                saw_fields = Some(member_fields);
            }
            Some(saw_fields.unwrap_or(false))
        }
        Type::Union(u) => {
            let mut members = u.members().filter(|m| !matches!(m, Type::Scalar(Scalar::Null)));
            let member = members.next()?;
            if members.next().is_some() {
                return None;
            }
            has_fields(member, active)
        }
        Type::Object(object) => Some(object.fields().len() > 0),
        _ => Some(false),
    }
}

/// Reports whether an array's element type is a scalar (other than boolean/null) or enum,
/// unwrapping `$ref` models and nullable unions.
fn is_positional_array_elem<'f>(ty: Type<'f>, active: &mut Vec<Model<'f>>) -> bool {
    match ty {
        Type::Model(model) => {
            if active.contains(&model) {
                return false;
            }
            active.push(model);
            let ok = is_positional_array_elem(model.ty(), active);
            active.pop();
            ok
        }
        Type::Union(u) => {
            let mut members = u.members().filter(|m| !matches!(m, Type::Scalar(Scalar::Null)));
            let Some(member) = members.next() else {
                return false;
            };
            members.next().is_none() && is_positional_array_elem(member, active)
        }
        Type::Scalar(s) => !matches!(s, Scalar::Boolean | Scalar::Null),
        Type::Enum(_) => true,
        _ => false,
    }
}

/// Follow model references on this path only. Arrays and multipart parts
/// each contribute one parameter, regardless of their internal fields.
fn properties<'f>(
    ty: Type<'f>,
    multipart: bool,
    body_required: bool,
    path: &mut Vec<Field<'f>>,
    active: &mut Vec<Model<'f>>,
    overrides: &Json,
    out: &mut Vec<Value>,
) -> Option<()> {
    match ty {
        Type::Model(model) => {
            if active.contains(&model) {
                return None;
            }
            active.push(model);
            properties(model.ty(), multipart, body_required, path, active, overrides, out)?;
            active.pop();
        }
        Type::Intersection(i) => {
            if !path.is_empty() && !has_fields(ty, active)? {
                let wire = path.iter().map(|f| f.wire_name()).collect::<Vec<_>>().join(".");
                let name = path.iter().map(|f| f.name().kebab()).collect::<Vec<_>>().join("-");
                let required = body_required && path.iter().all(|f| f.is_required());
                return parameter(out, overrides.get(&wire), name, required, false, false);
            }
            for member in i.members() {
                properties(member, multipart, body_required, path, active, overrides, out)?;
            }
        }
        Type::Union(u) => {
            let mut members = u.members().filter(|m| !matches!(m, Type::Scalar(Scalar::Null)));
            let member = members.next()?;
            if members.next().is_some() {
                return None;
            }
            properties(member, multipart, body_required, path, active, overrides, out)?;
        }
        Type::Object(object) if object.fields().len() > 0 => {
            for field in object.fields().filter(|f| !f.is_read_only()) {
                if multipart {
                    let name = field.name().kebab();
                    let options = overrides.get(field.wire_name());
                    let required = body_required && field.is_required();
                    parameter(out, options, name, required, false, false)?;
                } else {
                    path.push(field);
                    properties(field.ty(), multipart, body_required, path, active, overrides, out)?;
                    path.pop();
                }
            }
        }
        _ if !path.is_empty() => {
            let wire = path.iter().map(|f| f.wire_name()).collect::<Vec<_>>().join(".");
            let name = path.iter().map(|f| f.name().kebab()).collect::<Vec<_>>().join("-");
            let positional = path.len() == 1
                && match ty {
                    Type::Scalar(Scalar::Boolean | Scalar::Null) | Type::Object(_) => false,
                    Type::Array(a) => is_positional_array_elem(a.elem(), active),
                    _ => true,
                };
            let required = body_required && path.iter().all(|f| f.is_required());
            parameter(out, overrides.get(&wire), name, required, positional, false)?;
        }
        _ => return None,
    }
    Some(())
}
