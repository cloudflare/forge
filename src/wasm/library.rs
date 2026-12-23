//! Implements the WIT's `library` world, which parses documents in the
//! caller's own process.
//!
//! `packages/forge/library` builds this crate to WebAssembly, and
//! `@cloudflare/forge` turns the build into JavaScript. `parse` returns the
//! same `forge` record plugins receive, backed by [`ForgeWasm`].

use super::types::ForgeWasm;
use crate::{Forge, Syntax};

/// Private bindgen shim mapping WIT `forge` to [`ForgeWasm`].
mod wit_forge {
    pub use crate::wasm::types::{ForgeWasm as Forge, *};
}

/// Holds the bindings of the `library` world, which only this module uses.
#[expect(
    clippy::mem_forget,
    reason = "wit-bindgen's generated code hands lowered buffers over with mem::forget"
)]
#[expect(
    clippy::same_length_and_capacity,
    reason = "wit-bindgen's generated code rebuilds lifted buffers with Vec::from_raw_parts"
)]
mod bindings {
    wit_bindgen::generate!({
        path: "src/wasm/forge.wit",
        world: "library",
        with: { "forge:plugin/forge@0.6.0": super::wit_forge },
    });
}

use bindings::exports::forge::plugin::parser as exports;

// The crate built to WebAssembly links this crate, and so exports the world
// these functions implement. Only a WebAssembly build has anything to
// export them to.
#[cfg(target_arch = "wasm32")]
bindings::export!(Library with_types_in bindings);

/// Implements the `library` world.
struct Library;

impl exports::Guest for Library {
    fn parse(document: String) -> Result<ForgeWasm, String> {
        let document = document.as_bytes();
        let forge: Forge = Syntax::of(document).read(document).map_err(|err| err.to_string())?;
        Ok(ForgeWasm::from(&forge))
    }
}
