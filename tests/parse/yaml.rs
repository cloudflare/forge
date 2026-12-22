use forge::{EnumValue, Forge, Syntax};

use crate::common::{field, model, object, parse, parse_err, values};

/// Writes out everything forge's public API gives.
#[path = "../wasm/dump.rs"]
mod dump;

/// A document written as YAML is usually written: with response codes,
/// strings and numbers plain, descriptions in blocks, a schema used twice
/// through an anchor, and comments.
const YAML: &str = r##"# The pet store.
openapi: 3.1.0
info:
  title: Pets
  version: 2.0.1
  description: |
    A pet store.
    It sells pets.
servers:
  - url: https://api.example.com/v1
paths:
  /pets:
    get:
      operationId: pets.list
      summary: Lists pets.
      parameters:
        - name: limit
          in: query
          schema: &count {type: integer, minimum: 0}
        - name: offset
          in: query
          schema: *count
      responses:
        200:
          description: ok
          content:
            application/json:
              schema:
                type: array
                items: {$ref: "#/components/schemas/Pet"}
    post:
      operationId: pets.create
      deprecated: true
      x-forge-availability: beta
      x-mode: off
      requestBody:
        content:
          application/json:
            schema: {$ref: "#/components/schemas/Pet"}
      responses:
        201:
          description: >
            The pet
            that was made.
components:
  schemas:
    Pet:
      type: object
      required: [name, mode]
      properties:
        name: {type: string, maxLength: 64}
        mode:
          type: string
          enum: [on, off, yes, no]
          default: off
        weight: {type: number, format: double, example: 2.5}
"##;

/// [`YAML`], written as JSON.
const JSON: &str = r##"{
  "openapi": "3.1.0",
  "info": {
    "title": "Pets",
    "version": "2.0.1",
    "description": "A pet store.\nIt sells pets.\n"
  },
  "servers": [{"url": "https://api.example.com/v1"}],
  "paths": {
    "/pets": {
      "get": {
        "operationId": "pets.list",
        "summary": "Lists pets.",
        "parameters": [
          {"name": "limit", "in": "query", "schema": {"type": "integer", "minimum": 0}},
          {"name": "offset", "in": "query", "schema": {"type": "integer", "minimum": 0}}
        ],
        "responses": {"200": {
          "description": "ok",
          "content": {"application/json": {"schema": {"type": "array", "items": {"$ref": "#/components/schemas/Pet"}}}}
        }}
      },
      "post": {
        "operationId": "pets.create",
        "deprecated": true,
        "x-forge-availability": "beta",
        "x-mode": "off",
        "requestBody": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Pet"}}}},
        "responses": {"201": {"description": "The pet that was made.\n"}}
      }
    }
  },
  "components": {
    "schemas": {
      "Pet": {
        "type": "object",
        "required": ["name", "mode"],
        "properties": {
          "name": {"type": "string", "maxLength": 64},
          "mode": {"type": "string", "enum": ["on", "off", "yes", "no"], "default": "off"},
          "weight": {"type": "number", "format": "double", "example": 2.5}
        }
      }
    }
  }
}"##;

#[track_caller]
fn yaml(document: &str) -> Forge {
    match Syntax::Yaml.read(document.as_bytes()) {
        Ok(forge) => forge,
        Err(err) => panic!("parse: {err}"),
    }
}

#[track_caller]
fn yaml_err(document: &str) -> String {
    match Syntax::Yaml.read::<Forge>(document.as_bytes()) {
        Ok(_) => panic!("parse: want an error, got a Forge"),
        Err(err) => err.to_string(),
    }
}

#[test]
fn a_yaml_document_reads_as_the_same_document_in_json() {
    let yaml = dump::dump(&yaml(YAML));
    let json = dump::dump(&parse(JSON));

    assert_eq!(yaml, json);
}

#[test]
fn yes_no_on_and_off_are_strings() {
    let forge = yaml(YAML);

    let mode = field(object(model(&forge, "Pet").ty()), "mode");
    assert_eq!(values(mode.ty()), ["on", "off", "yes", "no"].map(EnumValue::String));
}

#[test]
fn a_document_is_json_or_yaml_by_how_it_starts() {
    assert_eq!(Syntax::of(JSON.as_bytes()), Syntax::Json);
    assert_eq!(Syntax::of(YAML.as_bytes()), Syntax::Yaml);
}

#[test]
fn a_value_of_the_wrong_type_says_its_line_and_column() {
    let err = yaml_err(&YAML.replace("deprecated: true", "deprecated: \"yes\""));

    assert_eq!(
        err,
        "invalid boolean (strict mode expects true/false) at line 33, column 19"
    );
}

#[test]
fn linking_errors_are_the_same_as_in_json() {
    let broken = |document: &str| document.replace("pets.create", "pets.list");

    assert_eq!(yaml_err(&broken(YAML)), parse_err(&broken(JSON)));
}
