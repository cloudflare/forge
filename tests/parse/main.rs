//! Tests for reading a `Forge` from an OpenAPI document, one module per
//! area.

mod aliases;
mod bodies;
mod common;
mod document;
mod extensions;
mod groups;
mod headers;
mod methods;
mod models;
mod requests;
mod responses;
mod types;
#[cfg(feature = "yaml")]
mod yaml;
