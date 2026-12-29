//! The pagination of a method, read from its `x-forge-pagination` extension.
//! The keys follow Fern's `x-fern-pagination`, so `forge normalize` can map
//! one onto the other. Each value is a `$request.` or `$response.`
//! expression: a query parameter of the operation, or a dotted path of
//! properties in its success response, by wire name.

use std::collections::HashSet;

use forge::{Json, Location, Method, Model, Scalar, Type};

use super::client::{Request, response};

/// The extension the TypeScript target reads.
pub(super) const EXTENSION: &str = "x-forge-pagination";

/// How a method pages, with request fields and response properties named
/// as the SDK names them.
pub(super) struct Paging<'f> {
    /// The request field that picks the page.
    pub(super) param: String,
    /// The properties that lead to the items of a page.
    pub(super) items: Vec<String>,
    /// The type of an item.
    pub(super) item: Type<'f>,
    pub(super) kind: Kind,
}

/// The kind of pagination.
pub(super) enum Kind {
    /// The properties that lead to the cursor of the next page.
    Cursor { next: Vec<String> },
    /// An offset, which counts items when the extension sets `step`, and
    /// numbers pages otherwise. `more` leads to a boolean that says whether
    /// there is a next page.
    Offset { counts: bool, more: Option<Vec<String>> },
}

/// Returns how `m` pages, or `None` when it has no `x-forge-pagination`.
/// Pagination by `next_uri` or `next_path` isn't supported yet: the method
/// gets no pagination, so it returns one page. The generator has no way to
/// warn that also works as a WebAssembly plugin. Any other problem with the
/// extension is an error.
pub(super) fn paging<'f>(m: Method<'f>, request: &Request<'f>) -> Result<Option<Paging<'f>>, String> {
    let Some(value) = m.extension(EXTENSION) else {
        return Ok(None);
    };
    let err = |message: String| format!("{} {}: {EXTENSION}: {message}", m.http_method().as_str(), m.path());
    let Some(entries) = value.as_object() else {
        return Err(err("must be an object".to_owned()));
    };
    for (key, _) in entries {
        match key.as_str() {
            "cursor" | "next_cursor" | "offset" | "step" | "has-next-page" | "results" => {}
            "next_uri" | "next_path" => return Ok(None),
            _ => return Err(err(format!("unknown key {key:?}"))),
        }
    }
    let get = |key: &str| -> Result<Option<&str>, String> {
        match value.get(key) {
            None => Ok(None),
            Some(Json::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(err(format!("{key} must be a string"))),
        }
    };

    let body = match response(m).0[..] {
        [ty] => ty,
        [] => {
            return Err(err(
                "the operation has no JSON success response to page through".to_owned()
            ));
        }
        _ => return Err(err("the operation has more than one JSON success response".to_owned())),
    };
    let results = get("results")?.ok_or_else(|| err("results is required".to_owned()))?;
    let (items, list) = response_path(body, results).map_err(|e| err(format!("results: {e}")))?;
    let item = elem(list).ok_or_else(|| err(format!("results: {results} isn't an array")))?;

    let (param_key, kind) = match (get("cursor")?, get("offset")?) {
        (Some(_), Some(_)) => return Err(err("set cursor or offset, not both".to_owned())),
        (None, None) => return Err(err("cursor or offset is required".to_owned())),
        (Some(_), None) => {
            if get("step")?.is_some() || get("has-next-page")?.is_some() {
                return Err(err("step and has-next-page go with offset, not cursor".to_owned()));
            }
            let next = get("next_cursor")?.ok_or_else(|| err("next_cursor is required with cursor".to_owned()))?;
            let (next, _) = response_path(body, next).map_err(|e| err(format!("next_cursor: {e}")))?;
            ("cursor", Kind::Cursor { next })
        }
        (None, Some(_)) => {
            if get("next_cursor")?.is_some() {
                return Err(err("next_cursor goes with cursor, not offset".to_owned()));
            }
            let counts = match get("step")? {
                Some(step) => {
                    request_field(request, step).map_err(|e| err(format!("step: {e}")))?;
                    true
                }
                None => false,
            };
            let more = match get("has-next-page")? {
                Some(more) => Some(
                    response_path(body, more)
                        .map_err(|e| err(format!("has-next-page: {e}")))?
                        .0,
                ),
                None => None,
            };
            ("offset", Kind::Offset { counts, more })
        }
    };
    let param = get(param_key)?.unwrap_or_default();
    let param = request_field(request, param).map_err(|e| err(format!("{param_key}: {e}")))?;
    Ok(Some(Paging {
        param,
        items,
        item,
        kind,
    }))
}

/// Returns the request field of the query parameter named in the
/// expression `$request.<name>`.
fn request_field(request: &Request<'_>, expr: &str) -> Result<String, String> {
    let name = expr
        .strip_prefix("$request.")
        .ok_or_else(|| format!("{expr} must start with $request."))?;
    request
        .params
        .iter()
        .find(|p| matches!(p.location, Location::Query { .. }) && p.field.wire_name() == name)
        .map(|p| p.name.clone())
        .ok_or_else(|| format!("{expr} isn't a query parameter of the operation"))
}

/// Returns the SDK's names of the properties in the expression
/// `$response.<a>.<b>`, and the type of the last one.
fn response_path<'f>(body: Type<'f>, expr: &str) -> Result<(Vec<String>, Type<'f>), String> {
    let path = expr
        .strip_prefix("$response.")
        .ok_or_else(|| format!("{expr} must start with $response."))?;
    let mut names = Vec::new();
    let mut ty = body;
    for key in path.split('.') {
        let field = find_field(ty, key, &mut HashSet::new())
            .ok_or_else(|| format!("{expr}: the response has no property {key:?} there"))?;
        names.push(field.name().camel());
        ty = field.ty();
    }
    Ok((names, ty))
}

/// Returns the field `key`, by wire name, of `ty` or of a model, member or
/// non-null alternative it is made of. `seen` has the models already
/// followed.
fn find_field<'f>(ty: Type<'f>, key: &str, seen: &mut HashSet<Model<'f>>) -> Option<forge::Field<'f>> {
    match ty {
        Type::Object(object) => object.fields().find(|f| f.wire_name() == key),
        Type::Model(m) => {
            if !seen.insert(m) {
                return None;
            }
            find_field(m.ty(), key, seen)
        }
        Type::Intersection(i) => i.members().find_map(|t| find_field(t, key, seen)),
        Type::Union(u) => u.members().find_map(|t| find_field(t, key, seen)),
        _ => None,
    }
}

/// Returns the type of the items of `ty` when it is an array, a model of
/// one, or an array or null.
fn elem(ty: Type<'_>) -> Option<Type<'_>> {
    match ty {
        Type::Array(array) => Some(array.elem()),
        Type::Model(m) => elem(m.ty()),
        Type::Union(u) => {
            let mut members = u.members().filter(|t| !matches!(t, Type::Scalar(Scalar::Null)));
            match (members.next(), members.next()) {
                (Some(t), None) => elem(t),
                _ => None,
            }
        }
        _ => None,
    }
}
