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
use serde_json::{Map, Value};
use json::Options;

/// Fast substring check for legacy vendor extensions (`x-fern-*`, `x-stainless-*`, `x-sensitive`)
/// handled by `src/bin/forge/normalize`.
#[inline]
pub fn has_legacy_vendor_ext(raw: &str) -> bool {
    raw.contains("\"x-fern-") || raw.contains("\"x-stainless-") || raw.contains("\"x-sensitive\"")
}

#[inline]
fn run_walk_on_doc(document: &mut Value) {
    let options = Options {
        leave_old_extensions: false,
        sources: vendor::ALL,
    };
    let _ = walk::walk(document, &options);
}

/// Normalizes a single OpenAPI PathItem `Value` as if visited under `paths.<key>`.
pub fn normalize_path_item_value(val: Value) -> Value {
    let mut paths = Map::with_capacity(1);
    paths.insert("_".to_owned(), val);
    let mut wrapper = Value::Object({
        let mut root = Map::with_capacity(1);
        root.insert("paths".to_owned(), Value::Object(paths));
        root
    });
    run_walk_on_doc(&mut wrapper);
    if let Value::Object(mut root) = wrapper
        && let Some(Value::Object(mut p)) = root.remove("paths")
        && let Some(out) = p.remove("_")
    {
        return out;
    }
    Value::Null
}

/// Normalizes a single OpenAPI Schema `Value` as if visited under `components.schemas.<key>`.
pub fn normalize_schema_value(val: Value) -> Value {
    let mut schemas = Map::with_capacity(1);
    schemas.insert("_".to_owned(), val);
    let mut comp = Map::with_capacity(1);
    comp.insert("schemas".to_owned(), Value::Object(schemas));
    let mut wrapper = Value::Object({
        let mut root = Map::with_capacity(1);
        root.insert("components".to_owned(), Value::Object(comp));
        root
    });
    run_walk_on_doc(&mut wrapper);
    if let Value::Object(mut root) = wrapper
        && let Some(Value::Object(mut c)) = root.remove("components")
        && let Some(Value::Object(mut s)) = c.remove("schemas")
        && let Some(out) = s.remove("_")
    {
        return out;
    }
    Value::Null
}

/// Normalizes a raw JSON PathItem string only when legacy vendor extensions are present.
pub fn normalize_path_item_raw(raw: &str) -> Result<Option<String>, String> {
    if !has_legacy_vendor_ext(raw) {
        return Ok(None);
    }
    let val: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let out = normalize_path_item_value(val);
    serde_json::to_string(&out).map(Some).map_err(|e| e.to_string())
}

/// Normalizes a raw JSON Schema string only when legacy vendor extensions are present.
pub fn normalize_schema_raw(raw: &str) -> Result<Option<String>, String> {
    if !has_legacy_vendor_ext(raw) {
        return Ok(None);
    }
    let val: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let out = normalize_schema_value(val);
    serde_json::to_string(&out).map(Some).map_err(|e| e.to_string())
}

/// Normalizes a raw JSON map section under `webhooks` or `components.<subkey>` when legacy extensions exist.
pub fn normalize_section_raw(raw: &str, top_key: &str, comp_subkey: Option<&str>) -> Result<Option<String>, String> {
    if !has_legacy_vendor_ext(raw) {
        return Ok(None);
    }
    let val: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let mut root = Map::with_capacity(1);
    if let Some(sub) = comp_subkey {
        let mut comp = Map::with_capacity(1);
        comp.insert(sub.to_owned(), val);
        root.insert(top_key.to_owned(), Value::Object(comp));
    } else {
        root.insert(top_key.to_owned(), val);
    }
    let mut wrapper = Value::Object(root);
    run_walk_on_doc(&mut wrapper);
    if let Value::Object(mut r) = wrapper
        && let Some(top_val) = r.remove(top_key)
    {
        if let Some(sub) = comp_subkey {
            if let Value::Object(mut c) = top_val
                && let Some(out) = c.remove(sub)
            {
                return serde_json::to_string(&out).map(Some).map_err(|e| e.to_string());
            }
        } else {
            return serde_json::to_string(&top_val).map(Some).map_err(|e| e.to_string());
        }
    }
    Ok(None)
}

/// Streams a pre-normalized OpenAPI JSON string directly into [`Forge`] without building a `serde_json::Value` DOM.
#[inline]
pub fn parse_forge_json_pre_normalized(raw: &str) -> Result<Forge, Err> {
    serde_json::from_str::<Forge>(raw).map_err(Err::from)
}

/// Parses an OpenAPI JSON string into a [`Forge`] model, normalizing legacy
/// compatibility extensions (`x-fern-*`, `x-stainless-*`, `x-sensitive`) into
/// native `x-forge-*` extensions first when present.
pub fn parse_forge_json(raw: &str) -> Result<Forge, Err> {
    if !has_legacy_vendor_ext(raw) {
        return parse_forge_json_pre_normalized(raw);
    }

    let mut document: Value = serde_json::from_str(raw).map_err(Err::from)?;
    run_walk_on_doc(&mut document);
    serde_json::from_value::<Forge>(document).map_err(Err::from)
}
