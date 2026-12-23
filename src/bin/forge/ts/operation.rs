//! The operation of a method, which the runtime sends
//! (specs/12-runtime-library.md).

use forge::ts::{File, Fragment, frag, join, p};
use forge::{Location, Method};

use super::client::{Param, Request, operation_ident, response};
use super::codec::{codec, members_codec};
use super::pagination::{Kind, Paging};
use super::runtime;
use super::types::{js_string, key};

/// Declares the operation of `m`: its HTTP method and route, where its
/// parameters and body go, the codecs of its body and responses, and how it
/// pages.
pub(super) fn operation(f: &mut File, m: Method<'_>, request: &Request<'_>, paging: Option<&Paging<'_>>) {
    p!(
        f,
        "const ",
        operation_ident(f, m),
        ": ",
        runtime("Operation").ty(),
        " = {"
    );
    f.indent(|f| {
        p!(f, "method: ", js_string(m.http_method().as_str()), ",");
        p!(f, "route: ", js_string(&route(m, &request.params)), ",");
        let mut query = Vec::new();
        let mut joined = Vec::new();
        for param in &request.params {
            if let Location::Query { exploded } = param.location {
                query.push(format!("{}: {}", key(&param.name), js_string(param.field.wire_name())));
                if !exploded {
                    joined.push(js_string(&param.name));
                }
            }
        }
        if !query.is_empty() {
            p!(f, "query: { ", join(", ", query), " },");
        }
        if !joined.is_empty() {
            p!(f, "joined: [", join(", ", joined), "],");
        }
        if let Some(body) = &request.body {
            if request.flat {
                p!(f, r#"body: "flat","#);
            } else {
                p!(f, r#"body: "nested","#);
            }
            if body.media_type != "application/json" {
                p!(f, "contentType: ", js_string(body.media_type), ",");
            }
            let codec = codec(body.ty, true);
            if !codec.is_empty() {
                p!(f, "request: ", codec, ",");
            }
        }
        let (types, _) = response(m);
        if !types.is_empty() {
            let codec = members_codec(types, "union", true);
            p!(
                f,
                "response: ",
                if codec.is_empty() { frag!("null") } else { codec },
                ","
            );
        }
        error_codecs(f, m);
        if let Some(paging) = paging {
            p!(f, "pagination: ", pagination(paging), ",");
        }
    });
    p!(f, "};");
}

/// Returns the pagination of an operation, built with the runtime's
/// `cursor` or `offset`.
fn pagination(paging: &Paging<'_>) -> Fragment {
    let param = js_string(&paging.param);
    let items = path(&paging.items);
    match &paging.kind {
        Kind::Cursor { next } => frag!(runtime("cursor"), "(", param, ", ", items, ", ", path(next), ")"),
        Kind::Offset { counts, more } => {
            let mut options = Vec::new();
            if *counts {
                options.push("counts: true".to_owned());
            }
            if let Some(more) = more {
                options.push(format!("more: {}", path(more)));
            }
            if options.is_empty() {
                frag!(runtime("offset"), "(", param, ", ", items, ")")
            } else {
                frag!(
                    runtime("offset"),
                    "(",
                    param,
                    ", ",
                    items,
                    ", { ",
                    join(", ", options),
                    " })"
                )
            }
        }
    }
}

/// Returns a path of properties as a JavaScript array of strings.
fn path(names: &[String]) -> String {
    format!(
        "[{}]",
        names.iter().map(|n| js_string(n)).collect::<Vec<_>>().join(", ")
    )
}

/// Prints the declared error responses of an operation, by status: the
/// codec of a JSON body, true for a JSON body with nothing to convert, and
/// false for a body that is not JSON. Error responses that are all not JSON
/// are read like undeclared ones, so they are left out.
fn error_codecs(f: &mut File, m: Method<'_>) {
    let mut json = false;
    let errors = join(
        ", ",
        m.errors().map(|r| {
            let status = if r.status() == "default" {
                "default".to_owned()
            } else {
                js_string(r.status())
            };
            let Some(content) = r.json() else {
                return frag!(status, ": false");
            };
            json = true;
            let codec = codec(content.ty(), true);
            frag!(status, ": ", if codec.is_empty() { frag!("true") } else { codec })
        }),
    );
    if json {
        p!(f, "errors: { ", errors, " },");
    }
}

/// Returns the path of a method with each path parameter as the name of its
/// field in braces.
fn route(m: Method<'_>, params: &[Param<'_>]) -> String {
    let mut path = m.path().to_owned();
    for param in params {
        if param.location == Location::Path {
            let wire = format!("{{{}}}", param.field.wire_name());
            path = path.replace(&wire, &format!("{{{}}}", param.name));
        }
    }
    path
}
