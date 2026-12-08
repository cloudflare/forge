use std::sync::Mutex;

use forge_web_wasm::{
    arena::{ARENA_MAGIC, DiffStatus},
    forge_extract_baseline_for_patch, forge_extract_node, forge_load_baseline, forge_nodes_len, forge_result_len,
    forge_result_ptr, forge_run_with_patch, forge_text_len, forge_text_ptr,
    plugins::{PLUGIN_CAPNWEB, PLUGIN_CUSTOM_JS, PLUGIN_INSPECTOR, PLUGIN_TS},
};

static ENGINE_TEST_LOCK: Mutex<()> = Mutex::new(());

const SAMPLE_BASELINE: &str = r##"{
  "openapi": "3.0.3",
  "info": { "title": "Petstore API", "version": "1.0.0" },
  "servers": [{ "url": "https://api.example.com/v1" }],
  "x-forge-commands": {
    "pets": { "description": "Pet commands" },
    "orders": { "description": "Order commands" }
  },
  "paths": {
    "/pets": {
      "get": {
        "operationId": "pets_list",
        "x-forge-group-name": ["pets"],
        "x-forge-method-name": "list",
        "summary": "List pets",
        "parameters": [
          { "name": "limit", "in": "query", "required": false, "schema": { "type": "integer" } }
        ],
        "responses": {
          "200": {
            "description": "Pet list response",
            "content": {
              "application/json": {
                "schema": { "$ref": "#/components/schemas/PetCollection" }
              }
            }
          }
        }
      }
    },
    "/orders/{order_id}": {
      "get": {
        "operationId": "orders_get",
        "x-forge-group-name": ["orders"],
        "x-forge-method-name": "get",
        "summary": "Get order details",
        "parameters": [
          { "name": "order_id", "in": "path", "required": true, "schema": { "type": "string" } }
        ],
        "responses": {
          "200": {
            "description": "Order response",
            "content": {
              "application/json": {
                "schema": { "$ref": "#/components/schemas/Order" }
              }
            }
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "PetCollection": {
        "type": "object",
        "required": ["items"],
        "properties": {
          "items": {
            "type": "array",
            "items": { "$ref": "#/components/schemas/Pet" }
          }
        }
      },
      "Pet": {
        "type": "object",
        "required": ["id"],
        "properties": {
          "id": { "type": "string" },
          "name": { "type": "string" }
        }
      },
      "Order": {
        "type": "object",
        "required": ["id", "status"],
        "properties": {
          "id": { "type": "string" },
          "status": { "type": "string" }
        }
      }
    }
  }
}"##;

#[test]
fn test_baseline_load_and_replacement_node_patch_and_diff() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let ok = unsafe { forge_load_baseline(SAMPLE_BASELINE.as_ptr(), SAMPLE_BASELINE.len(), PLUGIN_TS, 5) };
    assert_eq!(ok, 1);
    assert!(forge_result_len() > 188);
    assert!(forge_nodes_len() > 32);

    // Verify magic header in flat arena
    let arena_slice = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let header_magic = u32::from_le_bytes(arena_slice[0..4].try_into().unwrap());
    assert_eq!(header_magic, ARENA_MAGIC);

    // Verify extracting a schema node from the baseline
    let key = "Pet";
    let extracted_ok = unsafe { forge_extract_node(key.as_ptr(), key.len()) };
    assert_eq!(extracted_ok, 1);
    let extracted_text =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(extracted_text.contains("\"Pet\""));

    // Patch a single schema (`Pet`) adding a `breed` property
    let replacement_schema = r#"{
      "type": "object",
      "required": ["id", "breed"],
      "properties": {
        "id": { "type": "string" },
        "name": { "type": "string" },
        "breed": { "type": "string", "description": "Breed of the pet" }
      }
    }"#;
    let hint = "Pet";
    let patch_ok = unsafe {
        forge_run_with_patch(
            replacement_schema.as_ptr(),
            replacement_schema.len(),
            hint.as_ptr(),
            hint.len(),
            PLUGIN_TS,
            2,
        )
    };
    assert_eq!(patch_ok, 1);

    // Check that Cap'n Web, Inspector, and Custom JS plugins also run cleanly on the patched baseline
    for plugin_id in [PLUGIN_CAPNWEB, PLUGIN_INSPECTOR, PLUGIN_CUSTOM_JS] {
        let p_ok = unsafe {
            forge_run_with_patch(
                replacement_schema.as_ptr(),
                replacement_schema.len(),
                hint.as_ptr(),
                hint.len(),
                plugin_id,
                2,
            )
        };
        assert_eq!(p_ok, 1);
    }

    // Trigger a method collision conflict in the full picture
    let conflicting_path = r##"{
      "/pets/v2": {
        "get": {
          "operationId": "pets_list_v2",
          "x-forge-group-name": ["pets"],
          "x-forge-method-name": "list",
          "responses": {
            "200": {
              "description": "Collision",
              "content": {
                "application/json": {
                  "schema": { "$ref": "#/components/schemas/PetCollection" }
                }
              }
            }
          }
        }
      }
    }"##;
    let conflict_ok = unsafe {
        forge_run_with_patch(
            conflicting_path.as_ptr(),
            conflicting_path.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            1,
        )
    };
    assert_eq!(conflict_ok, 0);
    assert_eq!(DiffStatus::Modified as u32, 1);

    // Clear baseline -> Standalone Mode (baseline_state = None)
    let cleared = unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_TS, 0) };
    assert_eq!(cleared, 1);

    // Verify standalone OpenAPI spec using standard `operationId` (zero `x-forge-*` extensions)
    // surfaces identical structured ArenaDiagnostics with exact JSON pointers.
    let broken_standalone = r##"{
      "openapi": "3.0.3",
      "info": { "title": "Broken Standalone API", "version": "1.0.0" },
      "paths": {
        "/v1/items": {
          "get": {
            "operationId": "items.list_all",
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": { "$ref": "#/components/schemas/MissingItem" }
                  }
                }
              }
            }
          }
        },
        "/v2/items": {
          "get": {
            "operationId": "items.listAll",
            "responses": { "200": { "description": "ok" } }
          }
        },
        "/v3/orphan": {
          "post": {
            "x-forge-group-name": ["items"],
            "responses": { "200": { "description": "ok" } }
          }
        }
      },
      "components": {
        "schemas": {
          "ItemModel": {
            "type": "object",
            "properties": {
              "created_at": { "type": "string" },
              "createdAt": { "type": "string" }
            }
          }
        }
      }
    }"##;

    let standalone_ok = unsafe {
        forge_run_with_patch(
            broken_standalone.as_ptr(),
            broken_standalone.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(standalone_ok, 0);
    let arena_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena_bytes);
    assert!(
        arena_str.contains("UNRESOLVED_SCHEMA_REF")
            && arena_str.contains("/paths/~1v1~1items/get/responses/200/content/application~1json/schema/$ref"),
        "Expected structured UNRESOLVED_SCHEMA_REF pointer in standalone arena, got: {arena_str}"
    );
    assert!(
        arena_str.contains("SDK_METHOD_CONFLICT") && arena_str.contains("/paths/~1v2~1items/get/operationId"),
        "Expected operationId SDK_METHOD_CONFLICT pointer in standalone arena, got: {arena_str}"
    );
    assert!(
        arena_str.contains("INCOMPLETE_SDK_EXTENSION")
            && arena_str.contains("/paths/~1v3~1orphan/post/x-forge-group-name"),
        "Expected INCOMPLETE_SDK_EXTENSION pointer in standalone arena, got: {arena_str}"
    );
    assert!(
        arena_str.contains("PROPERTY_NAME_CONFLICT")
            && arena_str.contains("/components/schemas/ItemModel/properties/created_at"),
        "Expected PROPERTY_NAME_CONFLICT pointer in standalone arena, got: {arena_str}"
    );
}

#[test]
fn test_rfc6901_capnweb_isolation_and_single_node_counterpart() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // 1. RFC 6901 ~1/~0 escaped $ref in components.schemas must not trigger UNRESOLVED_SCHEMA_REF
    let rfc6901_spec = r##"{
      "openapi": "3.1.0",
      "info": { "title": "RFC6901", "version": "1.0.0" },
      "servers": [{ "url": "https://api.example.com/v1" }],
      "paths": {
        "/widgets": {
          "get": {
            "operationId": "widgets.list",
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": { "$ref": "#/components/schemas/v1~1Widget" }
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "v1/Widget": {
            "type": "object",
            "properties": { "id": { "type": "string" } }
          }
        }
      }
    }"##;
    assert_eq!(unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_TS, 0) }, 1);
    assert_eq!(
        unsafe {
            forge_run_with_patch(
                rfc6901_spec.as_ptr(),
                rfc6901_spec.len(),
                std::ptr::null(),
                0,
                PLUGIN_TS,
                0,
            )
        },
        1
    );
    let rfc_arena =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        !rfc_arena.contains("UNRESOLVED_SCHEMA_REF"),
        "RFC 6901 ~1 schema ref should resolve without false positive: {rfc_arena}"
    );

    // 2. Plugin-specific error on Cap'n Web (reserved method `then`) must not leak when switching to TS
    assert_eq!(
        unsafe { forge_load_baseline(SAMPLE_BASELINE.as_ptr(), SAMPLE_BASELINE.len(), PLUGIN_TS, 0) },
        1
    );
    let capn_patch = r##"{
      "paths": {
        "/custom-then": {
          "get": {
            "operationId": "custom.then",
            "responses": { "200": { "description": "ok" } }
          }
        }
      }
    }"##;
    let _ = unsafe {
        forge_run_with_patch(
            capn_patch.as_ptr(),
            capn_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_CAPNWEB,
            0,
        )
    };
    let capn_arena =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        capn_arena.contains("reserves the name"),
        "Expected Cap'n Web reserved-name error: {capn_arena}"
    );
    assert_eq!(
        unsafe { forge_run_with_patch(capn_patch.as_ptr(), capn_patch.len(), std::ptr::null(), 0, PLUGIN_TS, 0) },
        1
    );
    let ts_arena =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        !ts_arena.contains("reserves the name") && !ts_arena.contains("FORGE_LINK_ERROR"),
        "Cap'n Web error must not leak into TypeScript SDK diagnostics: {ts_arena}"
    );

    // 3. Single-node counterpart extraction without targetHint for Operation and Schema
    let single_op = r##"{
      "operationId": "pets_list",
      "summary": "Patched single op",
      "responses": { "200": { "description": "ok" } }
    }"##;
    let ok_op = unsafe { forge_extract_baseline_for_patch(single_op.as_ptr(), single_op.len(), std::ptr::null(), 0) };
    assert_eq!(
        ok_op, 1,
        "Single Operation without hint should extract baseline counterpart"
    );
    let op_base = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) });
    assert!(op_base.contains("List pets"), "Unexpected op counterpart: {op_base}");

    let single_schema = r##"{
      "title": "PetCollection",
      "type": "object",
      "properties": { "id": { "type": "string" } }
    }"##;
    let ok_schema =
        unsafe { forge_extract_baseline_for_patch(single_schema.as_ptr(), single_schema.len(), std::ptr::null(), 0) };
    assert_eq!(
        ok_schema, 1,
        "Single Schema without hint should extract baseline counterpart"
    );
}

#[test]
fn test_extract_node_json_and_rfc6901_schema_refs() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let spec = r##"{
      "openapi": "3.1.0",
      "info": { "title": "Extract Test", "version": "1.0.0" },
      "x-forge-commands": {
        "billing.invoices": { "description": "Invoice commands" }
      },
      "paths": {
        "/billing/invoices": {
          "get": {
            "x-forge-group-name": ["billing", "invoices"],
            "x-forge-method-name": "list",
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": { "$ref": "#/components/schemas/v1~1Invoice" }
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "v1/Invoice": {
            "type": "object",
            "properties": {
              "status": { "$ref": "#/components/schemas/v1~0Status" }
            }
          },
          "v1~Status": {
            "type": "string",
            "enum": ["open", "paid"]
          }
        }
      }
    }"##;

    let loaded = unsafe { forge_load_baseline(spec.as_ptr(), spec.len(), PLUGIN_TS, 0) };
    assert_eq!(loaded, 1);

    // 1. Unknown group must return 0 (None) instead of empty `{ "paths": {} }`
    let bad_key = "group:does_not_exist";
    let bad_ok = unsafe { forge_extract_node(bad_key.as_ptr(), bad_key.len()) };
    assert_eq!(bad_ok, 0, "Unknown group key must return 0");

    // 2. Group extraction preserves command key and transitively collects RFC 6901 escaped schema refs
    let file_key = "file:src/billing/invoices/client.ts";
    let file_ok = unsafe { forge_extract_node(file_key.as_ptr(), file_key.len()) };
    assert_eq!(file_ok, 1, "file:src/... path must resolve baseline group");
    let extracted = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) });
    assert!(extracted.contains("/billing/invoices"), "Missing path: {extracted}");
    assert!(
        extracted.contains("\"billing.invoices\""),
        "Expected preserved x-forge-commands key: {extracted}"
    );
    assert!(
        extracted.contains("\"v1/Invoice\""),
        "Expected RFC 6901 unescaped v1/Invoice schema: {extracted}"
    );
    assert!(
        extracted.contains("\"v1~Status\""),
        "Expected transitive RFC 6901 unescaped v1~Status schema: {extracted}"
    );
}

#[test]
fn test_rfc6901_schema_rename_and_discriminator_validation() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let base_spec = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Escaped Ref Base", "version": "1.0.0" },
        "paths": {
            "/invoices": {
                "get": {
                    "operationId": "getInvoice",
                    "x-forge-group-name": ["invoices"],
                    "x-forge-method-name": "get",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/v1~1Invoice" }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "v1/Invoice": {
                    "type": "object",
                    "properties": { "id": { "type": "string" } }
                }
            }
        }
    }"##;

    let loaded = unsafe { forge_load_baseline(base_spec.as_ptr(), base_spec.len(), PLUGIN_TS, 0) };
    assert_eq!(loaded, 1);

    // Schema rename via x-forge-replace-schemas on RFC 6901 key with `/` and `~`
    let rename_patch = r##"{
        "x-forge-replace-schemas": { "v1/Invoice": "v2~Invoice" },
        "components": {
            "schemas": {
                "v2~Invoice": {
                    "type": "object",
                    "properties": { "id": { "type": "string" }, "status": { "type": "string" } }
                }
            }
        }
    }"##;
    let ok = unsafe {
        forge_run_with_patch(
            rename_patch.as_ptr(),
            rename_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok, 1);
    let arena = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena);
    assert!(
        !arena_str.contains("UNRESOLVED_SCHEMA_REF") && !arena_str.contains("FORGE_LINK_ERR"),
        "Expected rewrite_doc_schema_ref to rewrite #/components/schemas/v1~1Invoice to v2~0Invoice cleanly"
    );

    // Broken discriminator mapping on a referenced schema must emit UNRESOLVED_SCHEMA_REF
    let broken_disc = r##"{
        "paths": {
            "/rules": {
                "get": {
                    "operationId": "getRule",
                    "x-forge-group-name": ["rules"],
                    "x-forge-method-name": "get",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/Rule" }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "Rule": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/v1~1Invoice" }
                    ],
                    "discriminator": {
                        "propertyName": "kind",
                        "mapping": {
                            "ghost": "#/components/schemas/DoesNotExist"
                        }
                    }
                }
            }
        }
    }"##;
    let ok_broken = unsafe {
        forge_run_with_patch(
            broken_disc.as_ptr(),
            broken_disc.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok_broken, 0);
    let broken_str =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        broken_str.contains("UNRESOLVED_SCHEMA_REF") && broken_str.contains("DoesNotExist"),
        "Expected UNRESOLVED_SCHEMA_REF for broken discriminator mapping, got: {broken_str}"
    );
}

#[test]
fn test_upstream_baseline_collision_isolation_and_no_sdk_hint() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let colliding_base = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Upstream Colliding Baseline", "version": "1.0.0" },
        "paths": {
            "/pets": {
                "get": {
                    "operationId": "listPets",
                    "x-forge-group-name": ["pets"],
                    "x-forge-method-name": "list",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/Pet" }
                                }
                            }
                        }
                    }
                }
            },
            "/legacy": {
                "get": {
                    "operationId": "listLegacy",
                    "x-forge-group-name": "legacy",
                    "x-forge-method-name": "list",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "oneOf": [
                                            { "$ref": "#/components/schemas/legacy_common" },
                                            { "$ref": "#/components/schemas/legacy_Common" }
                                        ]
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "Pet": {
                    "type": "object",
                    "properties": { "id": { "type": "string" } }
                },
                "legacy_common": {
                    "type": "object",
                    "properties": { "a": { "type": "string" } }
                },
                "legacy_Common": {
                    "type": "object",
                    "properties": { "b": { "type": "string" } }
                }
            }
        }
    }"##;

    let loaded = unsafe { forge_load_baseline(colliding_base.as_ptr(), colliding_base.len(), PLUGIN_INSPECTOR, 0) };
    assert_eq!(
        loaded, 1,
        "Baseline with unrelated upstream schema collision must still compile via isolation"
    );
    let base_str =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        base_str.contains("UPSTREAM_BASELINE_CONFLICT"),
        "Expected UPSTREAM_BASELINE_CONFLICT warning when isolating upstream collision"
    );

    // Switching from PLUGIN_INSPECTOR to PLUGIN_TS must succeed with isolated collision
    let ts_ok = unsafe { forge_run_with_patch(std::ptr::null(), 0, std::ptr::null(), 0, PLUGIN_TS, 0) };
    let ts_str = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(ts_ok, 1, "Switching plugin on isolated baseline must succeed: {ts_str}");
    assert!(
        ts_str.contains("pets/models.ts") && !ts_str.contains("SCHEMA_NAME_CONFLICT"),
        "Expected generated TypeScript SDK files without SCHEMA_NAME_CONFLICT, got: {ts_str}"
    );

    // Patching an unrelated route should compile and produce SDK diff files.
    let clean_patch = r##"{
        "paths": {
            "/pets/new": {
                "post": {
                    "operationId": "createPet",
                    "x-forge-group-name": ["pets"],
                    "x-forge-method-name": "create",
                    "responses": { "200": { "description": "ok" } }
                }
            }
        }
    }"##;
    let ok_patch = unsafe {
        forge_run_with_patch(
            clean_patch.as_ptr(),
            clean_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok_patch, 1);
    let patch_str =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        patch_str.contains("create("),
        "Expected generated SDK method `create(` in patched output"
    );

    // Standalone spec with paths but no Forge/Stainless/Fern extensions emits NO_SDK_EXTENSIONS info hint.
    unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_TS, 0) };
    let no_ext_spec = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Plain OpenAPI", "version": "1.0.0" },
        "paths": {
            "/search": {
                "post": {
                    "summary": "Search",
                    "responses": { "200": { "description": "ok" } }
                }
            }
        }
    }"##;
    let ok_standalone = unsafe {
        forge_run_with_patch(
            no_ext_spec.as_ptr(),
            no_ext_spec.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok_standalone, 1);
    let standalone_str =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        standalone_str.contains("NO_SDK_EXTENSIONS"),
        "Expected NO_SDK_EXTENSIONS info diagnostic for spec with paths and no Forge extensions"
    );
}

#[test]
fn test_partial_openapi_inlining_oas31_ref_siblings_and_nested_commands() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let baseline = r##"{
      "openapi": "3.1.0",
      "info": {
        "title": "Widgets",
        "version": "1.0.0",
        "summary": "Old summary",
        "description": "Old description"
      },
      "x-forge-commands": {
        "widgets": {
          "description": "Widget commands",
          "groups": {
            "alpha": { "description": "Alpha original" },
            "beta": { "description": "Beta untouched" },
            "gamma": { "description": "Gamma removed" }
          }
        }
      },
      "paths": {
        "/widgets": {
          "get": {
            "operationId": "widgets_list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "responses": { "200": { "description": "Base widget list" } }
          }
        }
      },
      "components": {
        "schemas": {
          "VaryDefault": { "type": "boolean" },
          "VaryExample": { "type": "string" }
        }
      }
    }"##;

    let loaded = unsafe { forge_load_baseline(baseline.as_ptr(), baseline.len(), PLUGIN_TS, 0) };
    assert_eq!(loaded, 1);

    // 1. OAS 3.1 partial patch with components.pathItems, $ref sibling overrides, nested command merge/delete,
    //    literal $ref payloads in example/default/enum, and schema properties literally named default/example/const/enum
    let partial_patch = r##"{
      "openapi": "3.1.0",
      "info": { "summary": "Updated summary" },
      "x-forge-commands": {
        "widgets": {
          "groups": {
            "alpha": { "description": "Alpha updated" }
          }
        }
      },
      "x-forge-delete-commands": ["widgets.gamma"],
      "paths": {
        "/widgets/shared": {
          "$ref": "#/components/pathItems/SharedWidgetRoute",
          "summary": "Overridden route summary"
        }
      },
      "components": {
        "parameters": {
          "FilterParam": {
            "name": "filter",
            "in": "query",
            "description": "Canonical filter doc",
            "schema": { "type": "string" }
          }
        },
        "pathItems": {
          "SharedWidgetRoute": {
            "get": {
              "operationId": "getSharedWidget",
              "x-forge-group-name": "widgets",
              "x-forge-method-name": "shared",
              "parameters": [
                { "$ref": "#/components/parameters/FilterParam", "description": "Sibling preserved in 3.1" }
              ],
              "responses": {
                "200": {
                  "description": "ok",
                  "content": {
                    "application/json": {
                      "example": { "$ref": "#/components/schemas/NonExistentExamplePayload" },
                      "schema": { "$ref": "#/components/schemas/VaryConfig" }
                    }
                  }
                }
              }
            }
          }
        },
        "schemas": {
          "VaryConfig": {
            "type": "object",
            "examples": [{ "$ref": "#/components/schemas/LiteralExampleArrayEntry" }],
            "properties": {
              "default": { "$ref": "#/components/schemas/VaryDefault" },
              "example": { "$ref": "#/components/schemas/VaryExample" },
              "const": { "$ref": "#/components/schemas/VaryDefault" },
              "enum": { "$ref": "#/components/schemas/VaryExample" }
            }
          }
        }
      }
    }"##;

    let ok_partial = unsafe {
        forge_run_with_patch(
            partial_patch.as_ptr(),
            partial_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_partial =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) })
            .into_owned();
    assert_eq!(ok_partial, 1, "Partial OAS 3.1 patch should succeed: {str_partial}");
    assert!(
        !str_partial.contains("UNRESOLVED_SCHEMA_REF"),
        "Literal example $ref must not produce UNRESOLVED_SCHEMA_REF: {str_partial}"
    );
    assert!(
        str_partial.contains("Sibling preserved in 3.1") && str_partial.contains("shared("),
        "Expected inlined pathItems operation and preserved OAS 3.1 $ref sibling: {str_partial}"
    );
    assert!(
        str_partial.contains("default?: VaryDefault")
            && str_partial.contains("example?: VaryExample")
            && str_partial.contains("const?: VaryDefault")
            && str_partial.contains("enum?: VaryExample"),
        "Expected typed properties named default/example/const/enum: {str_partial}"
    );

    // 2. Baseline counterpart extraction for nested command merge/delete preserves changed/deleted leaves only
    let ok_base =
        unsafe { forge_extract_baseline_for_patch(partial_patch.as_ptr(), partial_patch.len(), std::ptr::null(), 0) };
    let str_base =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) }).into_owned();
    assert_eq!(ok_base, 1);
    assert!(
        str_base.contains("Alpha original")
            && str_base.contains("Gamma removed")
            && !str_base.contains("Beta untouched"),
        "Expected baseline counterpart to mirror only changed/deleted command leaves: {str_base}"
    );

    // 3. Empty `{}` patch succeeds without false conflicts
    let empty_patch = "{}";
    let ok_empty = unsafe {
        forge_run_with_patch(
            empty_patch.as_ptr(),
            empty_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok_empty, 1, "Empty `{{}}` patch must succeed cleanly");
}
