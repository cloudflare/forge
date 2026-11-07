//! In-memory compatibility extension normalizer for the Forge Web Playground
//! WASM crate, reusing Forge's `normalize` adapters without filesystem I/O.

#![allow(dead_code)]

#[path = "../../../src/bin/forge/normalize/json.rs"]
mod json;
#[path = "../../../src/bin/forge/normalize/vendor/mod.rs"]
mod vendor;
#[path = "../../../src/bin/forge/normalize/walk.rs"]
mod walk;

use forge::{Err, Forge};

/// Parses an OpenAPI JSON string into a [`Forge`] model, normalizing legacy
/// compatibility extensions (`x-fern-*`, `x-stainless-*`, `x-sensitive`) into
/// native `x-forge-*` extensions first when present.
pub fn parse_forge_json(raw: &str) -> Result<Forge, Err> {
    if !raw.contains("\"x-fern-") && !raw.contains("\"x-stainless-") && !raw.contains("\"x-sensitive\"") {
        return serde_json::from_str::<Forge>(raw).map_err(Err::from);
    }

    let mut document: serde_json::Value = serde_json::from_str(raw).map_err(Err::from)?;
    let options = json::Options {
        leave_old_extensions: false,
        sources: vendor::ALL,
    };
    let _ = walk::walk(&mut document, &options);
    serde_json::from_value::<Forge>(document).map_err(Err::from)
}
