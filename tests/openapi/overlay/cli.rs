//! Tests for the `forge openapi overlay` CLI surface:
//! Mode A (overlay drives the spec via `extends`), Mode B (spec given on the
//! CLI with one or more positional overlays), `--out`, multiple overlays
//! applied in order, `extends` resolution and HTTP rejection, output
//! byte-fidelity, and IO failure modes (missing files, malformed documents).

use std::fmt::Write as _;
use std::fs;

use crate::common::{
    SPEC, SPEC_MINIFIED, dir, encode_uri_path, failed, failed_with, files, files_ext, forge, overlay, succeeded, text,
};

// --- Mode A: overlay drives the spec via `extends` -----------------------

/// Mode A. `forge openapi overlay <overlay>` reads the overlay, resolves its
/// `extends` to a local file (relative to the overlay's own location), and
/// prints the overlaid spec to stdout.
#[test]
fn mode_a_extends_relative_path() {
    let dir = dir("mode-a-relative");
    fs::write(dir.join("spec.json"), SPEC).unwrap();
    fs::write(
        dir.join("overlay.json"),
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./spec.json",
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let out = overlay(&[dir.join("overlay.json").to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode A. `extends` with an absolute `file://` URI is honored.
#[test]
fn mode_a_extends_file_uri() {
    let dir = dir("mode-a-file-uri");
    let spec_path = dir.join("spec.json");
    fs::write(&spec_path, SPEC).unwrap();
    let file_uri = format!("file://{}", encode_uri_path(&spec_path));
    fs::write(
        dir.join("overlay.json"),
        format!(
            r#"{{
  "overlay": "1.0.0",
  "info": {{"title": "fix", "version": "1"}},
  "extends": "{file_uri}",
  "actions": [{{"target": "$.info", "update": {{"description": "d"}}}}]
}}"#
        ),
    )
    .unwrap();

    let out = overlay(&[dir.join("overlay.json").to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode A. `file://` URIs with percent-encoded path segments round-trip to
/// the same local file (RFC 3986 §2.1 — path characters may be
/// percent-encoded).
#[test]
fn mode_a_extends_file_uri_percent_encoded() {
    let dir = dir("mode-a-file-uri-encoded");
    // A real path with a space in it, written as `%20` in the URI.
    let subdir = dir.join("a b");
    fs::create_dir_all(&subdir).unwrap();
    let spec_path = subdir.join("spec.json");
    fs::write(&spec_path, SPEC).unwrap();
    let file_uri = format!("file://{}", encode_uri_path(&spec_path));
    fs::write(
        dir.join("overlay.json"),
        format!(
            r#"{{
  "overlay": "1.0.0",
  "info": {{"title": "fix", "version": "1"}},
  "extends": "{file_uri}",
  "actions": [{{"target": "$.info", "update": {{"description": "d"}}}}]
}}"#
        ),
    )
    .unwrap();

    let out = overlay(&[dir.join("overlay.json").to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode A. Mode A with no `extends` in the overlay is an error: there is no
/// spec to apply to.
#[test]
fn mode_a_without_extends_is_rejected() {
    let dir = dir("mode-a-no-extends");
    fs::write(
        dir.join("overlay.json"),
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    failed_with(
        overlay(&[dir.join("overlay.json").to_str().unwrap()], ""),
        &["extends", "spec"],
    );
}

/// Mode A. `extends` with an `http://` or `https://` URL is a hard error for
/// security: we never fetch over the network.
#[test]
fn mode_a_extends_http_is_rejected() {
    for scheme in ["http", "https"] {
        let dir = dir(&format!("mode-a-{scheme}"));
        fs::write(
            dir.join("overlay.json"),
            format!(
                r#"{{
  "overlay": "1.0.0",
  "info": {{"title": "fix", "version": "1"}},
  "extends": "{scheme}://example.com/openapi.json",
  "actions": [{{"target": "$.info", "update": {{"description": "d"}}}}]
}}"#
            ),
        )
        .unwrap();

        let err = failed_with(
            overlay(&[dir.join("overlay.json").to_str().unwrap()], ""),
            &["http", "extends", "network", "remote"],
        );
        assert!(err.to_lowercase().contains("http"), "{scheme}: names the scheme: {err}");
    }
}

/// Mode A. `extends` pointing to a path that does not exist is an error that
/// names the path.
#[test]
fn mode_a_extends_missing_file_names_the_path() {
    let dir = dir("mode-a-missing");
    fs::write(
        dir.join("overlay.json"),
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./does-not-exist.json",
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let err = failed(overlay(&[dir.join("overlay.json").to_str().unwrap()], ""));
    assert!(err.contains("does-not-exist.json"), "names the missing path: {err}");
}

/// Mode A. `extends` without a leading `./` — a bare filename — is also a
/// valid relative URI reference per RFC 3986 and is resolved against the
/// overlay file's directory. Matches the OAI `remove-server` fixture
/// convention.
#[test]
fn mode_a_extends_bare_filename() {
    let dir = dir("mode-a-bare-filename");
    fs::write(dir.join("spec.json"), SPEC).unwrap();
    fs::write(
        dir.join("overlay.json"),
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "spec.json",
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let out = overlay(&[dir.join("overlay.json").to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode A. `--out <path>` writes the applied result to that file, exactly as
/// it would have been printed to stdout. The `extends`-resolved spec on disk
/// is read-only: it is not the "spec file" for in-place purposes, because
/// Mode A has no spec file on the CLI to compare against.
#[test]
fn mode_a_out_writes_to_path() {
    let dir = dir("mode-a-out");
    fs::write(dir.join("spec.json"), SPEC).unwrap();
    fs::write(
        dir.join("overlay.json"),
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./spec.json",
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();
    let out_path = dir.join("applied.json");

    // Stdout baseline.
    let stdout_run = overlay(&[dir.join("overlay.json").to_str().unwrap()], "");
    succeeded(&stdout_run);

    let out = overlay(
        &[
            dir.join("overlay.json").to_str().unwrap(),
            "--out",
            out_path.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    assert!(out.stdout.is_empty(), "nothing is printed when --out is given");
    assert_eq!(
        fs::read(&out_path).unwrap(),
        stdout_run.stdout,
        "--out file matches what stdout would have produced"
    );
    let doc: serde_json::Value = serde_json::from_slice(&fs::read(&out_path).unwrap()).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

// --- Mode B: spec on the CLI, one or more positional overlay files -------

/// Mode B. `forge openapi overlay <spec> <overlay>` applies the overlay
/// and prints the result to stdout. The spec file is left untouched.
#[test]
fn mode_b_applies_and_prints() {
    let (spec, ov) = files(
        "mode-b-stdout",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );
    let before = fs::read_to_string(&spec).unwrap();

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);

    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
    assert_eq!(
        fs::read_to_string(&spec).unwrap(),
        before,
        "the spec file was not touched"
    );
}

/// Mode B. The spec may be `-` to read from standard input.
#[test]
fn mode_b_spec_from_stdin() {
    let dir = dir("mode-b-stdin");
    let ov = dir.join("overlay.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let out = overlay(&["-", ov.to_str().unwrap()], SPEC);
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Relative `$ref`s inserted while the spec comes from stdin are expressed
/// from CWD, not from CWD's parent.
#[test]
fn mode_b_stdin_rebases_inserted_refs_from_cwd() {
    let dir = dir("mode-b-stdin-ref-base");
    fs::create_dir_all(dir.join("overlays")).unwrap();
    fs::write(
        dir.join("overlays/overlay.json"),
        r#"{
  "overlay": "1.1.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{
    "target": "$.paths[\"/a\"].get",
    "update": {"requestBody": {"$ref": "./schema.json#/X"}}
  }]
}"#,
    )
    .unwrap();

    let out = crate::common::overlay_in(&dir, &["-", "overlays/overlay.json"], SPEC);
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        doc["paths"]["/a"]["get"]["requestBody"]["$ref"], "overlays/schema.json#/X",
        "stdin references are relative to the process CWD"
    );
}

/// Mode B. A missing spec file is an error that names the missing path.
#[test]
fn mode_b_missing_spec_file_names_the_path() {
    let dir = dir("mode-b-missing-spec");
    let ov = dir.join("overlay.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let missing = dir.join("absent-spec.json");
    let err = failed(overlay(&[missing.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("absent-spec.json"), "names the missing path: {err}");
}

/// Mode B. A missing overlay file is an error that names the missing path.
#[test]
fn mode_b_missing_overlay_file_names_the_path() {
    let (spec, _ov) = files(
        "mode-b-missing-overlay",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );
    let missing_overlay = spec.with_file_name("absent-overlay.json");

    let err = failed(overlay(
        &[spec.to_str().unwrap(), missing_overlay.to_str().unwrap()],
        "",
    ));
    assert!(err.contains("absent-overlay.json"), "names the missing path: {err}");
}

/// Mode B. A malformed JSON spec is a parse error that names the file and
/// something about JSON.
#[test]
fn mode_b_malformed_json_spec_is_rejected() {
    let dir = dir("mode-b-bad-json-spec");
    let spec = dir.join("spec.json");
    fs::write(&spec, "{this is not json").unwrap();
    let ov = dir.join("overlay.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let err = failed(overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("spec.json"), "names the file: {err}");
    assert!(
        err.to_lowercase().contains("json") || err.to_lowercase().contains("parse"),
        "names the problem: {err}"
    );
}

/// Mode B. A malformed YAML spec is a parse error that names the file and
/// something about YAML.
#[test]
fn mode_b_malformed_yaml_spec_is_rejected() {
    let (spec, ov) = files_ext(
        "mode-b-bad-yaml-spec",
        ("key: [unclosed\n  - broken: : :\n", "yaml"),
        (
            "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let err = failed(overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("spec.yaml"), "names the file: {err}");
    assert!(
        err.to_lowercase().contains("yaml") || err.to_lowercase().contains("parse"),
        "names the problem: {err}"
    );
}

/// Mode B. A YAML spec is read as YAML 1.2, where `off` and `yes` are
/// strings, and written back so that they still are, indented as it was.
#[test]
fn mode_b_yaml_spec_keeps_its_strings_and_its_indentation() {
    let (spec, ov) = files_ext(
        "mode-b-yaml-strings",
        (
            "openapi: 3.1.0\ninfo:\n    title: t\n    version: '1'\ncomponents:\n    schemas:\n        Mode:\n            enum: [off, on, yes]\n",
            "yaml",
        ),
        (
            "overlay: 1.0.0\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let yaml = text(&out.stdout);
    assert!(
        yaml.contains("\n    description: d\n"),
        "indented by four spaces: {yaml}"
    );
    let doc: serde_json::Value = forge::Syntax::Yaml.read(&out.stdout).unwrap();
    assert_eq!(
        doc["components"]["schemas"]["Mode"]["enum"],
        serde_json::json!(["off", "on", "yes"])
    );
}

/// Mode B. A YAML spec larger than serde-saphyr's default limits is read.
#[test]
fn mode_b_large_yaml_spec_is_read() {
    let mut document = String::from("openapi: 3.1.0\ninfo:\n  title: t\n  version: '1'\ncomponents:\n  schemas:\n");
    for n in 0..100_000 {
        let _ = writeln!(document, "    S{n}: {{type: string}}");
    }
    let (spec, ov) = files_ext(
        "mode-b-large-yaml",
        (&document, "yaml"),
        (
            "overlay: 1.0.0\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = forge::Syntax::Yaml.read(&out.stdout).unwrap();
    assert_eq!(doc["components"]["schemas"].as_object().unwrap().len(), 100_000);
}

/// Mode B. A malformed JSON overlay is a parse error.
#[test]
fn mode_b_malformed_json_overlay_is_rejected() {
    let dir = dir("mode-b-bad-json-overlay");
    let spec = dir.join("spec.json");
    fs::write(&spec, SPEC).unwrap();
    let ov = dir.join("overlay.json");
    fs::write(&ov, "{not valid").unwrap();

    let err = failed(overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("overlay.json"), "names the overlay file: {err}");
    assert!(
        err.to_lowercase().contains("json") || err.to_lowercase().contains("parse"),
        "names the problem: {err}"
    );
}

/// Mode B. A malformed YAML overlay is a parse error.
#[test]
fn mode_b_malformed_yaml_overlay_is_rejected() {
    let (spec, ov) = files_ext(
        "mode-b-bad-yaml-overlay",
        (SPEC, "json"),
        ("overlay: [\n  bad: :\n", "yaml"),
    );

    let err = failed(overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("overlay.yaml"), "names the overlay file: {err}");
    assert!(
        err.to_lowercase().contains("yaml") || err.to_lowercase().contains("parse"),
        "names the problem: {err}"
    );
}

/// Mode B. A file with no extension is read by content sniffing: if the
/// first non-whitespace byte is `{` or `[` it is JSON, otherwise YAML. This
/// test locks down content-based detection over extension-based.
#[test]
fn mode_b_extensionless_file_uses_content_detection() {
    let dir = dir("mode-b-no-extension");
    let spec = dir.join("openapi");
    fs::write(&spec, SPEC).unwrap();
    let ov = dir.join("fix");
    fs::write(
        &ov,
        "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
    )
    .unwrap();

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    // Spec started with `{`, so output is JSON regardless of the file name.
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode B. `--out <spec>` — the out path canonically equals the spec file —
/// rewrites the spec in place.
#[test]
fn mode_b_out_matching_spec_rewrites_in_place() {
    let (spec, ov) = files(
        "mode-b-out-in-place",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);

    let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(&spec).unwrap()).unwrap();
    assert_eq!(doc["info"]["description"], "d");
    assert!(out.stdout.is_empty(), "nothing is printed when --out is given");
}

/// Mode B. `--out <spec>` on a YAML spec keeps the spec in YAML.
#[test]
fn mode_b_out_matching_spec_preserves_yaml_format() {
    let (spec, ov) = files_ext(
        "mode-b-out-yaml",
        ("openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\n", "yaml"),
        (
            "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);

    let rewritten = fs::read_to_string(&spec).unwrap();
    assert!(
        !rewritten.trim_start().starts_with('{'),
        "spec stayed YAML: {rewritten}"
    );
    assert!(rewritten.contains("description: d"), "overlay was applied: {rewritten}");
}

/// Mode B. `--out <other-path>` writes the applied result to a new file and
/// leaves the original spec byte-identical (and with its mtime unchanged).
#[test]
fn mode_b_out_to_different_path() {
    let (spec, ov) = files(
        "mode-b-out-other",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );
    let before_bytes = fs::read(&spec).unwrap();
    let before_mtime = fs::metadata(&spec).unwrap().modified().unwrap();
    let out_path = spec.with_file_name("applied.json");

    // Stdout baseline for byte-equality.
    let stdout_run = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&stdout_run);

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            out_path.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    assert!(out.stdout.is_empty(), "nothing is printed when --out is given");
    assert_eq!(
        fs::read(&out_path).unwrap(),
        stdout_run.stdout,
        "--out file matches stdout output"
    );
    assert_eq!(fs::read(&spec).unwrap(), before_bytes, "original spec bytes preserved");
    assert_eq!(
        fs::metadata(&spec).unwrap().modified().unwrap(),
        before_mtime,
        "original spec mtime preserved"
    );
}

/// Mode B. `--out ./no/such/dir/out.yaml` fails cleanly without creating
/// anything.
#[test]
fn mode_b_out_to_nonexistent_parent_is_an_error() {
    let (spec, ov) = files(
        "mode-b-out-bad-parent",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );
    let bogus = spec.with_file_name("no").join("such").join("dir").join("out.yaml");

    let err = failed(overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            bogus.to_str().unwrap(),
        ],
        "",
    ));
    assert!(err.contains("out.yaml") || err.contains("no"), "names the path: {err}");
    assert!(!bogus.exists(), "out file was not created");
}

/// Mode B. `--out <spec>` is transactional: if any overlay fails to apply,
/// the spec file is left byte-identical and nothing is written to stdout. The
/// first overlay is valid and _would_ change the spec on its own; the
/// second has an invalid `target` that is rejected at apply time.
#[test]
fn mode_b_out_matching_spec_atomic_on_failure() {
    let dir = dir("mode-b-out-transactional");
    let spec = dir.join("spec.json");
    fs::write(&spec, SPEC).unwrap();
    let before = fs::read(&spec).unwrap();

    let good = dir.join("1.json");
    fs::write(
        &good,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "a", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "would-be-applied"}}]
}"#,
    )
    .unwrap();
    let bad = dir.join("2.json");
    fs::write(
        &bad,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "b", "version": "1"},
  "actions": [{"target": "$.info.title", "update": {"nope": "primitive-target"}}]
}"#,
    )
    .unwrap();

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            good.to_str().unwrap(),
            bad.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    let _ = failed(out.clone());
    assert_eq!(
        fs::read(&spec).unwrap(),
        before,
        "spec file is byte-identical on failure"
    );
    assert!(
        out.stdout.is_empty(),
        "no partial result on stdout: {}",
        text(&out.stdout)
    );
}

/// Mode B. `--out <spec>` with a no-op overlay (nothing mutated) skips the
/// write entirely, leaving the spec file byte-identical AND mtime-identical.
#[test]
fn mode_b_out_matching_spec_skips_write_on_noop() {
    let dir = dir("mode-b-out-noop");
    let spec = dir.join("spec.json");
    fs::write(&spec, SPEC_MINIFIED).unwrap();
    let before = fs::read(&spec).unwrap();
    let before_mtime = fs::metadata(&spec).unwrap().modified().unwrap();

    let ov = dir.join("overlay.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.paths[\"/missing\"].get", "update": {"summary": "s"}}]
}"#,
    )
    .unwrap();

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    assert_eq!(fs::read(&spec).unwrap(), before, "bytes preserved on no-op");
    assert_eq!(
        fs::metadata(&spec).unwrap().modified().unwrap(),
        before_mtime,
        "mtime preserved on no-op (the write was skipped entirely)"
    );
}

/// Mode B. `-` for the spec + `--out <path>` writes the overlaid stdin spec
/// to the given path. There is no "spec file" to compare against, so the
/// path is simply written.
#[test]
fn stdin_spec_with_out_writes_to_path() {
    let dir = dir("stdin-out");
    let ov = dir.join("overlay.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();
    let out_path = dir.join("applied.json");

    let out = overlay(&["-", ov.to_str().unwrap(), "--out", out_path.to_str().unwrap()], SPEC);
    succeeded(&out);
    assert!(out.stdout.is_empty(), "nothing is printed when --out is given");
    let doc: serde_json::Value = serde_json::from_slice(&fs::read(&out_path).unwrap()).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Mode B. `extends` in the overlay is ignored when a spec is on the CLI,
/// and the referenced file is NOT read — not even for validation. We prove
/// it by pointing `extends` at a path that does not exist and seeing the
/// command still succeed. Whether forge logs an info line about the
/// ignored extends is a style choice we deliberately don't pin.
#[test]
fn mode_b_extends_is_ignored_without_resolving() {
    let (spec, ov) = files(
        "mode-b-extends-ignored",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./does-not-exist-anywhere.json",
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

// --- J1. Multiple positional overlay files applied in order --------------

#[test]
fn j1_multiple_overlays_apply_in_order() {
    let dir = dir("j1-two-overlays");
    let spec = dir.join("spec.json");
    fs::write(&spec, SPEC).unwrap();
    let first = dir.join("1.json");
    let second = dir.join("2.json");
    fs::write(
        &first,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "a", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "from-first"}}]
}"#,
    )
    .unwrap();
    fs::write(
        &second,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "b", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "from-second"}}]
}"#,
    )
    .unwrap();

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            first.to_str().unwrap(),
            second.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "from-second");
}

/// J1 (continued). The second overlay observes the mutations from the
/// first — including a prior removal followed by recreation. This rules
/// out any "apply each overlay independently and merge" strategy.
#[test]
fn j1_second_overlay_observes_first_removal_and_recreation() {
    let dir = dir("j1-remove-recreate-across-overlays");
    let spec = dir.join("spec.json");
    fs::write(&spec, SPEC).unwrap();

    let first = dir.join("1.json");
    fs::write(
        &first,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "a", "version": "1"},
  "actions": [{"target": "$.paths[\"/a\"].get", "remove": true}]
}"#,
    )
    .unwrap();
    let second = dir.join("2.json");
    // This overlay would be a no-op by itself (nothing to update). It only
    // matches because the first overlay removed `get`, so updating `/a`
    // adds a fresh `get`.
    fs::write(
        &second,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "b", "version": "1"},
  "actions": [{"target": "$.paths[\"/a\"]", "update": {"get": {"operationId": "reborn", "responses": {"200": {"description": "ok"}}}}}]
}"#,
    )
    .unwrap();

    let out = overlay(
        &[
            spec.to_str().unwrap(),
            first.to_str().unwrap(),
            second.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["paths"]["/a"]["get"]["operationId"], "reborn");
}

// --- K. Output fidelity -------------------------------------------------

/// K1. A no-op overlay leaves the document byte-identical.
#[test]
fn k1_no_op_overlay_preserves_bytes() {
    let (spec, ov) = files(
        "k1-noop",
        SPEC_MINIFIED,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.paths[\"/missing\"].get", "update": {"summary": "s"}}]
}"#,
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    assert_eq!(text(&out.stdout), SPEC_MINIFIED, "bytes preserved on no-op");
}

/// K2. Keys that were there stay in order; keys added by `update` appear
/// after the existing ones in their object.
#[test]
fn k2_key_order_is_preserved_and_additions_append() {
    let doc_bytes = {
        let (spec, ov) = files(
            "k2-key-order",
            SPEC,
            r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
        );
        let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
        succeeded(&out);
        out.stdout
    };

    let text_out = std::str::from_utf8(&doc_bytes).unwrap();
    let title_pos = text_out.find("\"title\"").unwrap();
    let version_pos = text_out.find("\"version\"").unwrap();
    let description_pos = text_out.find("\"description\"").unwrap();
    assert!(title_pos < version_pos, "title stayed before version");
    assert!(version_pos < description_pos, "added key appended after existing ones");
}

// --- CLI argument parsing ------------------------------------------------

/// `forge openapi overlay` is a recognized subcommand.
#[test]
fn subcommand_is_recognized() {
    let out = forge(&["openapi", "overlay", "--help"], "");
    assert!(out.status.success(), "help failed: {}", text(&out.stderr));
    assert!(
        text(&out.stdout).to_lowercase().contains("overlay"),
        "{}",
        text(&out.stdout)
    );
}

/// At least one input must be given.
#[test]
fn no_input_is_rejected() {
    let err = failed(overlay(&[], ""));
    assert!(
        err.to_lowercase().contains("required") || err.to_lowercase().contains("usage: forge openapi overlay"),
        "names the missing argument: {err}"
    );
}

/// `forge openapi overlay <file>` (single positional) treats the positional as
/// an overlay document. A positional that is not an overlay (e.g. an OpenAPI
/// spec) is rejected with a message pointing authors at `<spec> <overlay>` or
/// at adding an `overlay` version key to their file.
#[test]
fn positional_that_is_not_an_overlay_is_rejected() {
    let dir = dir("positional-is-spec");
    let spec_file = dir.join("spec.json");
    fs::write(&spec_file, SPEC).unwrap();

    failed_with(
        overlay(&[spec_file.to_str().unwrap()], ""),
        &[
            "not an overlay",
            "<spec> <overlay>",
            "overlay version",
            "overlay: ",
            "missing",
        ],
    );
}

/// A positional that is neither an OpenAPI spec nor an Overlay document
/// (e.g. unrelated JSON) is rejected with a message that names both
/// possibilities, so authors know what the subcommand expected.
#[test]
fn positional_that_is_neither_spec_nor_overlay_is_rejected() {
    let dir = dir("positional-neither");
    let other = dir.join("other.json");
    fs::write(&other, r#"{"some": "unrelated", "document": true}"#).unwrap();

    let err = failed_with(overlay(&[other.to_str().unwrap()], ""), &["overlay", "openapi"]);
    assert!(
        err.to_lowercase().contains("overlay") && err.to_lowercase().contains("openapi"),
        "message names both possibilities: {err}"
    );
}

// --- YAML input/output -------------------------------------------------

/// A YAML spec + YAML overlay produce a YAML result on stdout. The format
/// of the output matches the format of the spec, so an overlay that fixes
/// a YAML OpenAPI document stays in YAML.
#[test]
fn yaml_spec_with_yaml_overlay_prints_yaml() {
    let (spec, ov) = files_ext(
        "yaml-yaml",
        ("openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\n", "yaml"),
        (
            "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let body = text(&out.stdout);
    assert!(
        body.contains("description: d"),
        "YAML output includes the added key: {body}"
    );
    assert!(!body.trim_start().starts_with('{'), "output is not JSON: {body}");
}

/// A JSON spec + YAML overlay produce JSON on stdout. The spec's format
/// wins; the overlay is parsed as YAML.
#[test]
fn json_spec_with_yaml_overlay_prints_json() {
    let (spec, ov) = files_ext(
        "json-yaml",
        (SPEC, "json"),
        (
            "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nactions:\n  - target: $.info\n    update:\n      description: d\n",
            "yaml",
        ),
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// A YAML spec + JSON overlay produce YAML on stdout. The spec's format
/// wins.
#[test]
fn yaml_spec_with_json_overlay_prints_yaml() {
    let (spec, ov) = files_ext(
        "yaml-json",
        ("openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\n", "yaml"),
        (
            r#"{"overlay": "1.0.0", "info": {"title": "fix", "version": "1"}, "actions": [{"target": "$.info", "update": {"description": "d"}}]}"#,
            "json",
        ),
    );

    let out = overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], "");
    succeeded(&out);
    let body = text(&out.stdout);
    assert!(body.contains("description: d"), "YAML output: {body}");
}

/// Mode A on a YAML overlay file: `extends` is resolved relative to the
/// overlay path, and the resulting spec is printed in the spec's own
/// format.
#[test]
fn mode_a_with_yaml_overlay_and_yaml_extends() {
    let dir = dir("mode-a-yaml");
    fs::write(
        dir.join("spec.yaml"),
        "openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\n",
    )
    .unwrap();
    fs::write(
        dir.join("overlay.yaml"),
        "overlay: '1.0.0'\ninfo:\n  title: fix\n  version: '1'\nextends: ./spec.yaml\nactions:\n  - target: $.info\n    update:\n      description: d\n",
    )
    .unwrap();

    let out = overlay(&[dir.join("overlay.yaml").to_str().unwrap()], "");
    succeeded(&out);
    let body = text(&out.stdout);
    assert!(body.contains("description: d"), "{body}");
}

/// Mode A with `--out` pointing at the same file named by `extends` gets the
/// same in-place guarantees as Mode B: no-op preserves bytes verbatim, and
/// mutations rewrite atomically in place.
#[test]
fn mode_a_out_same_as_extends_spec_preserves_noop_and_rewrites_in_place() {
    let dir = dir("mode-a-out-in-place");
    let spec_path = dir.join("spec.json");
    let raw_spec =
        "{\n  \"openapi\":   \"3.0.3\",\n  \"info\": {\"title\": \"t\", \"version\": \"1\"},\n  \"paths\": {}\n}\n";
    fs::write(&spec_path, raw_spec).unwrap();

    // No-op overlay: target matches nothing -> file bytes remain untouched.
    let noop_ov = dir.join("noop.json");
    fs::write(
        &noop_ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "noop", "version": "1"},
  "extends": "./spec.json",
  "actions": [{"target": "$.nonexistent", "update": {"x": 1}}]
}"#,
    )
    .unwrap();
    let out = overlay(&[noop_ov.to_str().unwrap(), "--out", spec_path.to_str().unwrap()], "");
    succeeded(&out);
    assert_eq!(
        fs::read_to_string(&spec_path).unwrap(),
        raw_spec,
        "Mode A no-op --out on extends spec must preserve bytes identically"
    );

    // Mutating overlay: rewrites the spec in place.
    let mut_ov = dir.join("mut.json");
    fs::write(
        &mut_ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "mut", "version": "1"},
  "extends": "./spec.json",
  "actions": [{"target": "$.info", "update": {"description": "added"}}]
}"#,
    )
    .unwrap();
    let out = overlay(&[mut_ov.to_str().unwrap(), "--out", spec_path.to_str().unwrap()], "");
    succeeded(&out);
    let after: serde_json::Value = serde_json::from_str(&fs::read_to_string(&spec_path).unwrap()).unwrap();
    assert_eq!(after["info"]["description"], "added");
}

/// Flow-style YAML (`{openapi: 3.0.3, ...}`) and UTF-8 BOM-prefixed JSON
/// both parse cleanly, and UTF-8 BOM JSON stays JSON when re-serialized.
#[test]
fn flow_style_yaml_and_utf8_bom_json_parse_correctly() {
    let dir = dir("flow-yaml-and-bom-json");

    // Flow-style YAML spec + flow-style YAML overlay (start with `{` but are not valid JSON).
    let yaml_spec = dir.join("spec.yaml");
    fs::write(
        &yaml_spec,
        "{openapi: 3.0.3, info: {title: t, version: '1'}, paths: {}}\n",
    )
    .unwrap();
    let yaml_ov = dir.join("ov.yaml");
    fs::write(
        &yaml_ov,
        "{overlay: '1.0.0', info: {title: fix, version: '1'}, actions: [{target: $.info, update: {description: flow}}]}\n",
    )
    .unwrap();
    let out = overlay(&[yaml_spec.to_str().unwrap(), yaml_ov.to_str().unwrap()], "");
    succeeded(&out);
    let body = text(&out.stdout);
    assert!(body.contains("description: flow"), "flow YAML applied: {body}");

    // UTF-8 BOM-prefixed JSON spec + overlay -> output must remain valid JSON.
    let bom_spec = dir.join("bom-spec.json");
    let mut spec_bytes = b"\xEF\xBB\xBF".to_vec();
    spec_bytes.extend_from_slice(SPEC.as_bytes());
    fs::write(&bom_spec, spec_bytes).unwrap();
    let bom_ov = dir.join("bom-ov.json");
    let mut ov_bytes = b"\xEF\xBB\xBF".to_vec();
    ov_bytes.extend_from_slice(
        br#"{"overlay": "1.0.0", "info": {"title": "fix", "version": "1"}, "actions": [{"target": "$.info", "update": {"description": "bom"}}]}"#,
    );
    fs::write(&bom_ov, ov_bytes).unwrap();
    let out = overlay(&[bom_spec.to_str().unwrap(), bom_ov.to_str().unwrap()], "");
    succeeded(&out);
    let doc: serde_json::Value =
        serde_json::from_slice(&out.stdout).expect("BOM-prefixed JSON spec should stay JSON after mutation");
    assert_eq!(doc["info"]["description"], "bom");
}

/// Regression: when reading the spec from stdin (`-`) while the process CWD is
/// reached through a symlink (such as `/tmp` or `/var` on macOS), relative
/// `$ref`s inserted by an overlay still rebase to a portable relative path
/// instead of falling back to an absolute `file:` URI.
#[cfg(unix)]
#[test]
fn stdin_spec_from_symlinked_cwd_relativizes_refs() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let root = dir("stdin-symlinked-cwd");
    let real = root.join("real");
    let overlays_dir = real.join("overlays");
    fs::create_dir_all(&overlays_dir).unwrap();
    let link = root.join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();

    let ov = overlays_dir.join("fix.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{
    "target": "$.paths[\"/a\"].get",
    "update": {"requestBody": {"$ref": "./schemas/Foo.yaml#/X"}}
  }]
}"#,
    )
    .unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_forge"))
        .current_dir(&link)
        .args(["openapi", "overlay", "-", "overlays/fix.json"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(SPEC.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        doc["paths"]["/a"]["get"]["requestBody"]["$ref"], "overlays/schemas/Foo.yaml#/X",
        "rebased $ref must stay relative rather than leaking a file:// URI"
    );
}

/// In-place `--out` through a symlink keeps the symlink intact and rewrites
/// its target atomically (matching `forge normalize`).
#[cfg(unix)]
#[test]
fn mode_b_out_through_symlink_keeps_symlink_intact() {
    let dir = dir("mode-b-out-symlink");
    let real_spec = dir.join("real-spec.json");
    fs::write(&real_spec, SPEC).unwrap();
    let link_spec = dir.join("link-spec.json");
    std::os::unix::fs::symlink(&real_spec, &link_spec).unwrap();
    let ov = dir.join("ov.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "via-link"}}]
}"#,
    )
    .unwrap();

    let out = overlay(
        &[
            link_spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            link_spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    assert!(
        fs::symlink_metadata(&link_spec).unwrap().file_type().is_symlink(),
        "symlink must remain a symlink after in-place rewrite"
    );
    let after: serde_json::Value = serde_json::from_str(&fs::read_to_string(&real_spec).unwrap()).unwrap();
    assert_eq!(after["info"]["description"], "via-link");
}

/// When a `{`-prefixed file fails both JSON and YAML parsing (e.g. truncated
/// flow-style YAML), the error surfaces both the JSON and YAML diagnostics.
#[test]
fn malformed_flow_style_yaml_reports_both_json_and_yaml_errors() {
    let dir = dir("malformed-flow-yaml");
    let spec = dir.join("spec.yaml");
    fs::write(&spec, "{openapi: 3.0.3, paths: [1, 2,").unwrap();
    let ov = dir.join("ov.json");
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "d"}}]
}"#,
    )
    .unwrap();

    let err = failed(overlay(&[spec.to_str().unwrap(), ov.to_str().unwrap()], ""));
    assert!(err.contains("JSON"), "mentions JSON error: {err}");
    assert!(err.contains("YAML"), "mentions YAML error: {err}");
}

/// In-place `--out` preserves the spec file's Unix permissions (e.g. `0600`)
/// instead of resetting them to the process umask.
#[cfg(unix)]
#[test]
fn mode_b_out_in_place_preserves_permissions_and_hard_links() {
    use std::os::unix::fs::PermissionsExt;

    let dir = dir("mode-b-out-perms-hardlink");
    let spec = dir.join("spec.json");
    let link = dir.join("spec-hardlink.json");
    let ov = dir.join("ov.json");
    fs::write(&spec, SPEC).unwrap();
    fs::set_permissions(&spec, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "kept-mode"}}]
}"#,
    )
    .unwrap();

    // First verify atomic rewrite preserves 0600 mode on an unlinked file.
    let out = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out);
    let mode = fs::metadata(&spec).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "in-place rewrite must preserve file mode");

    // Next create a hard link and rewrite again: both names must still share
    // the updated content.
    fs::hard_link(&spec, &link).unwrap();
    fs::write(
        &ov,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [{"target": "$.info", "update": {"description": "via-hardlink"}}]
}"#,
    )
    .unwrap();
    let out2 = overlay(
        &[
            spec.to_str().unwrap(),
            ov.to_str().unwrap(),
            "--out",
            spec.to_str().unwrap(),
        ],
        "",
    );
    succeeded(&out2);
    let linked_doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(&link).unwrap()).unwrap();
    assert_eq!(
        linked_doc["info"]["description"], "via-hardlink",
        "hard link must stay linked to the rewritten file"
    );
}

/// Default is spec behavior: a zero-match action succeeds silently and the
/// output is byte-identical to the input (confirming the no-op semantics are
/// still the default when neither flag is set).
#[test]
fn match_checks_default_is_off() {
    let (spec_path, overlay_path) = files(
        "match-checks-default-off",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.nope", "remove": true}
  ]
}"#,
    );
    let out = overlay(&[spec_path.to_str().unwrap(), overlay_path.to_str().unwrap()], "");
    succeeded(&out);
    let input: serde_json::Value = serde_json::from_str(SPEC).unwrap();
    let output: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(output, input, "zero-match no-op must leave the document unchanged");
}

/// `--fail-on-unmatched-action`: a single zero-match action fails the command. The error
/// names the overlay, the action index, and the target path so the caller
/// can locate the broken selector without scraping logs.
#[test]
fn fail_on_unmatched_action_errors_on_single_dead_action() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-action-single",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.nope", "remove": true}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-action",
        ],
        "",
    );
    let err = failed_with(
        out,
        &[
            "$.components.schemas.nope",
            "--fail-on-unmatched-action",
            "matched no nodes",
        ],
    );
    assert!(
        err.contains(":0 "),
        "error must name the action index (expected \":0 \" in {err:?})"
    );
    assert!(
        err.contains(overlay_path.file_name().unwrap().to_str().unwrap()),
        "error must name the overlay file (expected {:?} in {err:?})",
        overlay_path.file_name().unwrap()
    );
    assert!(
        !err.contains("silent per spec"),
        "error message must not contradict itself by saying the action was silent: {err:?}"
    );
}

/// `--fail-on-unmatched-action`: one dead action mixed with matching actions still fails.
/// This is the scenario that `cmp input output` cannot detect — some actions
/// land, so the output differs from the input, but one selector is quietly
/// dead.
#[test]
fn fail_on_unmatched_action_errors_on_one_dead_action_among_many() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-action-mixed",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.info", "update": {"description": "d"}},
    {"target": "$.components.schemas.nope", "remove": true}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-action",
        ],
        "",
    );
    let err = failed_with(out, &["$.components.schemas.nope", "--fail-on-unmatched-action"]);
    assert!(
        err.contains(":1 "),
        "error must name the dead action's index (expected \":1 \" in {err:?})"
    );
    assert!(
        !err.contains("$.info"),
        "error must only mention the dead action, not the matching one: {err:?}"
    );
    failed_with(
        overlay(
            &[
                spec_path.to_str().unwrap(),
                overlay_path.to_str().unwrap(),
                "--fail-on-unmatched-action",
                "--fail-on-unmatched-overlay",
            ],
            "",
        ),
        &["$.components.schemas.nope", "--fail-on-unmatched-action"],
    );
}

/// `--fail-on-unmatched-action`: an overlay whose actions all match succeeds, matching the
/// default output byte-for-byte.
#[test]
fn fail_on_unmatched_action_succeeds_when_every_action_matches() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-action-all-match",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.info", "update": {"description": "d"}}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-action",
        ],
        "",
    );
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// `--fail-on-unmatched-overlay`: an overlay where every action matches zero nodes fails,
/// matching the whole-overlay "did nothing" case that `cmp` almost catches
/// (but not quite — see the test below for why `cmp` is not equivalent).
#[test]
fn fail_on_unmatched_overlay_errors_when_overlay_matches_nothing() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-overlay-all-dead",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.nope", "remove": true},
    {"target": "$.components.schemas.alsoNope", "remove": true}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-overlay",
        ],
        "",
    );
    failed_with(
        out,
        &["--fail-on-unmatched-overlay", "matched no nodes", "across 2 actions"],
    );
}

/// `--fail-on-unmatched-overlay`: a single matching action rescues the overlay even when
/// most of its actions are dead. This is the "defensive overlay across
/// variants" case — some selectors legitimately miss, but the overlay as a
/// whole must still do something.
#[test]
fn fail_on_unmatched_overlay_tolerates_dead_actions_when_one_matches() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-overlay-partial-dead",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.nope", "remove": true},
    {"target": "$.info", "update": {"description": "d"}}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-overlay",
        ],
        "",
    );
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

#[test]
fn fail_on_unmatched_overlay_counts_matched_identical_write_as_a_match() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-overlay-identical-write",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.info", "update": {"title": "t"}}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-overlay",
        ],
        "",
    );
    succeeded(&out);
}

/// `--fail-on-unmatched-action`: when an overlay has multiple zero-match actions, every dead
/// action is listed with its index and target, and matching actions are
/// omitted.
#[test]
fn fail_on_unmatched_action_lists_all_dead_actions() {
    let (spec_path, overlay_path) = files(
        "fail-on-unmatched-action-multiple-dead",
        SPEC,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.firstMiss", "remove": true},
    {"target": "$.info", "update": {"description": "d"}},
    {"target": "$.components.schemas.secondMiss", "update": {"description": "x"}}
  ]
}"#,
    );
    let out = overlay(
        &[
            spec_path.to_str().unwrap(),
            overlay_path.to_str().unwrap(),
            "--fail-on-unmatched-action",
        ],
        "",
    );
    let err = failed_with(
        out,
        &[
            "2 overlay actions matched no nodes",
            ":0 remove $.components.schemas.firstMiss",
            ":2 update $.components.schemas.secondMiss",
        ],
    );
    assert!(
        !err.contains("$.info"),
        "error must only list dead actions, not matching ones: {err:?}"
    );
    assert!(
        !err.contains("silent per spec"),
        "error message must not say the action was silent: {err:?}"
    );
}

/// Mode A (`forge openapi overlay <overlay>` via `extends`) enforces
/// the match checks the same way Mode B does.
#[test]
fn match_checks_mode_a_extends() {
    let dir = dir("match-checks-mode-a");
    fs::write(dir.join("spec.json"), SPEC).unwrap();
    let dead_overlay = dir.join("dead.json");
    fs::write(
        &dead_overlay,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./spec.json",
  "actions": [
    {"target": "$.components.schemas.nope", "remove": true}
  ]
}"#,
    )
    .unwrap();

    let err = failed_with(
        overlay(&[dead_overlay.to_str().unwrap(), "--fail-on-unmatched-action"], ""),
        &[
            "dead.json",
            ":0 remove $.components.schemas.nope",
            "--fail-on-unmatched-action",
        ],
    );
    assert!(
        !err.contains("silent per spec"),
        "error message must not say the action was silent: {err:?}"
    );

    let ok_overlay = dir.join("ok.json");
    fs::write(
        &ok_overlay,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "fix", "version": "1"},
  "extends": "./spec.json",
  "actions": [
    {"target": "$.info", "update": {"description": "d"}}
  ]
}"#,
    )
    .unwrap();
    let out = overlay(&[ok_overlay.to_str().unwrap(), "--fail-on-unmatched-action"], "");
    succeeded(&out);
    let doc: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["info"]["description"], "d");
}

/// Chained overlays check each overlay in order, short-circuiting on the
/// first failing overlay before anything is written to `--out`.
#[test]
fn match_checks_chained_short_circuits_and_leaves_out_untouched() {
    let dir = dir("match-checks-chained");
    let spec_path = dir.join("spec.json");
    let out_path = dir.join("out.json");
    fs::write(&spec_path, SPEC).unwrap();
    fs::write(&out_path, "original-out").unwrap();

    let first_dead = dir.join("first-dead.json");
    fs::write(
        &first_dead,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "first", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.firstMiss", "remove": true}
  ]
}"#,
    )
    .unwrap();
    let second_dead = dir.join("second-dead.json");
    fs::write(
        &second_dead,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "second", "version": "1"},
  "actions": [
    {"target": "$.components.schemas.secondMiss", "remove": true}
  ]
}"#,
    )
    .unwrap();

    // First overlay fails under `--fail-on-unmatched-action`: stops before the second overlay
    // and leaves `--out` untouched.
    let err = failed_with(
        overlay(
            &[
                spec_path.to_str().unwrap(),
                first_dead.to_str().unwrap(),
                second_dead.to_str().unwrap(),
                "--fail-on-unmatched-action",
                "--out",
                out_path.to_str().unwrap(),
            ],
            "",
        ),
        &["first-dead.json", "$.components.schemas.firstMiss"],
    );
    assert!(
        !err.contains("second-dead.json"),
        "must short-circuit on the first failing overlay: {err:?}"
    );
    assert_eq!(
        fs::read_to_string(&out_path).unwrap(),
        "original-out",
        "`--out` must not be modified when a chained overlay fails"
    );

    // First overlay matches, second overlay misses everything under
    // `--fail-on-unmatched-overlay`: fails naming the second overlay (with singular "1 action")
    // and still leaves `--out` untouched.
    let first_ok = dir.join("first-ok.json");
    fs::write(
        &first_ok,
        r#"{
  "overlay": "1.0.0",
  "info": {"title": "first-ok", "version": "1"},
  "actions": [
    {"target": "$.info", "update": {"description": "d"}}
  ]
}"#,
    )
    .unwrap();
    failed_with(
        overlay(
            &[
                spec_path.to_str().unwrap(),
                first_ok.to_str().unwrap(),
                second_dead.to_str().unwrap(),
                "--fail-on-unmatched-overlay",
                "--out",
                out_path.to_str().unwrap(),
            ],
            "",
        ),
        &["second-dead.json", "across 1 action ", "--fail-on-unmatched-overlay"],
    );
    assert_eq!(
        fs::read_to_string(&out_path).unwrap(),
        "original-out",
        "`--out` must not be modified when a later overlay fails"
    );
}
