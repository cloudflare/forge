use std::collections::BTreeSet;

use forge::{Content, Forge, Json, Object, Type};

use crate::common::{
    field, method, model, object, parse, parse_err, responding_with, responding_with_schemas, response_type,
};

/// Returns a document with one method, `a.get`, whose operation also has
/// `fields`, which end with a comma.
fn operation_with(fields: &str) -> String {
    format!(
        r#"{{
          "openapi": "3.0.3",
          "info": {{"title": "t", "version": "1"}},
          "paths": {{
            "/a": {{
              "get": {{
                {fields}
                "x-forge-group-name": "a",
                "x-forge-method-name": "get",
                "responses": {{"204": {{"description": "ok"}}}}
              }}
            }}
          }}
        }}"#
    )
}

/// Returns the names of the extensions of the method at `path`, in order.
fn names<'f>(forge: &'f Forge, path: &str) -> Vec<&'f str> {
    names_of(method(forge, path).extensions())
}

/// Returns the names of `extensions`, in order.
fn names_of<'f>(extensions: impl Iterator<Item = (&'f str, &'f Json)>) -> Vec<&'f str> {
    extensions.map(|(name, _)| name).collect()
}

/// Returns `extensions`, whose values must be strings, in order.
#[track_caller]
fn strings<'f>(extensions: impl Iterator<Item = (&'f str, &'f Json)>) -> Vec<(&'f str, &'f str)> {
    extensions
        .map(|(name, value)| match value.as_str() {
            Some(value) => (name, value),
            None => panic!("extension {name} is {value:?}, not a string"),
        })
        .collect()
}

#[test]
fn extensions_are_kept_in_the_order_they_are_written() {
    let forge = parse(&operation_with(
        r#""x-b": {"k": [1, 2.5, null]}, "summary": "s", "x-a": true, "x-c": null, "x-d": -3,"#,
    ));

    let get = method(&forge, "a.get");
    let extensions: Vec<(&str, &Json)> = get.extensions().collect();
    let object = Json::Object(vec![(
        "k".into(),
        Json::Array(vec![Json::Number(1.0), Json::Number(2.5), Json::Null]),
    )]);
    assert_eq!(
        extensions,
        [
            ("x-b", &object),
            ("x-a", &Json::Bool(true)),
            ("x-c", &Json::Null),
            ("x-d", &Json::Number(-3.0)),
        ]
    );
    assert_eq!(get.extensions().len(), 4);
}

#[test]
fn extension_is_found_by_name() {
    let forge = parse(&operation_with(
        r#""x-forge-params": {"zone": {"flag": "z", "positional": false}, "page": {}},"#,
    ));

    let params = method(&forge, "a.get").extension("x-forge-params").unwrap();
    let names: Vec<&str> = params.as_object().unwrap().iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(names, ["zone", "page"]);
    let zone = params.get("zone").unwrap();
    assert_eq!(zone.get("flag").and_then(Json::as_str), Some("z"));
    assert_eq!(zone.get("positional").and_then(Json::as_bool), Some(false));
}

#[test]
fn missing_extension_is_none() {
    let forge = parse(&operation_with(r#""x-a": 1,"#));

    assert_eq!(method(&forge, "a.get").extension("x-b"), None);
}

#[test]
fn method_without_extensions_has_none() {
    let forge = parse(&operation_with(""));

    let get = method(&forge, "a.get");
    assert_eq!(get.extensions().len(), 0);
    assert_eq!(get.extension("x-forge-method-name"), None);
}

#[test]
fn keys_that_are_not_extensions_are_not_kept() {
    let forge = parse(&operation_with(
        r#""operationId": "getA", "tags": ["a"], "X-a": 1, "x-b": 2,"#,
    ));

    assert_eq!(names(&forge, "a.get"), ["x-b"]);
}

#[test]
fn extensions_forge_reads_are_not_kept() {
    let forge = parse(&operation_with(r#""x-forge-skip": false, "x-a": 1,"#));

    let get = method(&forge, "a.get");
    assert_eq!(names(&forge, "a.get"), ["x-a"]);
    assert_eq!(get.extension("x-forge-group-name"), None);
    assert_eq!(get.extension("x-forge-skip"), None);
}

#[test]
fn vendor_extensions_are_not_parser_fallbacks() {
    let forge = parse(&operation_with(
        r#""x-fern-sdk-group-name": "other", "x-fern-sdk-method-name": "other",
          "x-fern-ignore": true, "x-fern-availability": "beta","#,
    ));

    let get = method(&forge, "a.get");
    assert_eq!(get.availability(), None);
    assert_eq!(
        names(&forge, "a.get"),
        [
            "x-fern-sdk-group-name",
            "x-fern-sdk-method-name",
            "x-fern-ignore",
            "x-fern-availability"
        ]
    );
}

#[test]
fn availability_hidden_and_confirmation_are_not_kept() {
    let forge = parse(&operation_with(
        r#""x-a": 1, "x-forge-availability": "beta", "x-forge-hidden": true,
          "x-forge-require-confirmation": "Sure?", "x-b": 2,"#,
    ));

    let get = method(&forge, "a.get");
    assert_eq!(names(&forge, "a.get"), ["x-a", "x-b"]);
    assert_eq!(get.extension("x-forge-availability"), None);
    assert_eq!(get.extension("x-forge-hidden"), None);
    assert_eq!(get.extension("x-forge-require-confirmation"), None);
}

#[test]
fn extensions_forge_reads_are_still_read() {
    let forge = parse(
        r#"{
          "openapi": "3.0.3",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "get": {
                "x-forge-group-name": ["a", "b"],
                "x-forge-method-name": "list",
                "x-a": 1,
                "responses": {"204": {"description": "ok"}}
              },
              "post": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "create",
                "x-forge-skip": true,
                "x-a": 1,
                "responses": {"204": {"description": "ok"}}
              }
            }
          }
        }"#,
    );

    assert_eq!(names(&forge, "a.b.list"), ["x-a"]);
    assert_eq!(forge.groups().flat_map(|group| group.methods()).count(), 1);
}

#[test]
fn repeated_extension_has_the_last_value_in_the_place_of_the_first() {
    let forge = parse(&operation_with(r#""x-a": 1, "x-b": 2, "x-a": {"c": 3},"#));

    let get = method(&forge, "a.get");
    assert_eq!(names(&forge, "a.get"), ["x-a", "x-b"]);
    assert_eq!(get.extension("x-a").and_then(|a| a.get("c")), Some(&Json::Number(3.0)));
}

#[test]
fn repeated_extension_forge_reads_is_still_an_error() {
    let err = parse_err(&operation_with(r#""x-forge-skip": false, "x-forge-skip": false,"#));

    assert!(err.contains("duplicate field `x-forge-skip`"), "{err}");
}

#[test]
fn each_method_keeps_its_own_extensions() {
    let forge = parse(
        r#"{
          "openapi": "3.0.3",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "get": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "get",
                "x-a": "get",
                "responses": {"204": {"description": "ok"}}
              }
            },
            "/b": {
              "get": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "list",
                "responses": {"204": {"description": "ok"}}
              }
            },
            "/c": {
              "post": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "create",
                "x-a": "create",
                "x-b": [],
                "responses": {"204": {"description": "ok"}}
              }
            }
          }
        }"#,
    );

    let a = |path| method(&forge, path).extension("x-a").and_then(Json::as_str);
    assert_eq!(a("a.get"), Some("get"));
    assert_eq!(a("a.list"), None);
    assert_eq!(a("a.create"), Some("create"));
    assert_eq!(names(&forge, "a.get"), ["x-a"]);
    assert_eq!(names(&forge, "a.create"), ["x-a", "x-b"]);
}

#[test]
fn extensions_outside_the_operation_are_not_the_methods() {
    let forge = parse(
        r#"{
          "openapi": "3.0.3",
          "info": {"title": "t", "version": "1"},
          "x-root": 1,
          "paths": {
            "/a": {
              "x-path-item": 1,
              "get": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "get",
                "parameters": [
                  {
                    "name": "q",
                    "in": "query",
                    "x-parameter": 1,
                    "schema": {"type": "string", "x-schema": 1}
                  }
                ],
                "responses": {"204": {"description": "ok", "x-response": 1}}
              }
            }
          }
        }"#,
    );

    let get = method(&forge, "a.get");
    assert_eq!(get.extensions().len(), 0);
    assert_eq!(names_of(forge.extensions()), ["x-root"]);
    let q = field(object(get.request().unwrap()), "q");
    assert_eq!(names_of(q.extensions()), ["x-parameter", "x-schema"]);
    assert_eq!(names_of(get.responses().next().unwrap().extensions()), ["x-response"]);
}

#[test]
fn operation_of_a_referenced_path_item_keeps_its_extensions() {
    let forge = parse(
        r##"{
          "openapi": "3.1.0",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "$ref": "#/components/pathItems/A"
            },
            "/b": {
              "get": {
                "x-forge-group-name": "b",
                "x-forge-method-name": "get",
                "x-b": 2,
                "responses": {"204": {"description": "ok"}}
              }
            }
          },
          "components": {
            "pathItems": {
              "A": {
                "get": {
                  "x-forge-group-name": "a",
                  "x-forge-method-name": "get",
                  "x-a": 1,
                  "responses": {"204": {"description": "ok"}}
                }
              }
            }
          }
        }"##,
    );

    assert_eq!(names(&forge, "a.get"), ["x-a"]);
    assert_eq!(names(&forge, "b.get"), ["x-b"]);
}

#[test]
fn document_has_the_extensions_of_the_openapi_object_then_of_the_info_object() {
    let forge = parse(
        r#"{
          "openapi": "3.0.3",
          "x-a": "root",
          "info": {"title": "t", "version": "1", "x-b": "info", "x-a": "info"},
          "x-forge-commands": {},
          "paths": {}
        }"#,
    );

    assert_eq!(
        strings(forge.extensions()),
        [("x-a", "root"), ("x-b", "info"), ("x-a", "info")]
    );
    assert_eq!(forge.extension("x-a").and_then(Json::as_str), Some("root"));
    assert_eq!(forge.extension("x-forge-commands"), None);
}

#[test]
fn parameter_field_has_the_parameters_extensions_then_its_schemas() {
    let forge = parse(
        r##"{
          "openapi": "3.0.3",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "get": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "get",
                "parameters": [
                  {
                    "name": "q",
                    "in": "query",
                    "x-forge-parameter-name": "query",
                    "x-param": "q",
                    "schema": {"type": "string", "x-schema": "q", "x-param": "schema"}
                  },
                  {"$ref": "#/components/parameters/P"},
                  {"name": "X-H", "in": "header", "x-param": "h", "schema": {"type": "string"}}
                ],
                "responses": {"204": {"description": "ok"}}
              }
            }
          },
          "components": {
            "parameters": {
              "P": {"name": "p", "in": "query", "x-param": "p", "schema": {"$ref": "#/components/schemas/S"}}
            },
            "schemas": {
              "S": {"type": "string", "x-s": "s"}
            }
          }
        }"##,
    );

    let get = method(&forge, "a.get");
    let request = object(get.request().unwrap());
    let q = field(request, "q");
    assert_eq!(
        strings(q.extensions()),
        [("x-param", "q"), ("x-schema", "q"), ("x-param", "schema")]
    );
    assert_eq!(q.extension("x-param").and_then(Json::as_str), Some("q"));
    // The schema is a model's, which keeps its own.
    assert_eq!(strings(field(request, "p").extensions()), [("x-param", "p")]);
    assert_eq!(strings(model(&forge, "S").extensions()), [("x-s", "s")]);
    assert_eq!(
        strings(field(get.headers().unwrap(), "X-H").extensions()),
        [("x-param", "h")]
    );
}

#[test]
fn property_field_has_its_schemas_extensions_but_those_forge_reads() {
    let forge = parse(&responding_with_schemas(
        r##"{"$ref": "#/components/schemas/A"}"##,
        r##"{
          "A": {
            "type": "object",
            "x-forge-model-name": "Thing",
            "x-a": "A",
            "properties": {
              "s": {
                "type": "string",
                "x-forge-sensitive": true,
                "x-forge-property-name": "secret",
                "x-a": "s"
              },
              "r": {"$ref": "#/components/schemas/B", "x-a": "next to the $ref"}
            }
          },
          "B": {"type": "string", "x-a": "B"}
        }"##,
    ));

    let a = model(&forge, "A");
    assert_eq!(strings(a.extensions()), [("x-a", "A")]);
    let fields = object(a.ty());
    assert_eq!(strings(field(fields, "s").extensions()), [("x-a", "s")]);
    // In OpenAPI 3.0 too, although the keywords next to a `$ref` are
    // ignored. The model's own are the model's.
    assert_eq!(strings(field(fields, "r").extensions()), [("x-a", "next to the $ref")]);
    assert_eq!(strings(model(&forge, "B").extensions()), [("x-a", "B")]);
}

#[test]
fn field_has_the_extensions_of_every_schema_read_in_place_nearest_first() {
    let forge = parse(&responding_with_schemas(
        r##"{"$ref": "#/components/schemas/A"}"##,
        r##"{
          "A": {
            "type": "object",
            "properties": {
              "all": {
                "x-a": "all",
                "allOf": [
                  {"$ref": "#/components/schemas/Named"},
                  {"type": "object", "x-a": "shapeless member"},
                  {"properties": {"inner": {"type": "string", "x-a": "inner"}}, "x-b": "member"}
                ]
              },
              "any": {
                "anyOf": [
                  {"type": "string", "x-a": "string"},
                  {"type": "array", "items": {"type": "string", "x-a": "items"}}
                ]
              },
              "map": {
                "type": "object",
                "additionalProperties": {"type": "string", "x-a": "extra"},
                "x-a": "map"
              },
              "local": {"$ref": "#/components/schemas/Named/properties/n"}
            }
          },
          "Named": {"type": "object", "x-a": "named", "properties": {"n": {"type": "string", "x-a": "n"}}}
        }"##,
    ));

    let fields = object(model(&forge, "A").ty());
    let all = field(fields, "all");
    assert_eq!(
        strings(all.extensions()),
        [("x-a", "all"), ("x-a", "shapeless member"), ("x-b", "member")]
    );
    assert_eq!(all.extension("x-a").and_then(Json::as_str), Some("all"));
    assert_eq!(
        strings(field(fields, "any").extensions()),
        [("x-a", "string"), ("x-a", "items")]
    );
    assert_eq!(
        strings(field(fields, "map").extensions()),
        [("x-a", "map"), ("x-a", "extra")]
    );
    // A `$ref` to a property is written in place.
    assert_eq!(strings(field(fields, "local").extensions()), [("x-a", "n")]);
    assert_eq!(strings(model(&forge, "Named").extensions()), [("x-a", "named")]);
}

#[test]
fn properties_inside_a_field_keep_their_own_extensions() {
    let forge = parse(&responding_with_schemas(
        r##"{"$ref": "#/components/schemas/A"}"##,
        r##"{
          "A": {
            "type": "object",
            "properties": {
              "outer": {
                "type": "object",
                "x-a": "outer",
                "properties": {"inner": {"type": "string", "x-a": "inner"}}
              }
            }
          }
        }"##,
    ));

    let a = model(&forge, "A");
    assert_eq!(a.extensions().len(), 0);
    let outer = field(object(a.ty()), "outer");
    assert_eq!(strings(outer.extensions()), [("x-a", "outer")]);
    assert_eq!(
        strings(field(object(outer.ty()), "inner").extensions()),
        [("x-a", "inner")]
    );
}

#[test]
fn model_written_in_place_adds_its_extensions_where_it_is_written() {
    let forge = parse(&responding_with_schemas(
        r##"{"$ref": "#/components/schemas/Child"}"##,
        r##"{
          "Child": {"allOf": [{"$ref": "#/components/schemas/Base"}], "required": ["id"], "x-a": "child"},
          "Base": {"type": "object", "x-a": "base", "properties": {"id": {"type": "string"}}}
        }"##,
    ));

    // `Child` makes `id` required, so `Base` is copied into it.
    assert!(field(object(model(&forge, "Child").ty()), "id").is_required());
    assert_eq!(
        strings(model(&forge, "Child").extensions()),
        [("x-a", "child"), ("x-a", "base")]
    );
    assert_eq!(strings(model(&forge, "Base").extensions()), [("x-a", "base")]);
}

#[test]
fn schema_read_more_than_once_adds_its_extensions_once() {
    // From 3.1, a `$ref` with properties next to it is an intersection of
    // the model and the rest of the same schema.
    let forge = parse(
        r##"{
          "openapi": "3.1.0",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "get": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "get",
                "responses": {"200": {
                  "description": "ok",
                  "content": {"application/json": {"schema": {
                    "$ref": "#/components/schemas/A",
                    "properties": {"b": {"type": "string"}},
                    "x-a": "once"
                  }}}
                }}
              }
            }
          },
          "components": {
            "schemas": {
              "A": {"type": "object", "properties": {"a": {"type": "string"}}}
            }
          }
        }"##,
    );

    let ok = method(&forge, "a.get").responses().next().unwrap();
    assert!(matches!(ok.json().unwrap().ty(), Type::Intersection(_)));
    assert_eq!(strings(ok.json().unwrap().extensions()), [("x-a", "once")]);
}

#[test]
fn body_response_and_content_have_their_own_extensions() {
    let forge = parse(
        r##"{
          "openapi": "3.0.3",
          "info": {"title": "t", "version": "1"},
          "paths": {
            "/a": {
              "post": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "create",
                "requestBody": {
                  "x-a": "body",
                  "content": {"application/json": {
                    "x-a": "request",
                    "schema": {"type": "object", "x-b": "request"}
                  }}
                },
                "responses": {
                  "200": {
                    "description": "ok",
                    "x-a": "response",
                    "content": {"application/json": {"x-a": "ok", "schema": {"$ref": "#/components/schemas/A"}}}
                  }
                }
              }
            },
            "/b": {
              "post": {
                "x-forge-group-name": "b",
                "x-forge-method-name": "create",
                "requestBody": {"$ref": "#/components/requestBodies/B"},
                "responses": {"204": {"description": "ok"}}
              }
            }
          },
          "components": {
            "requestBodies": {
              "B": {"x-a": "B", "content": {"application/json": {"schema": {"type": "string"}}}}
            },
            "schemas": {
              "A": {"type": "object", "x-a": "A"}
            }
          }
        }"##,
    );

    let create = method(&forge, "a.create");
    let body = create.body().unwrap();
    assert_eq!(strings(body.extensions()), [("x-a", "body")]);
    assert_eq!(body.extension("x-a").and_then(Json::as_str), Some("body"));
    assert_eq!(
        strings(body.json().unwrap().extensions()),
        [("x-a", "request"), ("x-b", "request")]
    );
    let ok = create.responses().next().unwrap();
    assert_eq!(strings(ok.extensions()), [("x-a", "response")]);
    // The schema is a model, which keeps its own.
    assert_eq!(strings(ok.json().unwrap().extensions()), [("x-a", "ok")]);
    assert_eq!(strings(model(&forge, "A").extensions()), [("x-a", "A")]);
    let b = method(&forge, "b.create").body().unwrap();
    assert_eq!(strings(b.extensions()), [("x-a", "B")]);
}

#[test]
fn handles_without_extensions_have_none() {
    let forge = parse(&responding_with(
        r#"{"type": "object", "properties": {"a": {"type": "string"}}}"#,
    ));

    assert_eq!(forge.extensions().len(), 0);
    let ok = method(&forge, "a.get").responses().next().unwrap();
    assert_eq!(ok.extensions().len(), 0);
    assert_eq!(ok.json().unwrap().extensions().len(), 0);
    let a = field(object(response_type(&forge, "a.get")), "a");
    assert_eq!(a.extensions().len(), 0);
    assert_eq!(a.extension("x-a"), None);
}

/// Adds to `values` the value of every extension of `ty` and the types
/// inside it, stopping at models, which [`every_extension`] reads.
fn type_extensions(ty: Type<'_>, values: &mut BTreeSet<String>) {
    match ty {
        Type::Object(object) => object_extensions(object, values),
        Type::Array(array) => type_extensions(array.elem(), values),
        Type::Union(union) => union.members().for_each(|member| type_extensions(member, values)),
        Type::Intersection(intersection) => intersection
            .members()
            .for_each(|member| type_extensions(member, values)),
        Type::Scalar(_) | Type::Enum(_) | Type::Model(_) => {}
    }
}

fn object_extensions(object: Object<'_>, values: &mut BTreeSet<String>) {
    for field in object.fields() {
        add(field.extensions(), values);
        type_extensions(field.ty(), values);
    }
    if let Some(extra) = object.extra() {
        type_extensions(extra, values);
    }
}

fn add<'f>(extensions: impl Iterator<Item = (&'f str, &'f Json)>, values: &mut BTreeSet<String>) {
    values.extend(extensions.filter_map(|(_, value)| value.as_str().map(str::to_owned)));
}

/// Returns the value of every extension every handle of `forge` has.
fn every_extension(forge: &Forge) -> BTreeSet<String> {
    let mut values = BTreeSet::new();
    add(forge.extensions(), &mut values);
    for group in forge.groups() {
        for model in group.models() {
            add(model.extensions(), &mut values);
            type_extensions(model.ty(), &mut values);
        }
        for method in group.methods() {
            add(method.extensions(), &mut values);
            if let Some(request) = method.request() {
                type_extensions(request, &mut values);
            }
            if let Some(headers) = method.headers() {
                object_extensions(headers, &mut values);
            }
            if let Some(body) = method.body() {
                add(body.extensions(), &mut values);
                content_extensions(body.contents(), &mut values);
            }
            for response in method.responses().chain(method.errors()) {
                add(response.extensions(), &mut values);
                content_extensions(response.contents(), &mut values);
            }
        }
    }
    values
}

fn content_extensions<'f>(contents: impl Iterator<Item = Content<'f>>, values: &mut BTreeSet<String>) {
    for content in contents {
        add(content.extensions(), values);
        type_extensions(content.ty(), values);
    }
}

#[test]
fn every_extension_of_what_forge_reads_is_kept_somewhere() {
    let forge = parse(
        r##"{
          "openapi": "3.0.3",
          "x-1": "1",
          "info": {"title": "t", "version": "1", "x-2": "2"},
          "servers": [{"url": "https://example.com", "x-no": "server"}],
          "tags": [{"name": "a", "x-no": "tag"}],
          "paths": {
            "/a/{id}": {
              "x-no": "path item",
              "parameters": [
                {"name": "id", "in": "path", "required": true, "x-3": "3", "schema": {"type": "string", "x-4": "4"}}
              ],
              "post": {
                "x-forge-group-name": "a",
                "x-forge-method-name": "create",
                "x-5": "5",
                "parameters": [{"name": "X-H", "in": "header", "x-6": "6", "schema": {"type": "string"}}],
                "requestBody": {
                  "x-7": "7",
                  "content": {"application/json": {"x-8": "8", "schema": {"$ref": "#/components/schemas/A"}}}
                },
                "responses": {
                  "200": {
                    "description": "ok",
                    "x-9": "9",
                    "headers": {"X-R": {"schema": {"type": "string"}, "x-no": "response header"}},
                    "content": {"application/json": {"x-10": "10", "schema": {
                      "type": "array",
                      "items": {"allOf": [
                        {"$ref": "#/components/schemas/A"},
                        {"type": "object", "x-11": "11"}
                      ]}
                    }}}
                  },
                  "default": {"$ref": "#/components/responses/Error"}
                }
              }
            }
          },
          "components": {
            "responses": {
              "Error": {
                "description": "error",
                "x-12": "12",
                "content": {"application/json": {"schema": {"type": "string"}}}
              }
            },
            "schemas": {
              "A": {
                "type": "object",
                "x-13": "13",
                "properties": {
                  "b": {
                    "oneOf": [{"type": "string", "x-14": "14"}, {"$ref": "#/components/schemas/B"}],
                    "x-15": "15"
                  },
                  "skipped": {"type": "string", "x-forge-skip": true, "x-no": "skipped property"}
                },
                "additionalProperties": {"type": "integer", "x-16": "16"}
              },
              "B": {"type": "object", "x-17": "17", "properties": {"c": {"type": "string", "x-18": "18"}}},
              "Unused": {"type": "string", "x-no": "unused schema"}
            }
          }
        }"##,
    );

    let expected: BTreeSet<String> = (1..=18).map(|n| n.to_string()).collect();
    assert_eq!(every_extension(&forge), expected);
}
