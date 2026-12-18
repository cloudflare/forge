//! Convert native Forge values to JSON for CLI output.

use forge::Json;
use serde_json::{Value, json};

/// Returns `json` as a JSON value.
pub(super) fn value(json: &Json) -> Value {
    match json {
        Json::Null => Value::Null,
        Json::Bool(b) => json!(b),
        Json::Number(n) => number(*n),
        Json::String(s) => json!(s),
        Json::Array(values) => Value::Array(values.iter().map(value).collect()),
        Json::Object(entries) => Value::Object(entries.iter().map(|(k, v)| (k.clone(), value(v))).collect()),
    }
}

/// Returns `n` as a JSON number, without a fraction when it is an integer:
/// `1` rather than `1.0`.
pub(super) fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 2f64.powi(53) {
        #[expect(clippy::cast_possible_truncation, reason = "n is an integer below 2^53")]
        return json!(n as i64);
    }
    serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::number;

    #[test]
    fn numbers() {
        assert_eq!(number(1.0), json!(1));
        assert_eq!(number(-3.0), json!(-3));
        assert_eq!(number(1.5), json!(1.5));
    }
}
