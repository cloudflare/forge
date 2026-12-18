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
    let expected = serde_json::json!([
        {
            "group": [],
            "name": "get-user",
            "method": "GET",
            "path": "/user",
            "hidden": false,
            "deprecated": false,
            "availability": null
        },
        {
            "group": ["dns", "records"],
            "name": "create",
            "method": "POST",
            "path": "/zones/{zone_id}/dns_records",
            "hidden": true,
            "deprecated": true,
            "availability": null
        },
        {
            "group": ["dns", "records"],
            "name": "list-records",
            "method": "GET",
            "path": "/zones/{zone_id}/dns_records",
            "hidden": false,
            "deprecated": false,
            "availability": "beta"
        }
    ]);
    let mut pretty = serde_json::to_vec_pretty(&expected).unwrap();
    pretty.push(b'\n');
    assert_eq!(out.stdout, pretty);

    let out = inspect(&["methods", "--inputs", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let request = serde_json::json!({
        "kind": "object",
        "fields": [{
            "wireName": "zone_id", "name": "zone-id", "location": "path",
            "type": {"kind": "scalar", "scalar": "string"},
            "required": true, "deprecated": false, "description": "",
            "readOnly": false, "sensitive": false, "extensions": []
        }]
    });
    let mut detailed = expected;
    for method in detailed.as_array_mut().unwrap() {
        method["extensions"] = serde_json::json!([]);
        method["request"] = serde_json::Value::Null;
        method["headers"] = serde_json::Value::Null;
        method["body"] = serde_json::Value::Null;
        method["models"] = serde_json::json!({});
    }
    detailed[1]["request"] = request.clone();
    detailed[2]["request"] = request;
    assert_eq!(methods, detailed);
}

#[test]
fn inspect_methods_preserves_resolved_inputs_and_shared_recursive_models() {
    let spec = r#"openapi: 3.1.0
info: {title: t, version: '1'}
paths:
  /items/{item_id}:
    parameters:
      - {in: query, name: limit, schema: {type: integer}}
      - in: path
        name: item_id
        required: true
        x-forge-parameter-name: key
        schema: {type: string}
    post:
      operationId: items.create
      x-forge-params: {item_id: {positional: true}}
      parameters:
        - in: query
          name: limit
          required: true
          deprecated: true
          description: Maximum
          explode: false
          x-note: parameter
          schema: {type: integer, default: 0, x-note: schema}
        - in: header
          name: X-TraceId
          x-fern-parameter-name: requestToken
          schema: {type: string}
      requestBody:
        required: true
        description: Payload
        x-note: body
        content:
          application/json:
            x-note: content
            schema: {$ref: '#/components/schemas/Item'}
          multipart/form-data:
            schema:
              type: object
              properties:
                metadata: {$ref: '#/components/schemas/Item'}
      responses: {'200': {description: ok}}
components:
  schemas:
    Item:
      type: object
      x-note: model
      required: [display_name]
      properties:
        display_name:
          type: string
          x-forge-property-name: label
          default: null
          x-forge-sensitive: true
        id: {type: integer, readOnly: true}
        next: {$ref: '#/components/schemas/Item'}
"#;
    let normalized = forge("normalize", &["-"], spec);
    assert!(
        normalized.status.success(),
        "{}",
        String::from_utf8_lossy(&normalized.stderr)
    );
    let out = inspect(
        &["methods", "--inputs", "-"],
        std::str::from_utf8(&normalized.stdout).unwrap(),
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let method = &methods[0];
    assert_eq!(
        method["extensions"],
        serde_json::json!([["x-forge-params", {"item_id": {"positional": true}}]])
    );
    assert_eq!(method["request"]["kind"], "intersection");
    let params = &method["request"]["members"][0]["fields"];
    assert_eq!(params[0]["location"], "path");
    assert_eq!(params[0]["wireName"], "item_id");
    assert_eq!(params[0]["name"], "key");
    assert_eq!(
        params[1],
        serde_json::json!({
            "wireName": "limit", "name": "limit", "location": "query", "exploded": false,
            "type": {"kind": "scalar", "scalar": "number", "number": "int"},
            "required": true, "deprecated": true, "description": "Maximum", "default": 0,
            "readOnly": false, "sensitive": false,
            "extensions": [["x-note", "parameter"], ["x-note", "schema"]]
        })
    );
    let header = &method["headers"]["fields"][0];
    assert_eq!(header["wireName"], "X-TraceId");
    assert_eq!(header["name"], "request-token");
    assert!(header.get("location").is_none());

    let body = &method["body"];
    assert_eq!(body["required"], true);
    assert_eq!(body["description"], "Payload");
    assert_eq!(body["extensions"], serde_json::json!([["x-note", "body"]]));
    assert_eq!(body["json"], "application/json");
    let contents = &body["contents"];
    assert_eq!(contents[0]["extensions"], serde_json::json!([["x-note", "content"]]));
    assert_eq!(contents[1]["mediaType"], "multipart/form-data");
    let reference = serde_json::json!({"kind": "model", "model": "Item"});
    assert_eq!(method["request"]["members"][1], reference);
    assert_eq!(contents[0]["type"], reference);
    assert_eq!(contents[1]["type"]["fields"][0]["type"], reference);
    assert_eq!(method["models"].as_object().unwrap().len(), 1);
    let model = &method["models"]["Item"];
    assert_eq!(model["extensions"], serde_json::json!([["x-note", "model"]]));
    let fields = &model["type"]["fields"];
    assert_eq!(fields[0]["name"], "label");
    assert_eq!(fields[0]["wireName"], "display_name");
    assert_eq!(fields[0]["sensitive"], true);
    assert!(fields[0].get("default").unwrap().is_null());
    assert!(fields[1].get("default").is_none());
    assert_eq!(fields[1]["readOnly"], true);
    assert_eq!(fields[2]["type"], reference);
}

#[test]
fn inspect_methods_keeps_media_types_and_nested_type_information() {
    let spec = r#"openapi: 3.1.0
info: {title: t, version: '1'}
paths:
  /items:
    post:
      operationId: create
      requestBody:
        content:
          application/alternative+json:
            schema: {type: string}
          application/json:
            schema:
              oneOf:
                - type: object
                  additionalProperties: {type: string, enum: [a, b]}
                - type: array
                  minItems: 0
                  maxItems: 3
                  items: {type: integer, format: int64}
      responses: {'200': {description: ok}}
"#;
    let out = inspect(&["methods", "--inputs", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let body = &methods[0]["body"];
    assert_eq!(body["json"], "application/json");
    assert_eq!(body["contents"][0]["mediaType"], "application/alternative+json");
    assert_eq!(body["contents"][1]["type"], methods[0]["request"]);
    assert_eq!(
        methods[0]["request"],
        serde_json::json!({
            "kind": "union", "exclusive": true,
            "members": [
                {"kind": "object", "fields": [], "extra": {"kind": "enum", "values": ["a", "b"]}},
                {"kind": "array", "minItems": 0, "maxItems": 3,
                 "elem": {"kind": "scalar", "scalar": "number", "number": "int64"}}
            ]
        })
    );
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
