//! Output syntax and in-place safeguards for `forge normalize`.

use std::fs;

use forge::Syntax;
use serde_json::Value;

use super::normalize_cli::{dir, normalize};

const JSON: &str = r#"{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"x-fern-sdk-method-name":"get","responses":{"204":{"description":"ok"}}}}}}"#;
const YAML: &str = r#"openapi: "3.0.3"
info:
  title: t
  version: "1"
paths:
  /a:
    get:
      x-fern-sdk-method-name: get
      responses:
        "204":
          description: ok
"#;

fn native(input: &str) -> String {
    input.replace("x-fern-sdk-method-name", "x-forge-method-name")
}

#[test]
fn stdout_converts_clean_and_changed_documents_from_stdin_and_files() {
    let expected: Value = serde_json::from_str(&native(JSON)).unwrap();
    for (extension, source, changed) in [("json", Syntax::Json, JSON), ("yaml", Syntax::Yaml, YAML)] {
        let file = dir("conversion").join(format!("stdout.{extension}"));
        let clean = native(changed);
        for input in [changed, clean.as_str()] {
            fs::write(&file, input).unwrap();
            for (path, stdin) in [("-", input), (file.to_str().unwrap(), "")] {
                for (format, syntax) in [("preserve", source), ("json", Syntax::Json), ("yaml", Syntax::Yaml)] {
                    let out = normalize(&["--output-format", format, path], stdin);
                    assert!(out.status.success(), "{out:?}");
                    assert_eq!(Syntax::of(&out.stdout), syntax, "{path} -> {format}");
                    assert_eq!(syntax.read::<Value>(&out.stdout).unwrap(), expected);
                    if format == "preserve" {
                        let default = normalize(&[path], stdin);
                        assert!(default.status.success(), "{default:?}");
                        assert_eq!(default.stdout, out.stdout);
                        if input == clean {
                            assert_eq!(out.stdout, input.as_bytes());
                        }
                    }
                    assert_eq!(fs::read_to_string(&file).unwrap(), input);
                }
            }
        }
    }
}

#[test]
fn write_checks_every_file_before_rewriting_any() {
    let dir = dir("conversion-write");
    for (format, first, other, second) in [("json", JSON, "yaml", YAML), ("yaml", YAML, "json", JSON)] {
        let matching = dir.join(format!("first.{format}"));
        let incompatible = dir.join(format!("second.{other}"));
        fs::write(&matching, first).unwrap();
        fs::write(&incompatible, second).unwrap();
        let args = ["--write", "--output-format", format, matching.to_str().unwrap()];
        let mut mixed = args.to_vec();
        mixed.push(incompatible.to_str().unwrap());
        let out = normalize(&mixed, "");
        assert!(!out.status.success(), "{out:?}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains(&format!("second.{other}")), "{err}");
        assert!(out.stdout.is_empty());
        assert_eq!(fs::read_to_string(&matching).unwrap(), first);
        assert_eq!(fs::read_to_string(&incompatible).unwrap(), second);

        let out = normalize(&args, "");
        assert!(out.status.success(), "{out:?}");
        assert!(out.stdout.is_empty());
        assert_eq!(fs::read_to_string(&matching).unwrap(), native(first));
    }
}

#[test]
fn check_rejects_even_explicit_preserve() {
    for format in ["preserve", "json", "yaml"] {
        let out = normalize(&["--check", "--output-format", format, "-"], "");
        let err = String::from_utf8(out.stderr).unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(err.contains("--check") && err.contains("--output-format"), "{err}");
    }
}

#[test]
fn an_unknown_output_format_is_rejected() {
    let out = normalize(&["--output-format", "xml", "-"], "");
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(!out.status.success() && out.stdout.is_empty());
    assert!(err.contains("--output-format") && err.contains("xml"), "{err}");
}
