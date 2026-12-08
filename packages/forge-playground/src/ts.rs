//! Sequential TypeScript SDK generator for `wasm32-unknown-unknown`.
//!
//! Reuses `src/bin/forge/ts/{client,codec,index,models,operation,types}.rs`
//! directly without `rayon` thread spawning so it runs inside WebAssembly.

use std::borrow::Cow;

use forge::ts::{self, Ident, Module, PREAMBLE};
use forge::{Err, Forge, Group, Model};

#[path = "../../../src/bin/forge/ts/client.rs"]
pub(crate) mod client;
#[path = "../../../src/bin/forge/ts/codec.rs"]
mod codec;
#[path = "../../../src/bin/forge/ts/index.rs"]
mod index;
#[path = "../../../src/bin/forge/ts/models.rs"]
mod models;
#[path = "../../../src/bin/forge/ts/operation.rs"]
mod operation;
#[path = "../../../src/bin/forge/ts/types.rs"]
pub(crate) mod types;

/// Generates a TypeScript SDK sequentially.
pub struct Generator;

impl Generator {
    /// Returns the runtime library files under `_/`.
    pub fn root_files(&self, _forge: &Forge) -> Result<Vec<File>, Err> {
        Ok(RUNTIME
            .iter()
            .map(|(path, source)| File::Runtime {
                path: RUNTIME_DIR.sub(path).as_str().to_owned(),
                content: format!("{PREAMBLE}{source}"),
            })
            .collect())
    }

    /// Returns the `client.ts`, `models.ts`, and `index.ts` of `group`.
    pub fn group_files(&self, group: Group<'_>) -> Result<Vec<File>, Err> {
        let models = models::models(group).map_err(|errs| errs.join("\n"))?;
        Ok(vec![
            File::Ts(client::client(group)),
            File::Ts(models),
            File::Ts(index::index(group)),
        ])
    }
}

/// A file of the generated TypeScript SDK.
pub enum File {
    /// A generated TypeScript file.
    Ts(ts::File),
    /// A static runtime file with the generated preamble prepended.
    Runtime { path: String, content: String },
}

impl forge::File for File {
    fn path(&self) -> &str {
        match self {
            File::Ts(f) => forge::File::path(f),
            File::Runtime { path, .. } => path,
        }
    }

    fn content(&self) -> Result<Cow<'_, [u8]>, Err> {
        match self {
            File::Ts(f) => forge::File::content(f),
            File::Runtime { content, .. } => Ok(Cow::Borrowed(content.as_bytes())),
        }
    }
}

/// Returns the names of the groups down to `group`, in camelCase and separated
/// by dots, for errors; empty for the root.
pub(crate) fn path(group: Group<'_>) -> String {
    group.path().map(|name| name.camel()).collect::<Vec<_>>().join(".")
}

/// Returns the models placed directly in `group`, sorted by schema name.
fn sorted_models(group: Group<'_>) -> Vec<Model<'_>> {
    let mut models = group.models().collect::<Vec<_>>();
    models.sort_by_key(|m| m.schema_name());
    models
}

/// The directory of the runtime library.
const RUNTIME_DIR: Module = Module::new("_");

/// The module of the runtime library that exports it.
const RUNTIME_INDEX: Module = Module::new("_/index.ts");

/// Returns the identifier `name` that the runtime library exports.
fn runtime(name: &'static str) -> Ident {
    RUNTIME_INDEX.ident(name)
}

/// Returns the type of the options of a call.
pub(crate) fn request_options() -> Ident {
    runtime("RequestOptions")
}

/// The sources of the runtime library, by path in `lib/src`.
const RUNTIME: &[(&str, &str)] = &[
    ("codec.ts", include_str!("../../../src/bin/forge/ts/lib/src/codec.ts")),
    ("error.ts", include_str!("../../../src/bin/forge/ts/lib/src/error.ts")),
    (
        "hooks/envelope.ts",
        include_str!("../../../src/bin/forge/ts/lib/src/hooks/envelope.ts"),
    ),
    ("index.ts", include_str!("../../../src/bin/forge/ts/lib/src/index.ts")),
    (
        "transport.ts",
        include_str!("../../../src/bin/forge/ts/lib/src/transport.ts"),
    ),
];
