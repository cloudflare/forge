//! The adapter for Stainless's `x-stainless-*` extensions.

use super::{BoolOrTargets, Normalize, Source};

pub(super) struct Stainless;

impl Source for Stainless {
    fn name(&self) -> &'static str {
        "stainless"
    }

    fn owns(&self, key: &str) -> bool {
        key.starts_with("x-stainless-")
    }

    fn schema(&self, key: &str) -> Option<&dyn Normalize> {
        match key {
            "x-stainless-skip" => Some(&BoolOrTargets("x-forge-skip")),
            _ => None,
        }
    }
}
