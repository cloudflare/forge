//! Sequential Cap'n Web server generator for `wasm32-unknown-unknown`.
//!
//! Mirrors `src/bin/forge/capnweb.rs` without `rayon` thread spawning so it
//! compiles and runs inside WebAssembly.

use forge::ts::{File, Fragment, Ident, Module, PREAMBLE, frag, p};
use forge::{Err, Forge, Group, Method};
use std::borrow::Cow;
use std::collections::HashSet;

use crate::ts::client::{Request, group_name, method_doc, method_name, request_name, response_name, skipped};
use crate::ts::path;
use crate::ts::types::{doc, identifier, key};

/// Generates a Cap'n Web server sequentially.
pub struct Generator;

impl Generator {
    /// Returns the shared `options.ts` helper imported by every server module.
    pub fn root_files(&self, _forge: &Forge) -> Result<Vec<PlaygroundFile>, Err> {
        let (_, source) = OPTIONS_SOURCE.split_once('\n').unwrap_or_default();
        Ok(vec![PlaygroundFile {
            path: OPTIONS.as_str().to_owned(),
            content: format!("{PREAMBLE}{source}"),
        }])
    }

    /// Returns `server.ts` and `index.ts` for `group`.
    pub fn group_files(&self, group: Group<'_>) -> Result<Vec<PlaygroundFile>, Err> {
        Ok(vec![
            PlaygroundFile::from_ts(server(group)?)?,
            PlaygroundFile::from_ts(index(group))?,
        ])
    }
}

/// Owned generated file with path and UTF-8 content.
pub struct PlaygroundFile {
    pub path: String,
    pub content: String,
}

impl PlaygroundFile {
    pub fn from_ts(file: File) -> Result<Self, Err> {
        use forge::File as _;
        let path = file.path().to_owned();
        let bytes = file.content()?;
        let content = String::from_utf8_lossy(&bytes).into_owned();
        Ok(Self { path, content })
    }
}

impl forge::File for PlaygroundFile {
    fn path(&self) -> &str {
        &self.path
    }

    fn content(&self) -> Result<Cow<'_, [u8]>, Err> {
        Ok(Cow::Borrowed(self.content.as_bytes()))
    }
}

/// The Cap'n Web package.
const CAPNWEB: Module = Module::new("capnweb");

/// The module of the root that every server imports its options from.
const OPTIONS: Module = Module::new("options.ts");

/// The source of `options.ts`, shared with `src/bin/forge/capnweb/options.ts`.
const OPTIONS_SOURCE: &str = include_str!("../../../src/bin/forge/capnweb/options.ts");

/// The module of the SDK that exports the root client.
const SDK: Module = Module::new("#sdk");

/// The name every server declares and exports its server under, as every
/// module of the SDK does its `Client`.
const API: &str = "Api";

/// Returns the class every server extends.
fn rpc_target() -> Ident {
    CAPNWEB.ident("RpcTarget")
}

/// Returns the options every method of a server takes.
fn options_type() -> Ident {
    OPTIONS.ident("Options").ty()
}

/// Returns the function that turns the options into those of the SDK.
fn request_options() -> Ident {
    OPTIONS.ident("requestOptions")
}

/// Returns the module of the SDK that exports the client of `group` and the
/// request and response types of its methods: `#sdk` for the root, and
/// `#sdk/` followed by the directory of the group otherwise.
fn sdk(group: Group<'_>) -> Module {
    if group.parent().is_none() {
        SDK
    } else {
        SDK.sub(Module::group(group).as_str())
    }
}

/// Returns the `Api` of `group`, imported under the name of the group.
fn api_ident(group: Group<'_>) -> Ident {
    let alias = format!("{}Api", identifier(group.name().pascal()));
    Module::group(group).sub("server.ts").ident(API).alias(alias)
}

/// Names reserved on `RpcTarget` subclasses.
const RESERVED: &[&str] = &[
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "then",
    "catch",
    "finally",
    "map",
    "dup",
    "onRpcBroken",
];

/// Returns the `server.ts` of `group`, which declares its `Api`: its methods
/// and its subgroups.
fn server(group: Group<'_>) -> Result<File, Err> {
    let methods: Vec<Method<'_>> = group.methods().filter(|&m| !skipped(m)).collect();
    let groups: Vec<Group<'_>> = group.children().collect();
    check(group, &methods, &groups)?;

    let mut f = File::new(Module::group(group).sub("server.ts"));
    let client = sdk(group).ident("Client").ty();
    let what = if group.parent().is_none() {
        "the API".to_owned()
    } else {
        format!("the {} group of the API", path(group))
    };
    f.doc(&format!(
        "Serves {what} over Cap'n Web with a Client of the SDK.\n\n\
         Each method takes the request of the SDK's method, and the headers and query parameters to send with it.\n\
         Each subgroup is served by the Api of the subgroup.",
    ));
    p!(f, "export class ", f.ident(API), " extends ", rpc_target(), " {");
    f.indent(|f| {
        p!(f, "readonly #client: ", client, ";");
        p!(f, "constructor(client: ", client, ") {");
        f.indent(|f| {
            p!(f, "super();");
            p!(f, "this.#client = client;");
        });
        p!(f, "}");
        for &m in &methods {
            method(f, group, m);
        }
        for &g in &groups {
            subgroup(f, g);
        }
    });
    p!(f, "}");
    Ok(f)
}
/// Reports the members of the server of `group` that it can't serve.
fn check(group: Group<'_>, methods: &[Method<'_>], groups: &[Group<'_>]) -> Result<(), Err> {
    let path = path(group);
    let prefix = if path.is_empty() {
        String::new()
    } else {
        format!("{path}.")
    };
    let reserved = |what: &str, name: &str| {
        RESERVED
            .contains(&name)
            .then(|| format!("{prefix}{what} {name:?} cannot be served over Cap'n Web, which reserves the name"))
    };
    let mut errs = Vec::new();
    let method_names: HashSet<String> = methods.iter().map(|&m| method_name(m)).collect();
    for &m in methods {
        errs.extend(reserved("method", &method_name(m)));
    }
    for &g in groups {
        let name = group_name(g);
        errs.extend(reserved("group", &name));
        if method_names.contains(&name) {
            errs.push(format!(
                "{prefix}a method and a group are both named {name:?}, which the Cap'n Web server cannot serve"
            ));
        }
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs.join("\n").into())
    }
}

/// Declares a method of a server that calls the method of the `Client`.
fn method(f: &mut File, group: Group<'_>, m: Method<'_>) {
    let name = method_name(m);
    f.doc(&doc(&method_doc(m), m.is_deprecated()));
    p!(
        f,
        key(&name),
        "(",
        params(group, m),
        "): Promise<",
        response_ident(group, m),
        "> {",
    );
    f.indent(|f| {
        p!(
            f,
            "return this.#client",
            access(&name),
            "(request, ",
            request_options(),
            "(options));",
        );
    });
    p!(f, "}");
}

/// Declares the getter of a server that returns the `Api` of a subgroup,
/// wrapping the SDK client of the subgroup.
fn subgroup(f: &mut File, sub: Group<'_>) {
    let name = group_name(sub);
    let api = api_ident(sub);
    p!(f, "get ", key(&name), "(): ", api, " {");
    f.indent(|f| {
        p!(f, "return new ", api, "(this.#client", access(&name), ");");
    });
    p!(f, "}");
}

/// Returns the parameters of a method of a server: the request of the SDK's
/// method, optional when it is optional there, and the options.
fn params(group: Group<'_>, m: Method<'_>) -> Fragment {
    frag!(
        "request",
        if Request::new(m).optional() { "?" } else { "" },
        ": ",
        sdk(group).ident(request_name(m)).ty(),
        ", options?: ",
        options_type(),
    )
}

/// Returns the imported response type of `m`.
fn response_ident(group: Group<'_>, m: Method<'_>) -> Ident {
    sdk(group).ident(response_name(m)).ty()
}

/// Returns the property access of `name`: `.name`, or `["name"]` when it is
/// not an identifier.
fn access(name: &str) -> String {
    let key = key(name);
    if key == name {
        format!(".{name}")
    } else {
        format!("[{key}]")
    }
}

/// Returns the `index.ts` of `group`, the module of its server, which exports
/// only its `Api`.
fn index(group: Group<'_>) -> File {
    let mut f = File::new(Module::group(group).sub("index.ts"));
    p!(f, "export { ", API, r#" } from "./server.js";"#);
    f
}
