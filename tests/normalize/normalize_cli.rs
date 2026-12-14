//! `forge normalize`, the command, on files and on standard input.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use forge::{Availability, Forge, Name, Type};
use serde_json::Value;

/// A document with one operation, written on one line, with no final newline.
const FERN: &str = r#"{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"x-fern-sdk-group-name":["a"],"x-fern-sdk-method-name":"get","responses":{"204":{"description":"ok"}}}}}}"#;

/// The same document, written native.
const NATIVE: &str = r#"{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"x-forge-group-name":"a","x-forge-method-name":"get","responses":{"204":{"description":"ok"}}}}}}"#;

/// A document with a key from each compatibility source.
const SOURCES: &str = r##"{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"x-fern-sdk-group-name":["a"],"x-fern-sdk-method-name":"get","responses":{"200":{"description":"ok","content":{"application/json":{"schema":{"$ref":"#/components/schemas/S"}}}}}}}},"components":{"schemas":{"S":{"type":"object","properties":{"secret":{"type":"string","x-sensitive":true},"hidden":{"type":"string","x-stainless-skip":true}}}}}}"##;

/// A document that uses every compatibility key Forge knows how to normalize.
const COMPATIBILITY: &str = r##"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1"},
  "paths": {
    "/a": {
      "get": {
        "x-fern-sdk-group-name": ["a"],
        "x-fern-sdk-method-name": "get",
        "x-fern-ignore": false,
        "x-fern-availability": "beta",
        "parameters": [
          {
            "name": "page",
            "in": "query",
            "x-fern-parameter-name": "page_number",
            "schema": {"type": "integer"}
          }
        ],
        "responses": {"200": {
          "description": "ok",
          "content": {"application/json": {"schema": {"$ref": "#/components/schemas/S"}}}
        }}
      }
    }
  },
  "components": {
    "schemas": {
      "S": {
        "type": "object",
        "x-fern-type-name": "Secret",
        "properties": {
          "value": {"type": "string", "x-fern-property-name": "token", "x-sensitive": true},
          "hidden": {"type": "string", "x-stainless-skip": true}
        }
      }
    }
  }
}"##;

/// [`FERN`], in YAML, indented by four spaces, with a comment and items
/// further in than their key.
const FERN_YAML: &str = r#"# The pets.
openapi: "3.0.3"
info:
    title: t
    version: "1"
paths:
    /a:
        get:
            x-fern-sdk-group-name:
                - a
            x-fern-sdk-method-name: get
            responses:
                "204":
                    description: ok
"#;

/// [`FERN_YAML`], normalized.
const NATIVE_YAML: &str = r#"# The pets.
openapi: "3.0.3"
info:
    title: t
    version: "1"
paths:
    /a:
        get:
            x-forge-group-name: a
            x-forge-method-name: get
            responses:
                "204":
                    description: ok
"#;

/// A folder of its own to write files in, which is empty.
pub(super) fn dir(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("normalize").join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// Runs `forge normalize` with `args`, writing `stdin` to it.
pub(super) fn normalize(args: &[&str], stdin: &str) -> Output {
    forge(&[&["normalize"], args].concat(), stdin)
}

/// Runs `forge normalize --write` with `args`, which rewrites the files in place.
fn rewrite(args: &[&str], stdin: &str) -> Output {
    normalize(&[&["--write"], args].concat(), stdin)
}

/// Runs `forge` with `args`, writing `stdin` to it.
fn forge(args: &[&str], stdin: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_forge"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // Beside the output being read: a child that has written more than a pipe
    // holds is not reading its input until that is read.
    let mut input = child.stdin.take().unwrap();
    let stdin = stdin.to_owned();
    // A child that exits before it has read it all is not a failure to write.
    let writer = std::thread::spawn(move || input.write_all(stdin.as_bytes()));
    let output = child.wait_with_output().unwrap();
    let _ = writer.join().unwrap();
    output
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[track_caller]
fn succeeded(out: &Output) {
    assert!(out.status.success(), "forge failed: {}", text(&out.stderr));
}

#[track_caller]
fn failed(out: &Output) -> &str {
    assert!(!out.status.success(), "forge succeeded");
    text(&out.stderr)
}

#[test]
fn a_file_is_rewritten_in_place_as_it_was_written() {
    let dir = dir("in-place");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        NATIVE,
        "still on one line, with no final newline"
    );
    let err = text(&out.stderr);
    assert!(err.contains("rewrote 2 keys"), "{err}");
    assert!(
        !err.contains("x-fern-sdk-method-name: 1"),
        "the keys are listed only with --log-level info: {err}"
    );
    assert!(err.contains("1 file: 1 rewritten, 0 unchanged"), "{err}");
    let leftovers: Vec<_> = fs::read_dir(&dir).unwrap().collect();
    assert_eq!(leftovers.len(), 1, "no file is left beside it");
}

#[test]
fn a_file_that_needs_nothing_is_left_as_it_is() {
    let dir = dir("native");
    let file = dir.join("spec.json");
    let written = format!("{NATIVE}\n\n");
    fs::write(&file, &written).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(fs::read_to_string(&file).unwrap(), written);
    assert!(
        text(&out.stderr).contains("1 file: 0 rewritten, 1 unchanged"),
        "{}",
        text(&out.stderr)
    );
}

#[test]
fn the_old_keys_can_be_left() {
    let dir = dir("leave");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();

    succeeded(&rewrite(&["--leave-old-extensions", file.to_str().unwrap()], ""));

    let value: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let operation = &value["paths"]["/a"]["get"];
    assert_eq!(operation["x-fern-sdk-method-name"], "get");
    assert_eq!(operation["x-forge-method-name"], "get");
}

#[test]
fn standard_input_is_written_to_standard_output() {
    let out = normalize(&["-"], FERN);

    succeeded(&out);
    assert_eq!(text(&out.stdout), NATIVE);
}

#[test]
fn normalized_compatibility_keys_are_read_by_forge() {
    let out = normalize(&["-"], COMPATIBILITY);

    succeeded(&out);
    let forge: Forge = serde_json::from_slice(&out.stdout).unwrap();
    let group = forge.groups().find(|group| *group.name() == Name::new("a")).unwrap();
    let method = group
        .methods()
        .find(|method| *method.name() == Name::new("get"))
        .unwrap();
    assert_eq!(method.availability(), Some(Availability::Beta));

    let Type::Object(request) = method.request().unwrap() else {
        panic!("the normalized parameter is not an object");
    };
    let parameter = request.fields().next().unwrap();
    assert_eq!(parameter.wire_name(), "page");
    assert_eq!(parameter.name(), &Name::new("page_number"));

    let Type::Model(model) = method.responses().next().unwrap().json().unwrap().ty() else {
        panic!("the normalized response is not a model");
    };
    assert_eq!(model.name(), &Name::new("Secret"));
    let Type::Object(object) = model.ty() else {
        panic!("the normalized model is not an object");
    };
    let fields: Vec<_> = object.fields().collect();
    assert_eq!(fields.len(), 1, "x-stainless-skip removes the other field");
    assert_eq!(fields[0].wire_name(), "value");
    assert_eq!(fields[0].name(), &Name::new("token"));
    assert!(fields[0].is_sensitive());
}

#[test]
fn from_rewrites_only_the_selected_compatibility_sources_and_may_be_repeated() {
    let out = normalize(&["--from", "fern", "--from", "cloudflare", "-"], SOURCES);

    succeeded(&out);
    let value: Value = serde_json::from_slice(&out.stdout).unwrap();
    let operation = &value["paths"]["/a"]["get"];
    assert_eq!(operation["x-forge-method-name"], "get");
    assert!(operation.get("x-fern-sdk-method-name").is_none());
    let properties = &value["components"]["schemas"]["S"]["properties"];
    assert_eq!(properties["secret"]["x-forge-sensitive"], true);
    assert!(properties["secret"].get("x-sensitive").is_none());
    assert_eq!(properties["hidden"]["x-stainless-skip"], true);
    assert!(properties["hidden"].get("x-forge-skip").is_none());
}

#[test]
fn from_rejects_an_unknown_compatibility_source() {
    let out = normalize(&["--from", "deprecated", "-"], SOURCES);

    let err = failed(&out);
    assert!(err.contains("unknown compatibility source"), "{err}");
    assert!(err.contains("cloudflare, fern, or stainless"), "{err}");
}

#[test]
fn without_from_every_compatibility_source_is_rewritten() {
    let out = normalize(&["-"], SOURCES);

    succeeded(&out);
    let text = text(&out.stdout);
    for old in ["x-fern-", "x-sensitive", "x-stainless-"] {
        assert!(!text.contains(old), "{old} is left in {text}");
    }
}

#[test]
fn standard_input_that_needs_nothing_comes_out_as_it_went_in() {
    let document = format!("  {NATIVE}  \n");

    let out = normalize(&["-"], &document);

    succeeded(&out);
    assert_eq!(text(&out.stdout), document);
}

#[test]
fn standard_input_cannot_be_given_with_files() {
    let out = normalize(&["-", "spec.json"], "");

    let err = failed(&out);

    assert!(err.contains("- cannot be given with other inputs"), "{err}");
}

#[test]
fn a_file_that_is_missing_is_an_error_that_names_it() {
    let out = rewrite(&["missing.json"], "");

    let err = failed(&out);
    assert!(err.contains("forge: missing.json: "), "{err}");
}

#[test]
fn a_file_that_is_not_json_is_an_error_and_the_others_are_still_rewritten() {
    let dir = dir("invalid");
    fs::write(dir.join("a.json"), FERN).unwrap();
    // It has to look like it might change, or it is not parsed.
    fs::write(dir.join("b.json"), r#"{"x-fern-ignore": "#).unwrap();

    let (a, b) = (dir.join("a.json"), dir.join("b.json"));

    let out = rewrite(&[a.to_str().unwrap(), b.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(err.contains("b.json"), "{err}");
    assert!(err.contains("1 file could not be processed"), "{err}");
    assert_eq!(fs::read_to_string(dir.join("a.json")).unwrap(), NATIVE);
    assert_eq!(fs::read_to_string(dir.join("b.json")).unwrap(), r#"{"x-fern-ignore": "#);
}

#[test]
fn a_native_key_wins_and_the_other_is_dropped() {
    let dir = dir("conflict");
    let file = dir.join("spec.json");
    fs::write(
        &file,
        r#"{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"x-fern-sdk-method-name":"old","x-forge-method-name":"new","x-forge-group-name":["a"],"responses":{"204":{"description":"ok"}}}}}}"#,
    )
    .unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    let written = fs::read_to_string(&file).unwrap();
    assert!(written.contains(r#""x-forge-method-name":"new""#), "{written}");
    assert!(!written.contains("x-fern"), "{written}");
}

#[test]
fn a_group_that_cannot_be_a_dotted_string_is_kept_and_nothing_is_said_about_it() {
    let dir = dir("kept");
    let file = dir.join("spec.json");
    fs::write(&file, FERN.replace(r#"["a"]"#, r#"["a.b"]"#)).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    let err = text(&out.stderr);
    assert!(
        !err.contains("note") && !err.contains("warning"),
        "an array that is kept is expected: {err}"
    );
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        NATIVE.replace(r#""x-forge-group-name":"a""#, r#""x-forge-group-name":["a.b"]"#),
        "the array is kept, and only the keys are renamed"
    );
}

#[test]
fn what_it_did_is_a_line_for_each_file_and_the_keys_are_listed_at_info_log_level() {
    let dir = dir("verbose");
    for name in ["a.json", "b.json"] {
        fs::write(dir.join(name), FERN).unwrap();
    }
    let (a, b) = (dir.join("a.json"), dir.join("b.json"));

    let quiet = rewrite(&[a.to_str().unwrap()], "");
    let verbose = rewrite(&["--log-level", "info", b.to_str().unwrap()], "");

    let (quiet, verbose) = (text(&quiet.stderr), text(&verbose.stderr));
    assert_eq!(quiet.lines().count(), 2, "{quiet}");
    assert!(verbose.contains("  x-fern-sdk-group-name: 1"), "{verbose}");
    assert!(verbose.contains("  x-fern-sdk-method-name: 1"), "{verbose}");
}

#[test]
fn check_writes_nothing_and_fails_when_there_is_something_to_rewrite() {
    let dir = dir("check");
    let (old, native) = (dir.join("old.json"), dir.join("native.json"));
    fs::write(&old, FERN).unwrap();
    fs::write(&native, NATIVE).unwrap();

    let out = normalize(&["--check", old.to_str().unwrap(), native.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(err.contains("old.json: would rewrite 2 keys"), "{err}");
    assert!(err.contains("forge: 1 of 2 files would be rewritten"), "{err}");
    assert_eq!(fs::read_to_string(&old).unwrap(), FERN, "nothing is written");
}

#[test]
fn check_succeeds_when_there_is_nothing_to_rewrite() {
    let dir = dir("check-clean");
    let file = dir.join("spec.json");
    fs::write(&file, NATIVE).unwrap();

    let out = normalize(&["--check", file.to_str().unwrap()], "");

    succeeded(&out);
    assert!(
        text(&out.stderr).contains("1 file checked, none would be rewritten"),
        "{}",
        text(&out.stderr)
    );
}

#[test]
fn check_on_standard_input_writes_nothing_and_fails_when_there_is_something_to_rewrite() {
    let out = normalize(&["--check", "-"], FERN);

    let err = failed(&out);
    assert!(err.contains("the document would be rewritten"), "{err}");
    assert!(out.stdout.is_empty(), "nothing is written");
    assert!(normalize(&["--check", "-"], NATIVE).status.success());
}

#[test]
fn a_yaml_file_is_rewritten_in_place_as_yaml_indented_as_it_was() {
    let dir = dir("yaml");
    for name in ["spec.yaml", "spec.yml", "spec.YAML"] {
        let file = dir.join(name);
        fs::write(&file, FERN_YAML).unwrap();

        let out = rewrite(&[file.to_str().unwrap()], "");

        succeeded(&out);
        assert_eq!(fs::read_to_string(&file).unwrap(), NATIVE_YAML, "{name}");
        assert!(
            text(&out.stderr).contains("rewrote 2 keys"),
            "{name}: {}",
            text(&out.stderr)
        );
    }
}

#[test]
fn a_block_scalar_does_not_change_how_yaml_is_indented() {
    let with_text_and_tags = |document: &str| {
        document
            .replace(
                "    title: t\n",
                "    title: t\n    description: |\n        Examples:\n        - one\n",
            )
            .replace(
                "        get:\n",
                "        get:\n            tags:\n                - pets\n",
            )
    };
    let (fern, native) = (with_text_and_tags(FERN_YAML), with_text_and_tags(NATIVE_YAML));

    let out = normalize(&["-"], &fern);

    succeeded(&out);
    assert_eq!(text(&out.stdout), native);
}

#[test]
fn yaml_preserves_quoted_flow_keys_and_leaves_lookalikes_alone() {
    let document = r#"--- # café
paths:
  /a:
    get: { 'x-fern-sdk-method-name': 'it''s, {fine}', "x-fern-sdk-group-name": [pets, cats], responses: {} } # keep
    put: {"x-fern-sdk-method-name":"foo", responses: {}}
    post:
      description: |-
        x-fern-sdk-method-name: example
      x-fern-sdk-method-name: "post"  # keep"#;
    let expected = document
        .replace("'x-fern-sdk-method-name'", "'x-forge-method-name'")
        .replace("x-fern-sdk-group-name", "x-forge-group-name")
        .replace("[pets, cats]", "\"pets.cats\"")
        .replace("\"x-fern-sdk-method-name\"", "\"x-forge-method-name\"")
        .replace("x-fern-sdk-method-name: \"post\"", "x-forge-method-name: \"post\"");

    assert_eq!(normalized_yaml(&["-"], document), expected);
}

#[track_caller]
fn normalized_yaml(args: &[&str], document: &str) -> String {
    let out = normalize(args, document);
    succeeded(&out);
    let yaml = String::from_utf8(out.stdout).unwrap();
    let input: Value = forge::Syntax::Yaml.read(document.as_bytes()).unwrap();
    let json = normalize(args, &input.to_string());
    succeeded(&json);
    let expected: Value = forge::Syntax::Json.read(&json.stdout).unwrap();
    let actual: Value = forge::Syntax::Yaml.read(yaml.as_bytes()).unwrap();
    assert_eq!(actual, expected, "{yaml}");

    let again = normalize(args, &yaml);
    succeeded(&again);
    assert_eq!(text(&again.stdout), yaml);
    yaml
}

#[test]
fn joining_a_block_group_keeps_the_comment_before_the_next_key() {
    let document = r#"paths:
  /a:
    get:
      x-fern-sdk-group-name:
        - pets
        - cats

      # Query options.
      parameters:
        - name: page
          in: query
          'x-fern-parameter-name': 'page_number' # keep
"#;
    let expected = document
        .replace(
            "x-fern-sdk-group-name:\n        - pets\n        - cats",
            "x-forge-group-name: pets.cats",
        )
        .replace("x-fern-parameter-name", "x-forge-parameter-name");

    assert_eq!(normalized_yaml(&["-"], document), expected);
}

#[test]
fn removing_yaml_extensions_preserves_neighboring_comments_and_blank_lines() {
    let document = r#"paths:
  /a:
    get:
      x-fern-sdk-group-name:
        - old
        - group
      # Native names.
      x-forge-group-name: 'pets'  # keep
      x-fern-sdk-method-name: old

      # Method.
      x-forge-method-name: "list"
      x-forge-skip: false
      x-fern-ignore: true
    post: {responses: {}}
"#;
    let expected = document
        .replace("      x-fern-sdk-group-name:\n        - old\n        - group\n", "")
        .replace("      x-fern-sdk-method-name: old\n", "")
        .replace("      x-fern-ignore: true\n", "");

    assert_eq!(normalized_yaml(&["-"], document), expected);
}

#[test]
fn removing_flow_entries_falls_back_to_the_original_indentation() {
    let document = r#"paths:
  /a:
    get: {x-fern-ignore: true, x-forge-skip: false}
    put: {summary: 'keep', x-fern-ignore: true, x-forge-skip: false}
    post: {x-forge-skip: false, x-fern-ignore: true} # keep
"#;
    let yaml = normalized_yaml(&["-"], document);
    assert!(yaml.contains("    get:\n      x-forge-skip: false"), "{yaml}");
}

#[test]
fn joined_yaml_group_names_stay_strings_even_in_flow_mappings() {
    for names in [
        "['true']",
        "['TRUE']",
        "['Null']",
        "['0x10']",
        "[' abc ']",
        "['null']",
        "['012']",
        "['1', '25']",
        "['a: b']",
        "['a # b']",
        "['a,b']",
        "[]",
    ] {
        let document = format!("paths:\n  /a:\n    get: {{x-fern-sdk-group-name: {names}, responses: {{}}}} # keep\n");
        let yaml = normalized_yaml(&["-"], &document);
        assert!(
            yaml.starts_with("paths:\n  /a:\n    get: {x-forge-group-name: "),
            "{yaml}"
        );
        assert!(yaml.ends_with(", responses: {}} # keep\n"), "{yaml}");
    }
}

#[test]
fn leaving_old_yaml_extensions_inserts_native_keys_with_crlf_and_no_final_newline() {
    let document = "paths:\r\n  /a:\r\n    get:\r\n      x-fern-sdk-group-name: [pets, cats]  # keep";
    let expected = document.replace(
        "      x-fern-sdk-group-name",
        "      x-forge-group-name: pets.cats\r\n      x-fern-sdk-group-name",
    );

    assert_eq!(normalized_yaml(&["--leave-old-extensions", "-"], document), expected);
}

#[test]
fn yaml_fallback_does_not_rewrite_an_anchor_when_only_its_alias_is_an_operation() {
    let document = r#"x-template: &operation
  x-fern-sdk-method-name: list
  responses: {}
paths:
  /a:
    get: *operation
    post:
      x-fern-ignore: true
"#;

    let yaml = normalized_yaml(&["-"], document);
    let value: Value = forge::Syntax::Yaml.read(yaml.as_bytes()).unwrap();
    assert_eq!(value["x-template"]["x-fern-sdk-method-name"], "list");
    assert_eq!(value["paths"]["/a"]["get"]["x-forge-method-name"], "list");
    assert_eq!(value["paths"]["/a"]["post"]["x-forge-skip"], true);
}

#[test]
fn a_yaml_file_is_named_by_its_extension_and_standard_input_by_its_content() {
    let dir = dir("yaml-named");
    let json = dir.join("spec.json");
    fs::write(&json, FERN_YAML).unwrap();

    let json_out = rewrite(&[json.to_str().unwrap()], "");
    let stdin = normalize(&["-"], FERN_YAML);

    let err = failed(&json_out);
    assert!(
        err.contains("spec.json: expected value at line 1 column 1"),
        "a .json file is JSON: {err}"
    );
    succeeded(&stdin);
    assert_eq!(text(&stdin.stdout), NATIVE_YAML);
}

#[test]
fn a_file_with_another_extension_or_none_is_an_error_and_is_left_as_it_is() {
    let dir = dir("unknown-extension");
    for (name, said) in [
        (
            "spec.openapi",
            "spec.openapi: a document is named .yaml, .yml or .json, to say its syntax, not .openapi",
        ),
        (
            "spec",
            "spec: a document is named .yaml, .yml or .json, to say its syntax\n",
        ),
    ] {
        let file = dir.join(name);
        fs::write(&file, FERN_YAML).unwrap();

        let written = rewrite(&[file.to_str().unwrap()], "");
        let printed = normalize(&[file.to_str().unwrap()], "");

        assert!(failed(&written).contains(said), "{name}: {}", text(&written.stderr));
        assert!(failed(&printed).contains(said), "{name}: {}", text(&printed.stderr));
        assert_eq!(fs::read_to_string(&file).unwrap(), FERN_YAML, "{name} is left as it is");
    }
}

#[cfg(unix)]
#[test]
fn the_name_a_file_is_given_by_says_its_syntax_not_the_file_it_links_to() {
    let dir = dir("yaml-link");
    let target = dir.join("spec");
    fs::write(&target, FERN_YAML).unwrap();
    let link = dir.join("spec.yaml");
    std::os::unix::fs::symlink(&target, &link).unwrap();

    let out = rewrite(&[link.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(fs::read_to_string(&target).unwrap(), NATIVE_YAML);
}

#[test]
fn normalized_yaml_is_read_by_forge_as_the_json_is() {
    let out = normalize(&["-"], FERN_YAML);
    succeeded(&out);

    let yaml: Forge = forge::Syntax::Yaml.read(&out.stdout).unwrap();
    let json: Forge = serde_json::from_str(NATIVE).unwrap();
    let names = |forge: &Forge| -> Vec<String> {
        forge
            .groups()
            .flat_map(|group| group.methods())
            .map(|method| {
                format!(
                    "{:?}.{}",
                    method.group().path().map(Name::kebab).collect::<Vec<_>>(),
                    method.name().kebab()
                )
            })
            .collect()
    };
    assert_eq!(names(&yaml), names(&json));
    assert_eq!(names(&yaml), ["[\"a\"].get"]);
}

#[test]
fn a_yaml_file_that_needs_nothing_is_left_as_it_is_with_its_comments() {
    let dir = dir("yaml-native");
    let file = dir.join("spec.yaml");
    let content = format!("# Kept.\n{NATIVE_YAML}");
    fs::write(&file, &content).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");
    let printed = normalize(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(fs::read_to_string(&file).unwrap(), content);
    succeeded(&printed);
    assert_eq!(text(&printed.stdout), content);
}

#[test]
fn check_reads_yaml_and_writes_nothing() {
    let dir = dir("yaml-check");
    let file = dir.join("spec.yaml");
    fs::write(&file, FERN_YAML).unwrap();

    let out = normalize(&["--check", file.to_str().unwrap()], "");

    assert!(
        failed(&out).contains("spec.yaml: would rewrite 2 keys"),
        "{}",
        text(&out.stderr)
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), FERN_YAML);
}

#[test]
fn a_yaml_file_that_is_not_yaml_is_an_error_that_says_where() {
    let dir = dir("yaml-invalid");
    let file = dir.join("spec.yaml");
    let content = "openapi: 3.0.3\npaths:\n  /a: [\n";
    fs::write(&file, content).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(
        err.contains("spec.yaml: unclosed bracket '[' at line 3, column 7"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), content);
}

#[test]
fn a_file_that_is_not_json_is_an_error_whatever_it_is_named() {
    let dir = dir("not-an-object");
    for (name, content) in [
        ("yaml.json", "openapi: 3.0.3\nx-fern-ignore: true\n"),
        ("empty.json", ""),
        ("blank.json", "  \n"),
    ] {
        fs::write(dir.join(name), content).unwrap();
        let file = dir.join(name);

        let out = rewrite(&[file.to_str().unwrap()], "");

        let err = failed(&out);
        assert!(err.contains(name), "{name}: {err}");
        assert!(!err.contains("unchanged"), "{name}: {err}");
        assert_eq!(fs::read_to_string(&file).unwrap(), content, "{name} is left as it is");
    }
}

#[test]
fn the_usage_says_forge_normalize_and_the_help_of_forge_lists_the_command() {
    let help = normalize(&["--help"], "");
    let general = forge(&["--help"], "");

    assert!(
        text(&help.stdout).contains("Usage: forge normalize"),
        "{}",
        text(&help.stdout)
    );
    assert!(text(&help.stdout).contains("--check"), "{}", text(&help.stdout));
    assert!(
        text(&help.stdout).contains("--from <SOURCE>")
            && text(&help.stdout).contains("cloudflare")
            && text(&help.stdout).contains("fern")
            && text(&help.stdout).contains("stainless"),
        "{}",
        text(&help.stdout)
    );
    assert!(
        text(&general.stdout).contains("Commands:") && text(&general.stdout).contains("  normalize  "),
        "{}",
        text(&general.stdout)
    );
    assert!(
        text(&general.stdout).contains("forge [OPTIONS] <COMMAND>"),
        "{}",
        text(&general.stdout)
    );
    let missing = normalize(&[], "");
    assert!(failed(&missing).contains("Usage: forge normalize"));
}

#[cfg(unix)]
#[test]
fn a_link_stays_a_link_and_the_file_it_points_to_is_rewritten() {
    let dir = dir("symlink");
    fs::create_dir_all(dir.join("real")).unwrap();
    fs::create_dir_all(dir.join("links")).unwrap();
    fs::write(dir.join("real/spec.json"), FERN).unwrap();
    std::os::unix::fs::symlink("../real/spec.json", dir.join("links/spec.json")).unwrap();

    let out = rewrite(&[dir.join("links/spec.json").to_str().unwrap()], "");

    succeeded(&out);
    assert!(
        fs::symlink_metadata(dir.join("links/spec.json"))
            .unwrap()
            .file_type()
            .is_symlink(),
        "the link was replaced by a file"
    );
    assert_eq!(fs::read_to_string(dir.join("real/spec.json")).unwrap(), NATIVE);
    assert!(
        text(&out.stderr).contains("links/spec.json: rewrote 2 keys"),
        "{}",
        text(&out.stderr)
    );
}

#[test]
fn a_file_given_more_than_once_is_rewritten_once() {
    let dir = dir("twice");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();
    let again = format!("{}/./spec.json", dir.display());

    for _ in 0..5 {
        fs::write(&file, FERN).unwrap();
        let out = rewrite(&[file.to_str().unwrap(), &again], "");

        succeeded(&out);
        assert!(
            text(&out.stderr).contains("1 file: 1 rewritten"),
            "{}",
            text(&out.stderr)
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), NATIVE);
    }
}

/// Nothing is changed unless `--write` says so.
#[test]
fn one_file_is_printed_rewritten_and_is_not_changed_without_write() {
    let dir = dir("print");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();

    let out = normalize(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(text(&out.stdout), NATIVE);
    assert_eq!(fs::read_to_string(&file).unwrap(), FERN, "the file is as it was");
    assert!(
        text(&out.stderr).contains("spec.json: 2 keys rewritten in the output"),
        "{}",
        text(&out.stderr)
    );
    assert!(!text(&out.stderr).contains("rewrote"), "nothing was written");
}

#[test]
fn a_file_with_nothing_to_rewrite_is_printed_as_it_is() {
    let dir = dir("print-nothing");
    let file = dir.join("spec.json");
    fs::write(&file, NATIVE).unwrap();

    let out = normalize(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(text(&out.stdout), NATIVE);
    assert_eq!(text(&out.stderr), "");
}

#[test]
fn several_files_are_only_rewritten_with_write_or_checked_with_check() {
    let dir = dir("several");
    let (a, b) = (dir.join("a.json"), dir.join("b.json"));
    fs::write(&a, FERN).unwrap();
    fs::write(&b, FERN).unwrap();
    let both = [a.to_str().unwrap(), b.to_str().unwrap()];

    let out = normalize(&both, "");

    let err = failed(&out);
    assert!(err.contains("--write") && err.contains("--check"), "{err}");
    assert_eq!(text(&out.stdout), "", "nothing is printed");
    assert_eq!(fs::read_to_string(&a).unwrap(), FERN);
    assert_eq!(fs::read_to_string(&b).unwrap(), FERN);

    // The same file twice is one file, which is printed.
    succeeded(&normalize(&[both[0], both[0]], ""));
}

#[test]
fn write_and_check_cannot_be_given_together() {
    let dir = dir("write-check");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();

    let out = normalize(&["--write", "--check", file.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(err.contains("--write") && err.contains("--check"), "{err}");
    assert_eq!(fs::read_to_string(&file).unwrap(), FERN);
}

#[test]
fn standard_input_cannot_be_rewritten_in_place() {
    let out = normalize(&["--write", "-"], FERN);

    let err = failed(&out);
    assert!(err.contains("- cannot be given with --write"), "{err}");
    assert_eq!(text(&out.stdout), "");
}

#[test]
fn write_rewrites_each_file_in_place_and_says_so() {
    let dir = dir("write");
    let (a, b) = (dir.join("a.json"), dir.join("b.json"));
    fs::write(&a, FERN).unwrap();
    fs::write(&b, NATIVE).unwrap();

    let out = rewrite(&[a.to_str().unwrap(), b.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(text(&out.stdout), "", "what is written is the files");
    assert_eq!(fs::read_to_string(&a).unwrap(), NATIVE);
    assert!(
        text(&out.stderr).contains("2 files: 1 rewritten, 1 unchanged"),
        "{}",
        text(&out.stderr)
    );
}

#[test]
fn a_folder_is_an_error_that_says_so() {
    let dir = dir("a-folder");
    fs::write(dir.join("a.json"), FERN).unwrap();

    let out = rewrite(&[dir.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(err.contains("is a folder, not a file"), "{err}");
    assert_eq!(
        fs::read_to_string(dir.join("a.json")).unwrap(),
        FERN,
        "nothing in it is rewritten"
    );
}

#[test]
fn a_pattern_is_for_the_shell_and_is_not_expanded() {
    let dir = dir("pattern");
    fs::write(dir.join("a.json"), FERN).unwrap();

    let out = rewrite(&[&format!("{}/*.json", dir.display())], "");

    let err = failed(&out);
    assert!(err.contains("*.json: "), "{err}");
    assert_eq!(fs::read_to_string(dir.join("a.json")).unwrap(), FERN);
}

#[test]
fn a_file_whose_name_has_glob_characters_is_that_file() {
    let dir = dir("brackets");
    let file = dir.join("spec[1].json");
    fs::write(&file, FERN).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(fs::read_to_string(&file).unwrap(), NATIVE);
}

#[cfg(unix)]
#[test]
fn a_read_only_file_is_not_rewritten() {
    use std::os::unix::fs::PermissionsExt;

    let dir = dir("read-only");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");
    let check = normalize(&["--check", file.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(
        err.contains("spec.json: the file is read-only, so it is not rewritten"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), FERN);
    assert!(
        text(&check.stderr).contains("would rewrite 2 keys"),
        "a check only reads: {}",
        text(&check.stderr)
    );
}

#[test]
fn a_byte_order_mark_is_an_error_and_the_file_is_left_as_it_is() {
    let dir = dir("bom");
    let file = dir.join("spec.json");
    let content = format!("\u{feff}{FERN}");
    fs::write(&file, &content).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    let err = failed(&out);
    assert!(err.contains("spec.json: expected value at line 1 column 1"), "{err}");
    assert_eq!(fs::read_to_string(&file).unwrap(), content);
}

#[test]
fn standard_input_is_called_stdin_and_a_failure_on_it_says_so() {
    let out = normalize(&["-"], FERN);
    let broken = normalize(&["-"], "{\"x-fern-ignore\": ");

    assert!(
        text(&out.stderr).starts_with("stdin: 2 keys rewritten in the output"),
        "{}",
        text(&out.stderr)
    );
    assert!(failed(&broken).contains("forge: stdin: "), "{}", text(&broken.stderr));
}

#[test]
fn info_log_level_says_how_many_group_paths_were_joined() {
    let dir = dir("joined");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();

    let out = rewrite(&["--log-level", "info", file.to_str().unwrap()], "");

    assert!(
        text(&out.stderr).contains("  1 group path written as a dotted string"),
        "{}",
        text(&out.stderr)
    );
}

#[cfg(unix)]
#[test]
fn a_hard_link_stays_a_link_to_the_file_that_is_rewritten() {
    let dir = dir("hard-link");
    let (a, b) = (dir.join("a.json"), dir.join("b.json"));
    fs::write(&a, FERN).unwrap();
    fs::hard_link(&a, &b).unwrap();

    succeeded(&rewrite(&[a.to_str().unwrap()], ""));

    assert_eq!(fs::read_to_string(&a).unwrap(), NATIVE);
    assert_eq!(
        fs::read_to_string(&b).unwrap(),
        NATIVE,
        "the other name is the same file, which is rewritten"
    );
}

#[cfg(unix)]
#[test]
fn two_names_of_one_file_are_one_file_and_are_rewritten_once() {
    let dir = dir("hard-links-given");
    let (a, b) = (dir.join("a.json"), dir.join("b.json"));
    fs::write(&a, FERN).unwrap();
    fs::hard_link(&a, &b).unwrap();

    let out = rewrite(&[a.to_str().unwrap(), b.to_str().unwrap()], "");

    succeeded(&out);
    assert!(
        text(&out.stderr).contains("1 file: 1 rewritten"),
        "{}",
        text(&out.stderr)
    );
    assert_eq!(fs::read_to_string(&b).unwrap(), NATIVE);
}

#[cfg(unix)]
#[test]
fn a_file_in_a_folder_that_cannot_be_written_to_is_rewritten_in_place() {
    use std::os::unix::fs::PermissionsExt;

    let dir = dir("read-only-folder");
    let file = dir.join("spec.json");
    fs::write(&file, FERN).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
    // The folder cannot be written to, unless this is run as the owner of
    // everything, which it is not a test of.
    if fs::write(dir.join("probe"), "").is_ok() {
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        return;
    }

    let out = rewrite(&[file.to_str().unwrap()], "");

    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    succeeded(&out);
    assert_eq!(fs::read_to_string(&file).unwrap(), NATIVE);
}

#[test]
fn unsupported_extensions_log_warnings_with_counts_and_are_left_unchanged() {
    let document = r##"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1", "x-fern-sdk-name": "acme"},
  "x-fern-global-headers": [],
  "paths": {
    "x-fern-paths": true,
    "/a": {
      "get": {
        "x-fern-sdk-group-name": ["a"],
        "x-fern-sdk-method-name": "get",
        "x-fern-audiences": ["public"],
        "x-stainless-skip": true,
        "x-forge-params": {"id": {"flag": "id"}},
        "x-stability": "stable",
        "responses": {
          "x-fern-responses": true,
          "200": {
            "description": "ok",
            "content": {"application/json": {"schema": {"$ref": "#/components/schemas/S"}}}
          }
        }
      }
    }
  },
  "components": {
    "securitySchemes": {
      "bearer": {"type": "http", "scheme": "bearer", "x-fern-bearer": {"token": "TOKEN"}}
    },
    "schemas": {
      "S": {
        "type": "object",
        "x-fern-enum": {"A": {"name": "a"}},
        "properties": {
          "a": {"type": "string", "x-fern-enum": {"B": {"name": "b"}}},
          "b": {"type": "string", "x-stainless-skip": ["terraform"]},
          "c": {"type": "string", "x-stainless-skip": true},
          "x-fern-field": {"type": "string"}
        }
      }
    }
  }
}"##;

    let out = normalize(&["-"], document);

    succeeded(&out);
    let err = text(&out.stderr);
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-audiences (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-bearer (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-enum (2 occurrences), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-global-headers (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-paths (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-responses (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-sdk-name (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-stainless-skip (2 occurrences), left unchanged"),
        "{err}"
    );
    for allowed in [
        "x-forge-params",
        "x-stability",
        "x-fern-field",
        "x-fern-sdk-method-name",
    ] {
        assert!(!err.contains(allowed), "{allowed} should not warn: {err}");
    }

    let value: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        value["paths"]["/a"]["get"]["x-fern-audiences"],
        serde_json::json!(["public"])
    );
    assert_eq!(value["paths"]["/a"]["get"]["x-stainless-skip"], true);
    assert_eq!(
        value["components"]["schemas"]["S"]["properties"]["b"]["x-stainless-skip"],
        serde_json::json!(["terraform"])
    );
    assert_eq!(
        value["components"]["schemas"]["S"]["properties"]["c"]["x-forge-skip"],
        true
    );
}

#[test]
fn misplaced_supported_extensions_warn_and_are_left_unchanged() {
    let document = r#"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1"},
  "paths": {
    "/a": {
      "get": {
        "x-forge-method-name": "get",
        "x-sensitive": true,
        "responses": {"204": {"description": "ok"}}
      }
    }
  },
  "components": {
    "schemas": {
      "S": {"type": "string", "x-fern-sdk-method-name": "wrong"}
    }
  }
}"#;

    let out = normalize(&["-"], document);

    succeeded(&out);
    let err = text(&out.stderr);
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-sdk-method-name (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(
        err.contains("warn: stdin: unsupported extension x-sensitive (1 occurrence), left unchanged"),
        "{err}"
    );
    assert_eq!(text(&out.stdout), document);
}

#[test]
fn from_warns_only_about_selected_sources_and_log_level_error_silences_warnings() {
    let document = r#"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1"},
  "paths": {
    "/a": {
      "get": {
        "x-forge-method-name": "get",
        "x-fern-audiences": ["public"],
        "x-stainless-deprecation-message": "use v2",
        "responses": {"204": {"description": "ok"}}
      }
    }
  }
}"#;

    let fern_only = normalize(&["--from", "fern", "-"], document);
    succeeded(&fern_only);
    let err = text(&fern_only.stderr);
    assert!(err.contains("x-fern-audiences"), "{err}");
    assert!(!err.contains("x-stainless-deprecation-message"), "{err}");

    let quiet = normalize(&["--log-level", "error", "-"], document);
    succeeded(&quiet);
    assert_eq!(text(&quiet.stderr), "");
}

#[test]
fn check_succeeds_when_only_unsupported_extensions_are_present() {
    let document = r#"{
  "openapi": "3.0.3",
  "info": {"title": "t", "version": "1"},
  "paths": {
    "/a": {
      "get": {
        "x-forge-method-name": "get",
        "x-fern-audiences": ["public"],
        "responses": {"204": {"description": "ok"}}
      }
    }
  }
}"#;

    let out = normalize(&["--check", "-"], document);

    succeeded(&out);
    let err = text(&out.stderr);
    assert!(
        err.contains("warn: stdin: unsupported extension x-fern-audiences (1 occurrence), left unchanged"),
        "{err}"
    );
}

#[test]
fn write_leaves_file_unchanged_and_still_warns_when_only_unsupported_extensions_are_present() {
    let dir = dir("unsupported-unchanged");
    let file = dir.join("spec.json");
    let written = format!("{NATIVE}\n").replace(
        r#""x-forge-method-name":"get""#,
        r#""x-forge-method-name":"get","x-fern-audiences":["public"]"#,
    );
    fs::write(&file, &written).unwrap();

    let out = rewrite(&[file.to_str().unwrap()], "");

    succeeded(&out);
    assert_eq!(fs::read_to_string(&file).unwrap(), written);
    let err = text(&out.stderr);
    assert!(
        err.contains("unsupported extension x-fern-audiences (1 occurrence), left unchanged"),
        "{err}"
    );
    assert!(err.contains("1 file: 0 rewritten, 1 unchanged"), "{err}");
}
