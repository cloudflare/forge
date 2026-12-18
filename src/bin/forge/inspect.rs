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
    /// operationId, with its HTTP method and path. Other tools' extensions
    /// are not read: run `forge normalize` on the document first.
    Methods(Spec),
}

#[derive(clap::Args)]
struct Spec {
    /// Include parameter names, requiredness and explicit positional settings.
    #[arg(long)]
    parameters: bool,

    /// The OpenAPI document, in YAML or JSON, or - to read it from standard
    /// input.
    spec: PathBuf,
}

pub fn run(args: Args) -> Result<(), Err> {
    match args.command {
        Command::Methods(Spec { spec, parameters }) => print(&methods(&super::read(&spec)?, parameters)),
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
fn methods(forge: &Forge, include_parameters: bool) -> Value {
    forge
        .groups()
        .flat_map(|group| group.methods())
        .map(|m| {
            let mut entry = method(m);
            if include_parameters {
                entry["parameters"] = parameters(m).map_or(Value::Null, Value::Array);
            }
            entry
        })
        .collect()
}

fn method(method: Method<'_>) -> Value {
    json!({
        "group": method.group().path().map(Name::kebab).collect::<Vec<_>>(),
        "name": method.name().kebab(),
        "method": method.http_method().as_str(),
        "path": method.path(),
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
            let defaulted = path && options.and_then(|o| o.get("default")).is_some_and(|v| !v.is_null());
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
        let forms = body.contents().filter(|c| c.media_type() == "multipart/form-data");
        let mut alternatives = body.json().into_iter().chain(forms);
        if let Some(content) = alternatives.next() {
            if alternatives.next().is_some() {
                return None;
            }
            properties(
                content.ty(),
                !content.is_json(),
                &mut Vec::new(),
                &mut Vec::new(),
                overrides,
                &mut result,
            )?;
        }
    }
    Some(result)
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
    if positional
        && !defaulted
        && let Some(value) = options.get("positional")
    {
        entry["positional"] = value.as_bool()?.into();
    }
    out.push(entry);
    Some(())
}

/// Follow model references on this path only. Arrays and multipart parts
/// each contribute one parameter, regardless of their internal fields.
fn properties<'f>(
    ty: Type<'f>,
    multipart: bool,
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
            properties(model.ty(), multipart, path, active, overrides, out)?;
            active.pop();
        }
        Type::Intersection(i) => {
            for member in i.members() {
                properties(member, multipart, path, active, overrides, out)?;
            }
        }
        Type::Union(u) => {
            let mut members = u.members().filter(|m| !matches!(m, Type::Scalar(Scalar::Null)));
            let member = members.next()?;
            if members.next().is_some() {
                return None;
            }
            properties(member, multipart, path, active, overrides, out)?;
        }
        Type::Object(object) if object.fields().len() > 0 => {
            for field in object.fields().filter(|f| !f.is_read_only()) {
                if multipart {
                    let name = Name::new(field.wire_name()).kebab();
                    let options = overrides.get(field.wire_name());
                    parameter(out, options, name, field.is_required(), false, false)?;
                } else {
                    path.push(field);
                    properties(field.ty(), multipart, path, active, overrides, out)?;
                    path.pop();
                }
            }
        }
        _ if !path.is_empty() => {
            let wire = path.iter().map(|f| f.wire_name()).collect::<Vec<_>>().join(".");
            let name = path.iter().map(|f| f.name().kebab()).collect::<Vec<_>>().join("-");
            let positional = path.len() == 1
                && match ty {
                    Type::Scalar(Scalar::Boolean) | Type::Object(_) => false,
                    Type::Array(a) => matches!(a.elem(), Type::Scalar(_) | Type::Enum(_)),
                    _ => true,
                };
            let required = path.iter().all(|f| f.is_required());
            parameter(out, overrides.get(&wire), name, required, positional, false)?;
        }
        _ => {}
    }
    Some(())
}
