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
                "parameters": [],
                "hidden": false,
                "deprecated": false,
                "availability": null
            },
            {
                "group": ["dns", "records"],
                "name": "create",
                "method": "POST",
                "path": "/zones/{zone_id}/dns_records",
                "parameters": [{"name": "zone-id", "required": true}],
                "hidden": true,
                "deprecated": true,
                "availability": null
            },
            {
                "group": ["dns", "records"],
                "name": "list-records",
                "method": "GET",
                "path": "/zones/{zone_id}/dns_records",
                "parameters": [{"name": "zone-id", "required": true}],
                "hidden": false,
                "deprecated": false,
                "availability": "beta"
            }
        ])
    );
}

#[test]
fn inspect_methods_with_parameters() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /{parent_id}/{item_id}/{revision}:
    parameters:
      - {in: query, name: hidden, schema: {type: string}}
      - {in: query, name: pageSize, schema: {type: integer}}
    post:
      operationId: create
      parameters:
        - {in: header, name: X-FooBar, schema: {type: string}}
      x-forge-params:
        parent_id: {positional: false}
        item_id: {positional: true}
        hidden: {hidden: true}
        pageSize: {required: true, positional: true}
        title: {positional: false}
        settings.color: {flagName: tint}
      requestBody:
        required: true
        content:
          application/json:
            schema: {$ref: '#/components/schemas/Item'}
      responses: {'200': {description: ok}}
components:
  schemas:
    Item:
      type: object
      required: [title]
      properties:
        id: {type: string, readOnly: true}
        title: {type: string, x-forge-property-name: displayName}
        settings:
          type: object
          required: [color]
          properties:
            color: {type: string}
            size: {type: integer, x-forge-property-name: maxSize}
        children: {type: array, items: {$ref: '#/components/schemas/Item'}}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        methods[0]["parameters"],
        serde_json::json!([
            {"name": "parent-id", "required": true, "positional": false},
            {"name": "item-id", "required": true, "positional": true},
            {"name": "revision", "required": true},
            {"name": "page-size", "required": true},
            {"name": "x-foobar", "required": false},
            {"name": "display-name", "required": true, "positional": false},
            {"name": "tint", "required": false},
            {"name": "settings-max-size", "required": false},
            {"name": "children", "required": false}
        ])
    );
}

#[test]
fn inspect_methods_omits_partial_parameter_lists() {
    let spec = r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    get:
      operationId: list
      responses: {'200': {description: ok}}
  /items/{id}:
    get:
      operationId: get
      x-forge-params: {id: {positional: invalid}}
      responses: {'200': {description: ok}}
    put:
      operationId: update
      requestBody:
        content:
          application/json:
            schema: {$ref: '#/components/schemas/Node'}
      responses: {'200': {description: ok}}
components:
  schemas:
    Node:
      type: object
      properties:
        next: {$ref: '#/components/schemas/Node'}
"#;
    let out = inspect(&["methods", "-"], spec);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let methods: Vec<serde_json::Value> = serde_json::from_slice(&out.stdout).unwrap();
    let lists: Vec<_> = methods.iter().map(|m| m.get("parameters").unwrap()).collect();
    assert_eq!(serde_json::json!(lists), serde_json::json!([null, [], null]));
}

#[test]
fn inspect_methods_parameter_edge_cases() {
    let cases: &[(&str, &str, serde_json::Value)] = &[
        (
            "optional requestBody makes required schema fields optional unless overridden",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    post:
      operationId: create
      x-forge-params:
        forced: {required: true}
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name: {type: string}
                forced: {type: string}
      responses: {'200': {description: ok}}
"#,
            serde_json::json!([
                {"name": "name", "required": false},
                {"name": "forced", "required": true}
            ]),
        ),
        (
            "parameterized mixed-case multipart honors x-forge-property-name and body.required",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /upload:
    post:
      operationId: upload
      requestBody:
        required: true
        content:
          Multipart/Form-Data; charset=utf-8:
            schema:
              type: object
              required: [file_data]
              properties:
                file_data: {type: string, x-forge-property-name: payload}
                meta: {type: object, properties: {title: {type: string}}}
      responses: {'200': {description: ok}}
"#,
            serde_json::json!([
                {"name": "payload", "required": true},
                {"name": "meta", "required": false}
            ]),
        ),
        (
            "unsupported media type returns null instead of omitting body parameters",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /raw:
    post:
      operationId: upload
      requestBody:
        required: true
        content:
          text/plain:
            schema: {type: string}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "json plus multipart returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /mixed:
    post:
      operationId: create
      requestBody:
        required: true
        content:
          application/json:
            schema: {type: object, properties: {a: {type: string}}}
          multipart/form-data:
            schema: {type: object, properties: {b: {type: string}}}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "top-level non-object body (array or map) returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /batch:
    post:
      operationId: batch
      requestBody:
        required: true
        content:
          application/json:
            schema: {type: array, items: {type: string}}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "mixed nested allOf (fields + additionalProperties) returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /config:
    post:
      operationId: set
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                config:
                  allOf:
                    - type: object
                      properties: {a: {type: string}}
                    - type: object
                      additionalProperties: {type: string}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "array of $ref scalar/enum model supports explicit positional while array of object omits it",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /tags:
    post:
      operationId: tag
      x-forge-params:
        tags: {positional: true}
        items: {positional: true}
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                tags: {type: array, items: {$ref: '#/components/schemas/Tag'}}
                items: {type: array, items: {$ref: '#/components/schemas/Obj'}}
      responses: {'200': {description: ok}}
components:
  schemas:
    Tag: {type: string}
    Obj: {type: object, properties: {id: {type: string}}}
"#,
            serde_json::json!([
                {"name": "tags", "required": false, "positional": true},
                {"name": "items", "required": false}
            ]),
        ),
        (
            "path default clears required and suppresses positional; non-scalar default returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /zones/{zone_id}:
    get:
      operationId: get
      x-forge-params:
        zone_id: {default: default-zone, positional: true}
      responses: {'200': {description: ok}}
"#,
            serde_json::json!([
                {"name": "zone-id", "required": false}
            ]),
        ),
        (
            "non-scalar path default returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /zones/{zone_id}:
    get:
      operationId: get
      x-forge-params:
        zone_id: {default: {}}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "invalid non-boolean positional on query parameter returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items:
    get:
      operationId: list
      parameters:
        - {in: query, name: filter, schema: {type: string}}
      x-forge-params:
        filter: {positional: "yes"}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "duplicate parameter names across path and body return null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /items/{id}:
    post:
      operationId: update
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                id: {type: string}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
        (
            "nullable oneOf unwraps to field while multi-variant oneOf returns null",
            r#"openapi: 3.1.0
info: {title: t, version: '1'}
paths:
  /nullable:
    post:
      operationId: update
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                note:
                  oneOf: [{type: string}, {type: 'null'}]
      responses: {'200': {description: ok}}
"#,
            serde_json::json!([
                {"name": "note", "required": false}
            ]),
        ),
        (
            "multi-variant oneOf body returns null",
            r#"openapi: 3.0.3
info: {title: t, version: '1'}
paths:
  /union:
    post:
      operationId: create
      requestBody:
        required: true
        content:
          application/json:
            schema:
              oneOf:
                - {type: object, properties: {a: {type: string}}}
                - {type: object, properties: {b: {type: string}}}
      responses: {'200': {description: ok}}
"#,
            serde_json::Value::Null,
        ),
    ];

    for (name, spec, expected) in cases {
        let out = inspect(&["methods", "-"], spec);
        assert!(out.status.success(), "{name}: {}", String::from_utf8_lossy(&out.stderr));
        let methods: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(&methods[0]["parameters"], expected, "case failed: {name}");
    }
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
