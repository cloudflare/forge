//! Runs the `forge` command.

use std::io::Write;
use std::process::{Command, Output, Stdio};

/// A document with one method, `a.get`.
const SPEC: &str = r#"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1"},
  "paths": {
    "/a": {
      "get": {
        "x-forge-group-name": ["a"],
        "x-forge-method-name": "get",
        "responses": {"200": {"description": "ok"}}
      }
    }
  }
}"#;

/// [`SPEC`], in YAML.
const SPEC_YAML: &str = r#"openapi: 3.0.3
info:
  title: t
  version: "1"
paths:
  /a:
    get:
      x-forge-group-name: [a]
      x-forge-method-name: get
      responses:
        "200":
          description: ok
"#;

/// Runs `forge generate` with `args`, writing `stdin` to it.
fn generate(args: &[&str], stdin: &str) -> Output {
    forge("generate", args, stdin)
}

/// Runs `forge inspect` with `args`, writing `stdin` to it.
fn inspect(args: &[&str], stdin: &str) -> Output {
    forge("inspect", args, stdin)
}

/// Runs the `forge` subcommand `command` with `args`, writing `stdin` to it.
fn forge(command: &str, args: &[&str], stdin: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_forge"))
        .arg(command)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
    child.wait_with_output().unwrap()
}

/// Returns the standard error of `out`, and panics if `forge` succeeded.
#[track_caller]
fn failure(out: Output) -> String {
    assert!(!out.status.success(), "forge succeeded");
    String::from_utf8(out.stderr).unwrap()
}

#[test]
fn flags_are_required() {
    let err = failure(generate(&["--input", "-"], SPEC));
    assert!(err.contains("--target <TARGET>"), "{err}");
    assert!(err.contains("--out <OUT>"), "{err}");
}

#[test]
fn unknown_target() {
    let err = failure(generate(&["--input", "-", "--target", "go", "--out", "sdk"], SPEC));
    assert!(err.contains("invalid value 'go'"), "{err}");
    assert!(err.contains("possible values: ts, capnweb"), "{err}");
}

#[test]
fn missing_spec() {
    let err = failure(generate(
        &["--input", "missing.json", "--target", "ts", "--out", "sdk"],
        "",
    ));
    assert!(err.starts_with("forge: missing.json: "), "{err}");
}

#[test]
fn invalid_spec() {
    let err = failure(generate(&["--input", "-", "--target", "ts", "--out", "sdk"], "{"));
    assert!(err.starts_with("forge: -: "), "{err}");
}

#[test]
fn ts() {
    let out = std::env::temp_dir().join(format!("forge-cli-ts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&out);
    let result = generate(
        &["--input", "-", "--target", "ts", "--out", out.to_str().unwrap()],
        SPEC,
    );
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    for name in [
        "index.ts",
        "client.ts",
        "a/index.ts",
        "a/client.ts",
        "_/index.ts",
        "_/hooks/envelope.ts",
    ] {
        assert!(out.join(name).is_file(), "{name} is missing");
    }
    let client = std::fs::read_to_string(out.join("a/client.ts")).unwrap();
    assert!(
        client.contains("get(request?: GetRequest, options?: RequestOptions): Promise<GetResponse>;"),
        "{client}"
    );
    std::fs::remove_dir_all(&out).unwrap();
}

#[test]
fn capnweb() {
    let out = std::env::temp_dir().join(format!("forge-cli-capnweb-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&out);
    let result = generate(
        &["--input", "-", "--target", "capnweb", "--out", out.to_str().unwrap()],
        SPEC,
    );
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    for name in ["index.ts", "options.ts", "server.ts", "a/index.ts", "a/server.ts"] {
        assert!(out.join(name).is_file(), "{name} is missing");
    }
    let server = std::fs::read_to_string(out.join("a/server.ts")).unwrap();
    assert!(
        server.contains("get(request?: GetRequest, options?: Options): Promise<GetResponse> {"),
        "{server}"
    );
    std::fs::remove_dir_all(&out).unwrap();
}

/// The short form `-i` is an alias for `--input`.
#[test]
fn short_input_flag() {
    let out = std::env::temp_dir().join(format!("forge-cli-i-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&out);
    let result = generate(&["-i", "-", "--target", "ts", "--out", out.to_str().unwrap()], SPEC);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert!(out.join("index.ts").is_file());
    std::fs::remove_dir_all(&out).unwrap();
}

/// The positional spec still works, with a deprecation warning on stderr.
#[test]
fn positional_spec_is_deprecated_but_still_works() {
    let out = std::env::temp_dir().join(format!("forge-cli-positional-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&out);
    let result = generate(&["-", "--target", "ts", "--out", out.to_str().unwrap()], SPEC);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let stderr = String::from_utf8(result.stderr).unwrap();
    assert!(
        stderr.contains("positional") && stderr.contains("deprecated") && stderr.contains("--input"),
        "{stderr}"
    );
    assert!(out.join("index.ts").is_file());
    std::fs::remove_dir_all(&out).unwrap();
}

/// Passing both `--input` and the positional spec is an error.
#[test]
fn input_and_positional_conflict() {
    let err = failure(generate(
        &["other.json", "--input", "-", "--target", "ts", "--out", "sdk"],
        SPEC,
    ));
    assert!(err.contains("cannot be used"), "{err}");
}

/// `forge` with no arguments prints the top-level help on stdout and exits
/// successfully, so it reads cleanly in a pager or pipeline. Every other
/// invalid invocation keeps the usual stderr-and-exit-2 shape.
#[test]
fn no_arguments_print_help_on_stdout_with_exit_zero() {
    let out = Command::new(env!("CARGO_BIN_EXE_forge")).output().unwrap();

    assert!(out.status.success(), "status: {:?}", out.status);
    assert_eq!(out.status.code(), Some(0));
    assert!(
        out.stderr.is_empty(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(stdout.contains("Usage: forge [OPTIONS] <COMMAND>"), "{stdout}");
    assert!(stdout.contains("generate"), "{stdout}");
    assert!(stdout.contains("normalize"), "{stdout}");
    assert!(stdout.contains("inspect"), "{stdout}");
}

/// An unknown subcommand still errors on stderr with status 2, so scripts
/// that watch exit codes keep catching bad invocations.
#[test]
fn an_unknown_subcommand_errors_on_stderr_with_exit_two() {
    let out = Command::new(env!("CARGO_BIN_EXE_forge"))
        .arg("not-a-command")
        .output()
        .unwrap();

    assert_eq!(
        out.status.code(),
        Some(2),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        out.stdout.is_empty(),
        "stdout: {}",
        String::from_utf8_lossy(&out.stdout)
    );
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(stderr.contains("unrecognized subcommand 'not-a-command'"), "{stderr}");
}

#[test]
fn inspect_methods() {
    let spec = r#"{
      "openapi": "3.0.3",
      "info": {"title": "t", "version": "1"},
      "paths": {
        "/zones/{zone_id}/dns_records": {
          "get": {
            "x-forge-group-name": "dns.records",
            "x-forge-method-name": "listRecords",
            "x-forge-availability": "beta",
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "dns.records.create",
            "x-forge-hidden": true,
            "deprecated": true,
            "responses": {"200": {"description": "ok"}}
          },
          "put": {
            "operationId": "dns.records.skipped",
            "x-forge-skip": true,
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/user": {
          "get": {
            "operationId": "getUser",
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods,
        serde_json::json!([
            {
                "group": [],
                "name": "get-user",
                "method": "GET",
                "path": "/user",
                "flags": [],
                "hidden": false,
                "deprecated": false,
                "availability": null
            },
            {
                "group": ["dns", "records"],
                "name": "create",
                "method": "POST",
                "path": "/zones/{zone_id}/dns_records",
                "flags": [{"name": "zone-id", "required": true, "positional": true}],
                "hidden": true,
                "deprecated": true,
                "availability": null
            },
            {
                "group": ["dns", "records"],
                "name": "list-records",
                "method": "GET",
                "path": "/zones/{zone_id}/dns_records",
                "flags": [{"name": "zone-id", "required": true, "positional": true}],
                "hidden": false,
                "deprecated": false,
                "availability": "beta"
            }
        ])
    );
}

#[test]
fn inspect_methods_resolves_flags_in_argument_order() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /{parent_id}/{child_id}/{revision}:
    parameters:
      - {in: path, name: child_id, required: true, schema: {type: string}}
      - in: path
        name: parent_id
        required: true
        x-forge-parameter-name: containerId
        schema: {type: string}
      - {in: query, name: page_size, schema: {type: integer}}
      - {in: query, name: format, schema: {type: string}}
    post:
      operationId: widgets.create
      parameters:
        - {in: query, name: page_size, required: true, schema: {type: integer}}
        - {in: header, name: X-Request-Id, schema: {type: string}}
      x-forge-params:
        parent_id: {positional: true}
        child_id: {flagName: item, positional: true}
        revision: {default: latest}
        page_size: {positional: true}
        format: {hidden: true}
        title: {positional: true, required: true}
        settings.ttl: {flagName: lifetime}
      requestBody:
        required: true
        content:
          application/json:
            schema:
              allOf:
                - $ref: '#/components/schemas/Widget'
                - type: object
                  properties:
                    title: {type: string}
      responses: {'200': {description: ok}}
components:
  schemas:
    Widget:
      type: object
      properties:
        id: {type: string, readOnly: true}
        settings:
          type: object
          x-forge-property-name: options
          required: [ttl]
          properties:
            ttl: {type: integer}
            color: {type: string, x-forge-property-name: displayColor}
        next: {$ref: '#/components/schemas/Widget'}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "container-id", "required": true, "positional": true},
            {"name": "item", "required": true, "positional": true},
            {"name": "revision", "required": false, "positional": false},
            {"name": "page-size", "required": true, "positional": false},
            {"name": "x-request-id", "required": false, "positional": false},
            {"name": "lifetime", "required": false, "positional": false},
            {"name": "options-display-color", "required": false, "positional": false},
            {"name": "next", "required": false, "positional": false},
            {"name": "title", "required": true, "positional": true}
        ])
    );
}

#[test]
fn inspect_methods_keeps_the_parameter_slot_when_a_body_field_shares_its_name() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items/{item_id}:
    put:
      operationId: replace
      parameters:
        - {in: query, name: notify, schema: {type: boolean}}
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [notify]
              properties:
                itemId: {type: string}
                notify: {type: boolean}
                label: {type: string}
      responses: {'200': {description: ok}}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "item-id", "required": true, "positional": true},
            {"name": "notify", "required": false, "positional": false},
            {"name": "label", "required": false, "positional": false}
        ])
    );
}

#[test]
fn inspect_methods_distinguishes_common_and_variant_inputs() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /{scope}:
    post:
      operationId: bulkUpdate
      requestBody:
        content:
          application/json:
            schema:
              oneOf:
                - type: object
                  required: [kind, text]
                  properties:
                    kind: {type: string}
                    text: {type: string}
                - type: object
                  required: [kind, number]
                  properties:
                    kind: {type: string}
                    number: {type: integer}
      responses: {'200': {description: ok}}
    put:
      operationId: list
      requestBody:
        content:
          multipart/form-data:
            schema:
              type: object
              required: [partName]
              properties:
                partName: {type: string}
      responses: {'200': {description: ok}}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "scope", "required": true, "positional": false},
            {"name": "kind", "required": true, "positional": false},
            {"name": "text", "required": false, "positional": false},
            {"name": "number", "required": false, "positional": false}
        ])
    );
    assert_eq!(
        methods[1]["flags"],
        serde_json::json!([
            {"name": "scope", "required": true, "positional": false},
            {"name": "part-name", "required": true, "positional": false}
        ])
    );
}

#[test]
fn inspect_methods_requires_only_inputs_shared_by_body_representations() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    post:
      operationId: create
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, text, title]
              properties:
                id: {type: integer}
                text: {type: string}
                title: {type: string}
          application/vendor+json:
            schema:
              type: object
              properties:
                extra: {type: string}
          multipart/form-data:
            schema:
              type: object
              required: [id, file]
              properties:
                id: {type: integer}
                title: {type: string}
                file: {type: string, format: binary}
      responses: {'200': {description: ok}}
    put:
      operationId: replace
      requestBody:
        content:
          application/json:
            schema: {type: string}
          application/vnd.item+json:
            schema:
              type: object
              required: [name]
              properties:
                name: {type: string}
      responses: {'200': {description: ok}}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "id", "required": true, "positional": false},
            {"name": "text", "required": false, "positional": false},
            {"name": "title", "required": false, "positional": false},
            {"name": "file", "required": false, "positional": false}
        ])
    );
    assert_eq!(methods[1]["flags"], serde_json::json!([]));
}

#[test]
fn inspect_methods_uses_the_preferred_json_content() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    post:
      operationId: create
      requestBody:
        content:
          application/alternative+json:
            schema:
              type: object
              properties:
                label: {type: string}
                id: {type: integer}
          application/json:
            schema:
              type: object
              required: [id]
              properties:
                id: {type: integer}
      responses: {'200': {description: ok}}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([{"name": "id", "required": true, "positional": false}])
    );
    let fallback = spec.replace("application/json:", "text/plain:");
    let out = inspect(&["methods", "-"], &fallback);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "label", "required": false, "positional": false},
            {"name": "id", "required": false, "positional": false}
        ])
    );
}

#[test]
fn inspect_methods_preserves_distinct_header_names_and_multipart_wire_names() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    post:
      operationId: create
      parameters:
        - {in: header, name: X-FooBar, schema: {type: string}}
        - in: header
          name: X-Original
          x-fern-parameter-name: requestToken
          schema: {type: string}
      x-forge-params:
        otherPart: {flagName: second, required: true}
      requestBody:
        content:
          multipart/form-data:
            schema:
              type: object
              required: [metadata]
              properties:
                metadata:
                  type: object
                  x-forge-property-name: details
                  properties:
                    title: {type: string}
                otherPart:
                  type: object
                  properties:
                    id: {type: integer}
      responses: {'200': {description: ok}}
    put:
      operationId: replace
      parameters:
        - in: header
          name: X-Other
          x-forge-parameter-name: xFooBar
          schema: {type: string}
      responses: {'200': {description: ok}}
"#;
    let normalized = forge("normalize", &["-"], spec);
    assert!(
        normalized.status.success(),
        "{}",
        String::from_utf8_lossy(&normalized.stderr)
    );
    let out = inspect(&["methods", "-"], std::str::from_utf8(&normalized.stdout).unwrap());
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["flags"],
        serde_json::json!([
            {"name": "x-foobar", "required": false, "positional": false},
            {"name": "request-token", "required": false, "positional": false},
            {"name": "metadata", "required": true, "positional": false},
            {"name": "second", "required": true, "positional": false}
        ])
    );
    assert_eq!(
        methods[1]["flags"],
        serde_json::json!([{"name": "x-foo-bar", "required": false, "positional": false}])
    );
    let mut document: serde_json::Value =
        serde_saphyr::from_str(std::str::from_utf8(&normalized.stdout).unwrap()).unwrap();
    document["paths"]["/items"]["post"]["x-forge-params"]["X-FooBar"] = serde_json::json!({"flagName": "x-foo-bar"});
    let out = inspect(&["methods", "-"], &document.to_string());
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(methods[0]["flags"][0]["name"], "x-foo-bar");
}

#[test]
fn inspect_methods_of_an_invalid_document() {
    let spec = r#"{
      "openapi": "3.0.3",
      "info": {"title": "t", "version": "1"},
      "paths": {
        "/a": {
          "get": {
            "operationId": "a.get",
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "a.get",
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"#;
    let err = failure(inspect(&["methods", "-"], spec));
    assert!(err.contains("in the same group"), "{err}");
}

/// Returns a folder of its own, which is empty.
fn dir(name: &str) -> std::path::PathBuf {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("cli").join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Generates the TypeScript SDK of the document given as `arg`, or written
/// to standard input as `stdin` when `arg` is `-`, and returns the client of
/// `a`.
#[track_caller]
fn client(arg: &str, stdin: &str, out: &std::path::Path) -> String {
    let result = generate(
        &["--input", arg, "--target", "ts", "--out", out.to_str().unwrap()],
        stdin,
    );
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    std::fs::read_to_string(out.join("a/client.ts")).unwrap()
}

#[test]
fn yaml_generates_what_the_same_json_does() {
    let dir = dir("yaml");
    for name in ["openapi.yaml", "openapi.yml"] {
        std::fs::write(dir.join(name), SPEC_YAML).unwrap();
    }

    let json = client("-", SPEC, &dir.join("json"));
    let yaml = client(dir.join("openapi.yaml").to_str().unwrap(), "", &dir.join("yaml"));
    let yml = client(dir.join("openapi.yml").to_str().unwrap(), "", &dir.join("yml"));
    let stdin = client("-", SPEC_YAML, &dir.join("stdin"));

    assert!(json.contains("get(request?: GetRequest"), "{json}");
    assert_eq!(yaml, json);
    assert_eq!(yml, json);
    assert_eq!(stdin, json);
}

#[test]
fn a_json_file_is_read_as_json_whatever_it_starts_with() {
    let dir = dir("json-named");
    std::fs::write(dir.join("openapi.json"), SPEC_YAML).unwrap();

    let err = failure(generate(
        &[
            "--input",
            dir.join("openapi.json").to_str().unwrap(),
            "--target",
            "ts",
            "--out",
            "sdk",
        ],
        "",
    ));

    assert!(err.contains("openapi.json: expected value at line 1 column 1"), "{err}");
}

#[test]
fn a_yaml_error_says_the_line_and_column() {
    let syntax = "openapi: 3.0.3\npaths:\n  /a:\n    get: {\n";
    let value = SPEC_YAML.replace("x-forge-method-name: get", "x-forge-method-name: [get]");

    let syntax = failure(generate(&["--input", "-", "--target", "ts", "--out", "sdk"], syntax));
    let value = failure(generate(&["--input", "-", "--target", "ts", "--out", "sdk"], &value));

    assert_eq!(syntax, "forge: -: unclosed bracket '{' at line 4, column 10\n");
    assert_eq!(value, "forge: -: expected string scalar at line 9, column 28\n");
}

#[test]
fn yes_and_off_are_strings_in_yaml() {
    let spec = SPEC_YAML.replace(
        "x-forge-method-name: get",
        "x-forge-method-name: get\n      deprecated: yes",
    );

    let err = failure(generate(&["--input", "-", "--target", "ts", "--out", "sdk"], &spec));

    assert_eq!(
        err,
        "forge: -: invalid boolean (strict mode expects true/false) at line 10, column 19\n"
    );
}

#[test]
fn inspect_methods_of_a_yaml_document() {
    let out = inspect(&["methods", "-"], SPEC_YAML);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(methods[0]["group"], serde_json::json!(["a"]));
    assert_eq!(methods[0]["name"], "get");
}

#[test]
fn a_file_with_another_extension_is_an_error() {
    let dir = dir("unknown-extension");
    std::fs::write(dir.join("openapi.txt"), SPEC_YAML).unwrap();

    let err = failure(generate(
        &[
            "--input",
            dir.join("openapi.txt").to_str().unwrap(),
            "--target",
            "ts",
            "--out",
            "sdk",
        ],
        "",
    ));

    assert!(
        err.ends_with("openapi.txt: a document is named .yaml, .yml or .json, to say its syntax, not .txt\n"),
        "{err}"
    );
}
