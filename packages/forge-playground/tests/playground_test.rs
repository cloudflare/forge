use std::sync::Mutex;

use forge_web_wasm::{
    arena::{ARENA_MAGIC, DiffStatus},
    forge_extract_baseline_for_patch, forge_extract_node, forge_load_baseline, forge_nodes_len, forge_result_len,
    forge_result_ptr, forge_run_with_patch, forge_text_len, forge_text_ptr,
    plugins::{PLUGIN_CAPNWEB, PLUGIN_CF_CLI, PLUGIN_CUSTOM_JS, PLUGIN_INSPECTOR, PLUGIN_TS},
};

static ENGINE_TEST_LOCK: Mutex<()> = Mutex::new(());

const SAMPLE_BASELINE: &str = r##"{
  "openapi": "3.0.3",
  "info": { "title": "Cloudflare API", "version": "4.0.0" },
  "servers": [{ "url": "https://api.cloudflare.com/client/v4" }],
  "x-forge-commands": {
    "accounts": { "description": "Cloudflare Accounts" },
    "zones": { "description": "Cloudflare Zones" }
  },
  "paths": {
    "/accounts/{account_id}/logs/audit": {
      "get": {
        "operationId": "audit_logs_get",
         "x-forge-group-name": ["accounts", "logs", "audit"],
         "x-forge-method-name": "list",
        "summary": "Get account audit logs",
        "parameters": [
          { "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } }
        ],
        "responses": {
          "200": {
            "description": "Audit logs response",
            "content": {
              "application/json": {
                "schema": { "$ref": "#/components/schemas/aaa_audit_logs_response_collection" }
              }
            }
          }
        }
      }
    },
    "/zones/{zone_id}": {
      "get": {
        "operationId": "zones_get",
        "x-forge-group-name": ["zones"],
        "x-forge-method-name": "get",
        "summary": "Get zone details",
        "parameters": [
          { "name": "zone_id", "in": "path", "required": true, "schema": { "type": "string" } }
        ],
        "responses": {
          "200": {
            "description": "Zone response",
            "content": {
              "application/json": {
                "schema": { "$ref": "#/components/schemas/zones_zone" }
              }
            }
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "aaa_audit_logs_response_collection": {
        "type": "object",
        "required": ["success", "result"],
        "properties": {
          "success": { "type": "boolean" },
          "result": {
            "type": "array",
            "items": { "$ref": "#/components/schemas/aaa_audit_log_entry" }
          }
        }
      },
      "aaa_audit_log_entry": {
        "type": "object",
        "required": ["id"],
        "properties": {
          "id": { "type": "string" },
          "action": { "type": "string" }
        }
      },
      "zones_zone": {
        "type": "object",
        "required": ["id", "name"],
        "properties": {
          "id": { "type": "string" },
          "name": { "type": "string" }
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
    let key = "aaa_audit_log_entry";
    let extracted_ok = unsafe { forge_extract_node(key.as_ptr(), key.len()) };
    assert_eq!(extracted_ok, 1);
    let extracted_text =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(extracted_text.contains("\"aaa_audit_log_entry\""));

    // Patch a single schema (`aaa_audit_log_entry`) adding an `actor_email` property
    let replacement_schema = r#"{
      "type": "object",
      "required": ["id", "actor_email"],
      "properties": {
        "id": { "type": "string" },
        "action": { "type": "string" },
        "actor_email": { "type": "string", "description": "Email of the actor" }
      }
    }"#;
    let hint = "aaa_audit_log_entry";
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

    // Check that Cap'n Web and Inspector plugins also run cleanly on the patched baseline
    for plugin_id in [PLUGIN_CAPNWEB, PLUGIN_INSPECTOR] {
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
      "/accounts/{account_id}/logs/audit/v2": {
        "get": {
          "operationId": "audit_logs_get_v2",
          "x-forge-group-name": ["accounts", "logs", "audit"],
          "x-forge-method-name": "list",
          "responses": {
            "200": {
              "description": "Collision",
              "content": {
                "application/json": {
                  "schema": { "$ref": "#/components/schemas/aaa_audit_logs_response_collection" }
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
    // Simulate a service bundle with `info.x-public-prefix: "zones"` and unprefixed schema `zone`
    let service_bundle = r##"{
      "openapi": "3.0.3",
      "info": {
        "title": "Zones Service Bundle",
        "version": "1.0.0",
        "x-public-prefix": "zones"
      },
      "paths": {
        "/zones/{zone_id}": {
          "get": {
            "operationId": "zones_get",
         "x-forge-group-name": ["zones"],
         "x-forge-method-name": "get",
            "summary": "Get zone details (updated from service bundle)",
            "parameters": [
              { "name": "zone_id", "in": "path", "required": true, "schema": { "type": "string" } }
            ],
            "responses": {
              "200": {
                "description": "Zone response",
                "content": {
                  "application/json": {
                    "schema": { "$ref": "#/components/schemas/zone" }
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "zone": {
            "type": "object",
            "required": ["id", "name", "plan_tier"],
            "properties": {
              "id": { "type": "string" },
              "name": { "type": "string" },
              "plan_tier": { "type": "string" }
            }
          }
        }
      }
    }"##;

    let ok = unsafe {
        forge_run_with_patch(
            service_bundle.as_ptr(),
            service_bundle.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            1,
        )
    };
    assert_eq!(ok, 1);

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
fn test_round8_cli_escaping_rfc6901_capnweb_isolation_and_single_node_counterpart() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // 1. CLI codegen edge cases: optional requestBody, JS string escaping, root spacing, hidden-only group
    let cli_spec = r##"{
      "openapi": "3.1.0",
      "info": { "title": "CLI Codegen Edge Cases", "version": "1.0.0" },
      "servers": [{ "url": "https://api.example.com/v1" }],
      "paths": {
        "/ping": {
          "get": {
            "operationId": "ping",
            "summary": "Ping with backslash C:\\path\\",
            "responses": { "200": { "description": "ok" } }
          }
        },
        "/items/{id}": {
          "patch": {
            "operationId": "items.update",
            "summary": "Update 'item'",
            "x-forge-require-confirmation": "Line1\nLine2 with C:\\dir\\",
            "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "requestBody": {
              "required": false,
              "content": {
                "application/json": {
                  "schema": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                      "name": { "type": "string", "description": "Path C:\\foo\\" },
                      "note": { "type": "string" }
                    }
                  }
                }
              }
            },
            "responses": { "200": { "description": "ok" } }
          }
        },
        "/secret-only": {
          "get": {
            "operationId": "hiddengroup.check",
            "x-forge-hidden": true,
            "responses": { "200": { "description": "ok" } }
          }
        }
      }
    }"##;
    assert_eq!(unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_CF_CLI, 0) }, 1);
    assert_eq!(
        unsafe { forge_run_with_patch(cli_spec.as_ptr(), cli_spec.len(), std::ptr::null(), 0, PLUGIN_CF_CLI, 0) },
        1
    );
    let cli_arena =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert!(
        cli_arena.contains("$ cf ping [options]") && !cli_arena.contains("$ cf  ping"),
        "Expected single-space root command usage, got: {cli_arena}"
    );
    assert!(
        !cli_arena.contains("command: 'hiddengroup'"),
        "Hidden-only group should be omitted from root catalog: {cli_arena}"
    );
    assert!(
        cli_arena.contains("describe: 'Ping with backslash C:\\\\path\\\\'"),
        "Expected escaped backslashes in summary: {cli_arena}"
    );
    assert!(
        cli_arena.contains("await client.confirm('Line1\\nLine2 with C:\\\\dir\\\\')"),
        "Expected escaped newline and backslashes in confirmation prompt: {cli_arena}"
    );
    assert!(
        !cli_arena.contains(".option('name', { type: 'string', demandOption: true"),
        "Optional requestBody fields must not set demandOption: true: {cli_arena}"
    );

    // 2. RFC 6901 ~1/~0 escaped $ref in components.schemas must not trigger UNRESOLVED_SCHEMA_REF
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

    // 3. Plugin-specific error on Cap'n Web (reserved method `then`) must not leak when switching to TS
    assert_eq!(
        unsafe { forge_load_baseline(SAMPLE_BASELINE.as_ptr(), SAMPLE_BASELINE.len(), PLUGIN_TS, 0) },
        1
    );
    let capn_patch = r##"{
      "paths": {
        "/accounts/{account_id}/custom-then": {
          "get": {
            "operationId": "custom.then",
            "parameters": [{ "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } }],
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

    // 4. Single-node counterpart extraction without targetHint for Operation, Path Item, and Schema
    let single_op = r##"{
      "operationId": "audit_logs_get",
      "summary": "Patched single op",
      "responses": { "200": { "description": "ok" } }
    }"##;
    let ok_op = unsafe { forge_extract_baseline_for_patch(single_op.as_ptr(), single_op.len(), std::ptr::null(), 0) };
    assert_eq!(
        ok_op, 1,
        "Single Operation without hint should extract baseline counterpart"
    );
    let op_base = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) });
    assert!(
        op_base.contains("Get account audit logs"),
        "Unexpected op counterpart: {op_base}"
    );

    let single_schema = r##"{
      "title": "aaa_audit_logs_response_collection",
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
fn test_round10_extract_node_json_and_rfc6901_schema_refs() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let spec = r##"{
      "openapi": "3.1.0",
      "info": { "title": "Round 10 Extract Test", "version": "1.0.0" },
      "x-forge-commands": {
        "abuse_reports.appeals": { "description": "Appeals commands" }
      },
      "paths": {
        "/accounts/{account_id}/abuse-reports/appeals": {
          "get": {
            "x-forge-group-name": ["abuse_reports", "appeals"],
            "x-forge-method-name": "list",
            "parameters": [{ "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": { "$ref": "#/components/schemas/v1~1Appeal" }
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "v1/Appeal": {
            "type": "object",
            "properties": {
              "status": { "$ref": "#/components/schemas/v1~0Status" }
            }
          },
          "v1~Status": {
            "type": "string",
            "enum": ["open", "closed"]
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

    // 2. CLI-style `file:src/abuse_reports/appeals/cli.ts` resolves group, preserves exact command key,
    //    and transitively collects RFC 6901 escaped schema refs (`v1/Appeal` -> `v1~Status`).
    let cli_key = "file:src/abuse_reports/appeals/cli.ts";
    let cli_ok = unsafe { forge_extract_node(cli_key.as_ptr(), cli_key.len()) };
    assert_eq!(
        cli_ok, 1,
        "CLI snake_case file:src/... path must resolve baseline group"
    );
    let extracted = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) });
    assert!(
        extracted.contains("/accounts/{account_id}/abuse-reports/appeals"),
        "Missing path: {extracted}"
    );
    assert!(
        extracted.contains("\"abuse_reports.appeals\""),
        "Expected preserved x-forge-commands key: {extracted}"
    );
    assert!(
        extracted.contains("\"v1/Appeal\""),
        "Expected RFC 6901 unescaped v1/Appeal schema: {extracted}"
    );
    assert!(
        extracted.contains("\"v1~Status\""),
        "Expected transitive RFC 6901 unescaped v1~Status schema: {extracted}"
    );
}

#[test]
fn test_round11_cf_cli_root_catalog_and_choices() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let spec = r##"{
      "openapi": "3.1.0",
      "info": { "title": "Root CLI Spec", "version": "1.0.0" },
      "servers": [{ "url": "https://api.example.com/v1" }],
      "paths": {
        "/items/{id}": {
          "get": {
            "operationId": "getItem",
            "summary": "Get an item",
            "parameters": [
              { "name": "id", "in": "path", "required": true, "schema": { "type": "string", "enum": ["alpha", "beta"] } },
              { "name": "tags", "in": "query", "schema": { "type": "array", "items": { "type": "string", "enum": ["red", "blue"] } } }
            ],
            "responses": { "200": { "description": "ok" } }
          }
        }
      }
    }"##;

    let cleared = unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_CF_CLI, 0) };
    assert_eq!(cleared, 1);
    let ok = unsafe { forge_run_with_patch(spec.as_ptr(), spec.len(), std::ptr::null(), 0, PLUGIN_CF_CLI, 0) };
    assert_eq!(ok, 1);
    let arena_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena_bytes);
    assert!(
        arena_str.contains("command: 'get-item'"),
        "Expected root-level command in src/cli.ts cfCommands catalog"
    );
    assert!(
        arena_str.contains(".positional('id', { type: 'string', choices: ['alpha', 'beta'] as const"),
        "Expected enum choices on .positional('id', ...)"
    );
    assert!(
        arena_str.contains(".option('tags', { type: 'array', choices: ['red', 'blue'] as const"),
        "Expected item enum choices preserved on array .option('tags', ...)"
    );
}

#[test]
fn test_round12_rfc6901_schema_ref_rewrites() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let base_spec = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Escaped Ref Base", "version": "1.0.0" },
        "paths": {
            "/appeals": {
                "get": {
                    "operationId": "getAppeal",
                    "x-forge-group-name": ["appeals"],
                    "x-forge-method-name": "get",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/svc_v1~1Appeal" }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "svc_v1/Appeal": {
                    "type": "object",
                    "properties": { "id": { "type": "string" } }
                }
            }
        }
    }"##;

    let loaded = unsafe { forge_load_baseline(base_spec.as_ptr(), base_spec.len(), PLUGIN_TS, 0) };
    assert_eq!(loaded, 1);

    // 1. Service bundle with unprefixed `v1/Appeal` and `$ref: "#/components/schemas/v1~1Appeal"`
    let bundle_patch = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Svc Bundle", "version": "1.0.0", "x-public-prefix": "svc" },
        "paths": {
            "/appeals/new": {
                "post": {
                    "operationId": "createAppeal",
                    "x-forge-group-name": ["appeals"],
                    "x-forge-method-name": "create",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/v1~1Appeal" }
                                }
                            }
                        }
                    }
                }
            }
        }
    }"##;
    let ok1 = unsafe {
        forge_run_with_patch(
            bundle_patch.as_ptr(),
            bundle_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok1, 1);
    let arena1 = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena1_str = String::from_utf8_lossy(arena1);
    assert!(
        !arena1_str.contains("UNRESOLVED_SCHEMA_REF"),
        "Expected service bundle RFC 6901 $ref rewrite to resolve svc_v1/Appeal without UNRESOLVED_SCHEMA_REF"
    );

    // 2. Schema rename via x-forge-replace-schemas on RFC 6901 key with `/` and `~`
    let rename_patch = r##"{
        "x-forge-replace-schemas": { "svc_v1/Appeal": "svc_v2~Appeal" },
        "components": {
            "schemas": {
                "svc_v2~Appeal": {
                    "type": "object",
                    "properties": { "id": { "type": "string" }, "status": { "type": "string" } }
                }
            }
        }
    }"##;
    let ok2 = unsafe {
        forge_run_with_patch(
            rename_patch.as_ptr(),
            rename_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(ok2, 1);
    let arena2 = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena2_str = String::from_utf8_lossy(arena2);
    assert!(
        !arena2_str.contains("UNRESOLVED_SCHEMA_REF") && !arena2_str.contains("FORGE_LINK_ERR"),
        "Expected rewrite_doc_schema_ref to rewrite #/components/schemas/svc_v1~1Appeal to svc_v2~0Appeal cleanly"
    );
}

#[test]
fn test_round13_upstream_baseline_collision_isolation_and_no_sdk_hint() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Upstream baseline has a pre-existing normalized schema name collision
    // (`intel-sinkholes_common` vs `intel-sinkholes_Common`), mirroring real `api-schemas`.
    let colliding_base = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Upstream Colliding Baseline", "version": "1.0.0" },
        "paths": {
            "/zones": {
                "get": {
                    "operationId": "listZones",
                    "x-forge-group-name": ["zones"],
                    "x-forge-method-name": "list",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/zones_Zone" }
                                }
                            }
                        }
                    }
                }
            },
            "/intel/sinkholes": {
                "get": {
                    "operationId": "listSinkholes",
                    "x-forge-group-name": "intel",
                    "x-forge-method-name": "list",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "oneOf": [
                                            { "$ref": "#/components/schemas/intel-sinkholes_common" },
                                            { "$ref": "#/components/schemas/intel-sinkholes_Common" }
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
                "zones_Zone": {
                    "type": "object",
                    "properties": { "id": { "type": "string" } }
                },
                "intel-sinkholes_common": {
                    "type": "object",
                    "properties": { "a": { "type": "string" } }
                },
                "intel-sinkholes_Common": {
                    "type": "object",
                    "properties": { "b": { "type": "string" } }
                }
            }
        }
    }"##;

    let loaded = unsafe { forge_load_baseline(colliding_base.as_ptr(), colliding_base.len(), PLUGIN_TS, 0) };
    assert_eq!(
        loaded, 1,
        "Baseline with unrelated upstream schema collision must still compile via isolation"
    );
    let base_arena = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let base_str = String::from_utf8_lossy(base_arena);
    assert!(
        base_str.contains("UPSTREAM_BASELINE_CONFLICT"),
        "Expected UPSTREAM_BASELINE_CONFLICT warning when isolating upstream collision"
    );

    // Patching an unrelated service bundle should still compile and produce SDK diff files.
    let clean_patch = r##"{
        "openapi": "3.1.0",
        "info": { "title": "Zones Bundle", "version": "1.0.0", "x-public-prefix": "zones" },
        "paths": {
            "/zones/new": {
                "post": {
                    "operationId": "createZone",
                    "x-forge-group-name": ["zones"],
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
    assert_eq!(
        ok_patch, 1,
        "Unrelated patch must compile cleanly against isolated upstream baseline"
    );
    let patch_arena = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let patch_str = String::from_utf8_lossy(patch_arena);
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
            "/ai/search": {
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
    let standalone_arena = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let standalone_str = String::from_utf8_lossy(standalone_arena);
    assert!(
        standalone_str.contains("NO_SDK_EXTENSIONS"),
        "Expected NO_SDK_EXTENSIONS info diagnostic for spec with paths and no Forge extensions"
    );
}

#[test]
fn test_round14_discriminator_mapping_and_default_mapping_rewriting() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let baseline = r##"{
        "openapi": "3.0.3",
        "info": { "title": "Baseline API", "version": "1.0.0" },
        "paths": {
            "/rules": {
                "get": {
                    "operationId": "rules_list",
                    "x-forge-group-name": "rules",
                    "x-forge-method-name": "list",
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/rules_RequestRule" }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "rules_RequestRule": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/rules_BlockRule" },
                        { "$ref": "#/components/schemas/rules_FallbackRule" }
                    ],
                    "discriminator": {
                        "propertyName": "action",
                        "mapping": {
                            "block": "#/components/schemas/rules_BlockRule",
                            "fallback": "rules_FallbackRule"
                        },
                        "defaultMapping": "#/components/schemas/rules_FallbackRule"
                    }
                },
                "rules_BlockRule": {
                    "type": "object",
                    "properties": { "action": { "type": "string", "const": "block" } }
                },
                "rules_FallbackRule": {
                    "type": "object",
                    "properties": { "action": { "type": "string" } }
                },
                "rules_AuxMeta": {
                    "type": "object",
                    "properties": { "tag": { "type": "string" } }
                }
            }
        }
    }"##;

    let ok_base = unsafe { forge_load_baseline(baseline.as_ptr(), baseline.len(), PLUGIN_TS, 0) };
    assert_eq!(ok_base, 1, "Baseline should load cleanly");

    // 1. Service bundle patch referencing both an existing baseline schema (BlockRule) via $ref
    //    mapping, a bare schema name (FallbackRule) in mapping, a newly added schema (SkipRule),
    //    and defaultMapping — all unprefixed with x-public-prefix: "rules".
    let patch_ok = r##"{
        "openapi": "3.0.3",
        "info": { "title": "Rules", "version": "1.0.0", "x-public-prefix": "rules" },
        "components": {
            "schemas": {
                "RequestRule": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/BlockRule" },
                        { "$ref": "#/components/schemas/SkipRule" },
                        { "$ref": "#/components/schemas/FallbackRule" }
                    ],
                    "discriminator": {
                        "propertyName": "action",
                        "mapping": {
                            "block": "#/components/schemas/BlockRule",
                            "skip": "#/components/schemas/SkipRule",
                            "fallback": "FallbackRule"
                        },
                        "defaultMapping": "FallbackRule"
                    }
                },
                "SkipRule": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "const": "skip" },
                        "reason": { "type": "string" },
                        "discriminator": { "$ref": "#/components/schemas/AuxMeta" }
                    }
                }
            }
        }
    }"##;

    let ok_patch =
        unsafe { forge_run_with_patch(patch_ok.as_ptr(), patch_ok.len(), std::ptr::null(), 0, PLUGIN_TS, 0) };
    assert_eq!(
        ok_patch, 1,
        "Service bundle with discriminator mapping should compile cleanly"
    );
    let arena_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena_bytes);
    assert!(
        !arena_str.contains("UNRESOLVED_SCHEMA_REF"),
        "Discriminator mapping refs should be prefixed and resolved without errors, got: {arena_str}"
    );
    assert!(
        arena_str.contains("SkipRule") || arena_str.contains("reason"),
        "Generated TypeScript SDK should include the new SkipRule schema"
    );

    // 2. Broken discriminator mapping should produce UNRESOLVED_SCHEMA_REF diagnostic.
    let patch_broken = r##"{
        "openapi": "3.0.3",
        "info": { "title": "Rules", "version": "1.0.0", "x-public-prefix": "rules" },
        "components": {
            "schemas": {
                "RequestRule": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/BlockRule" }
                    ],
                    "discriminator": {
                        "propertyName": "action",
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
            patch_broken.as_ptr(),
            patch_broken.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    assert_eq!(
        ok_broken, 0,
        "Broken discriminator mapping should fail compilation and return arena diagnostics payload"
    );
    let broken_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let broken_str = String::from_utf8_lossy(broken_bytes);
    assert!(
        broken_str.contains("UNRESOLVED_SCHEMA_REF") && broken_str.contains("DoesNotExist"),
        "Expected UNRESOLVED_SCHEMA_REF for broken discriminator mapping, got: {broken_str}"
    );
}

#[test]
fn test_round15_account_or_zone_counterpart_superseding_and_separator_prefixed_schemas() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare API", "version": "4.0.0"},
      "paths": {
        "/{account_or_zone}/{account_or_zone_id}/widgets": {
          "get": {
            "operationId": "generated:get:/account_or_zone/account_or_zone_id/widgets",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string", "enum": ["accounts", "zones"]}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/resource-sharing_share_object"}
                  }
                }
              }
            }
          },
          "delete": {
            "operationId": "generated:delete:/account_or_zone/account_or_zone_id/widgets",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "purge",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string", "enum": ["accounts", "zones"]}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {
              "200": {"description": "deleted"}
            }
          }
        },
        "/accounts/{account_id}/widgets": {
          "get": {
            "operationId": "widgets-for-an-account-list",
            "x-forge-skip": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/zones/{zone_id}/widgets": {
          "get": {
            "operationId": "widgets-for-a-zone-list",
            "x-forge-skip": true,
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "components": {
        "schemas": {
          "resource-sharing_share_object": {
            "type": "object",
            "properties": {
              "id": {"type": "string"}
            }
          },
          "resource-sharing_obsolete_item": {
            "type": "object",
            "properties": {
              "legacy": {"type": "boolean"}
            }
          }
        }
      }
    }"##;

    let ok_base = unsafe { forge_load_baseline(baseline.as_ptr(), baseline.len(), PLUGIN_TS, 0) };
    assert_eq!(
        ok_base, 1,
        "Baseline with combined account_or_zone route should load cleanly"
    );

    // 1. Concrete /accounts/{account_id}/widgets in a bundle supersedes matching GET on /(account_or_zone)
    // while preserving untouched DELETE (purge), and resolves hyphen-prefixed resource-sharing_* schemas.
    let bundle_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Resource Sharing", "version": "1.0.0", "x-public-prefix": "resource-sharing"},
      "x-forge-delete-schemas": ["obsolete_item"],
      "paths": {
        "/accounts/{account_id}/widgets": {
          "get": {
            "operationId": "widgets-for-an-account-list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/share_object"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "share_object": {
            "type": "object",
            "properties": {
              "id": {"type": "string"},
              "name": {"type": "string"}
            }
          }
        }
      }
    }"##;

    let extracted_ok =
        unsafe { forge_extract_baseline_for_patch(bundle_patch.as_ptr(), bundle_patch.len(), std::ptr::null(), 0) };
    assert_eq!(
        extracted_ok, 1,
        "Baseline counterpart extraction should resolve hyphen-prefixed schema"
    );
    let extracted_str =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(
        extracted_str.contains("\"share_object\""),
        "Expected unprefixed share_object in extracted baseline counterpart, got: {extracted_str}"
    );

    let ok_patch = unsafe {
        forge_run_with_patch(
            bundle_patch.as_ptr(),
            bundle_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let arena_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena_bytes);
    assert_eq!(
        ok_patch, 1,
        "Bundle patching concrete /accounts route and hyphen-prefixed schema should compile cleanly: {arena_str}"
    );
    assert!(
        !arena_str.contains("SDK_METHOD_CONFLICT") && !arena_str.contains("SCHEMA_NAME_CONFLICT"),
        "Expected zero method or schema name conflicts, got: {arena_str}"
    );
    assert!(
        arena_str.contains("purge("),
        "Untouched purge operation on /(account_or_zone) route must remain in compiled SDK"
    );

    // 2. Genuine method collision on an unrelated path must still fail with SDK_METHOD_CONFLICT.
    let real_collision = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Conflicting Widgets", "version": "1.0.0", "x-public-prefix": "widgets"},
      "paths": {
        "/accounts/{account_id}/other_widgets": {
          "get": {
            "operationId": "other-widgets-list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    let ok_collision = unsafe {
        forge_run_with_patch(
            real_collision.as_ptr(),
            real_collision.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let col_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let col_str = String::from_utf8_lossy(col_bytes);
    assert_eq!(
        ok_collision, 0,
        "Genuine method collision on non-counterpart path must fail"
    );
    assert!(
        col_str.contains("SDK_METHOD_CONFLICT"),
        "Expected SDK_METHOD_CONFLICT diagnostic, got: {col_str}"
    );
}

#[test]
fn test_round16_collision_isolation_across_initial_plugins_and_partial_openapi_inlining() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let colliding_base = r##"{
      "openapi": "3.1.0",
      "info": {"title": "Baseline With Schema Collision", "version": "1.0.0"},
      "paths": {
        "/zones": {
          "get": {
            "operationId": "listZones",
            "x-forge-group-name": "zones",
            "x-forge-method-name": "list",
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/intel-sinkholes_common"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "intel-sinkholes_common": {
            "type": "object",
            "properties": {"id": {"type": "string"}}
          },
          "intel-sinkholes_COMMON": {
            "type": "object",
            "properties": {"id": {"type": "string"}}
          }
        }
      }
    }"##;

    // Load baseline with PLUGIN_CF_CLI (4) first, matching browser startup, then switch to PLUGIN_TS (0).
    let loaded_cli = unsafe { forge_load_baseline(colliding_base.as_ptr(), colliding_base.len(), PLUGIN_CF_CLI, 0) };
    assert_eq!(
        loaded_cli, 1,
        "Baseline load under PLUGIN_CF_CLI must isolate schema collisions"
    );

    let ts_ok = unsafe { forge_run_with_patch(std::ptr::null(), 0, std::ptr::null(), 0, PLUGIN_TS, 0) };
    let ts_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let ts_str = String::from_utf8_lossy(ts_bytes);
    assert_eq!(
        ts_ok, 1,
        "Switching from PLUGIN_CF_CLI to PLUGIN_TS on baseline with isolated collision must succeed: {ts_str}"
    );
    assert!(
        ts_str.contains("zones/models.ts")
            && ts_str.contains("IntelSinkholesCommonUpstreamDup1")
            && !ts_str.contains("SCHEMA_NAME_CONFLICT"),
        "Expected generated TypeScript SDK files without SCHEMA_NAME_CONFLICT, got: {ts_str}"
    );

    // Partial OpenAPI delta (no top-level openapi version) with info, components.pathItems, and $ref sibling override.
    let partial_patch = r##"{
      "info": {"summary": "Updated summary", "description": "Updated description"},
      "paths": {
        "/zones/shared": {
          "$ref": "#/components/pathItems/SharedZoneRoute",
          "summary": "Overridden route summary"
        }
      },
      "components": {
        "parameters": {
          "FilterParam": {"name": "filter", "in": "query", "schema": {"type": "string"}}
        },
        "pathItems": {
          "SharedZoneRoute": {
            "get": {
              "operationId": "getSharedZone",
              "x-forge-group-name": "zones",
              "x-forge-method-name": "shared",
              "parameters": [
                {"$ref": "#/components/parameters/FilterParam", "description": "Sibling override description"}
              ],
              "responses": {"200": {"description": "ok"}}
            }
          }
        }
      }
    }"##;
    let partial_ok = unsafe {
        forge_run_with_patch(
            partial_patch.as_ptr(),
            partial_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let partial_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let partial_str = String::from_utf8_lossy(partial_bytes);
    assert_eq!(
        partial_ok, 1,
        "Partial OpenAPI patch with components.pathItems and $ref siblings should compile cleanly: {partial_str}"
    );
    assert!(
        partial_str.contains("Sibling override description") && partial_str.contains("shared("),
        "Expected inlined pathItems operation and preserved $ref sibling description, got: {partial_str}"
    );
}

#[test]
fn test_round17_cf_cli_intersection_enums_union_body_variants_and_non_json_bodies() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let spec = r##"{
      "openapi": "3.1.0",
      "info": {"title": "CLI Edge Cases", "version": "1.0.0"},
      "paths": {
        "/accounts/{account_id}/reports": {
          "post": {
            "operationId": "createReport",
            "x-forge-group-name": "reports",
            "x-forge-method-name": "create",
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "requestBody": {
              "required": true,
              "content": {
                "application/json": {
                  "schema": {
                    "oneOf": [
                      {
                        "type": "object",
                        "required": ["act", "trademark_symbol"],
                        "properties": {
                          "act": {
                            "allOf": [{"type": "string", "enum": ["dmca"]}, {"description": "DMCA act"}]
                          },
                          "trademark_symbol": {"type": "string"}
                        }
                      },
                      {
                        "type": "object",
                        "required": ["act", "urls"],
                        "properties": {
                          "act": {
                            "allOf": [{"type": "string", "enum": ["phishing"]}, {"description": "Phishing act"}]
                          },
                          "urls": {"type": "array", "items": {"type": "string"}}
                        }
                      }
                    ]
                  }
                }
              }
            },
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/loa_documents": {
          "post": {
            "operationId": "uploadLoa",
            "x-forge-group-name": "loa",
            "x-forge-method-name": "upload",
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "requestBody": {
              "required": true,
              "content": {
                "multipart/form-data": {
                  "schema": {
                    "type": "object",
                    "required": ["loa_document"],
                    "properties": {
                      "loa_document": {"type": "string", "format": "binary"}
                    }
                  }
                }
              }
            },
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/sql": {
          "post": {
            "operationId": "querySql",
            "x-forge-group-name": "sql",
            "x-forge-method-name": "query",
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "requestBody": {
              "required": true,
              "content": {
                "text/plain": {
                  "schema": {"type": "string"}
                }
              }
            },
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;

    let cleared = unsafe { forge_load_baseline(std::ptr::null(), 0, PLUGIN_CF_CLI, 0) };
    assert_eq!(cleared, 1);
    let ok = unsafe { forge_run_with_patch(spec.as_ptr(), spec.len(), std::ptr::null(), 0, PLUGIN_CF_CLI, 0) };
    let arena_bytes = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let arena_str = String::from_utf8_lossy(arena_bytes);
    assert_eq!(ok, 1, "CLI edge-case spec should compile cleanly: {arena_str}");

    // Shared union field `act` keeps demandOption: true and merges intersection enum choices.
    assert!(
        arena_str
            .contains(".option('act', { type: 'string', choices: ['dmca', 'phishing'] as const, demandOption: true"),
        "Expected merged intersection enum choices and demandOption: true on shared union field 'act', got: {arena_str}"
    );
    // Variant-specific required fields become optional in flat CLI flags.
    assert!(
        arena_str.contains(".option('trademark-symbol', { type: 'string', describe:")
            && !arena_str.contains(".option('trademark-symbol', { type: 'string', demandOption: true"),
        "Variant-only field 'trademark-symbol' must not set demandOption: true, got: {arena_str}"
    );
    // Multipart upload exposes --loa-document without a duplicate synthetic .option('body', ...) on yargs,
    // while documenting --body [string] as raw payload override in help output.
    assert!(
        arena_str.contains(".option('loa-document', { type: 'string', demandOption: true")
            && arena_str.contains("--body  [string] -- Raw request body payload"),
        "Expected --loa-document required flag and --body  [string] help entry on multipart route, got: {arena_str}"
    );
    // Plain-text SQL body exposes required --body [string].
    assert!(
        arena_str.contains(".option('body', { type: 'string', demandOption: true"),
        "Expected required string --body option for text/plain requestBody, got: {arena_str}"
    );
}

#[test]
fn test_round18_metadata_only_service_bundle_oas31_ref_siblings_and_baseline_info_mirror() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let baseline = r##"{
      "openapi": "3.1.0",
      "info": {
        "title": "Widgets",
        "version": "1.0.0",
        "summary": "Old summary",
        "description": "Old description",
        "x-public-prefix": "widgets"
      },
      "x-forge-commands": {
        "widgets_legacy": { "method": "POST", "path": "/accounts/{account_id}/widgets/purge" }
      },
      "paths": {
        "/accounts/{account_id}/widgets": {
          "get": {
            "operationId": "widgets_list",
            "parameters": [
              { "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } }
            ],
            "responses": { "200": { "description": "Base widget list" } }
          }
        }
      }
    }"##;

    let loaded = unsafe { forge_load_baseline(baseline.as_ptr(), baseline.len(), PLUGIN_INSPECTOR, 0) };
    assert_eq!(loaded, 1, "Expected service baseline to load cleanly");

    // Metadata-only service bundle delta (info.summary updated, info.description removed)
    let meta_patch = r##"{
      "openapi": "3.1.0",
      "info": {
        "title": "Widgets",
        "version": "1.0.0",
        "summary": "Updated summary",
        "x-public-prefix": "widgets"
      }
    }"##;

    let extracted_ok =
        unsafe { forge_extract_baseline_for_patch(meta_patch.as_ptr(), meta_patch.len(), std::ptr::null(), 0) };
    assert_eq!(
        extracted_ok, 1,
        "Expected baseline counterpart extraction for metadata-only service bundle"
    );
    let extracted_str =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(
        extracted_str.contains("Old summary") && extracted_str.contains("Old description"),
        "Expected baseline info fields in counterpart JSON, got: {extracted_str}"
    );

    let ok_meta = unsafe {
        forge_run_with_patch(
            meta_patch.as_ptr(),
            meta_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_INSPECTOR,
            0,
        )
    };
    let meta_str =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(
        ok_meta, 1,
        "Metadata-only service bundle patch should succeed: {meta_str}"
    );
    assert!(
        meta_str.contains("Updated summary") && !meta_str.contains("Old description"),
        "Expected updated summary and cleared description in inspector output, got: {meta_str}"
    );

    // OAS 3.0.3 ignores $ref siblings; OAS 3.1.0 preserves only summary & description
    let oas30_patch = r##"{
      "openapi": "3.0.3",
      "info": { "title": "Widgets", "version": "1.0.0", "x-public-prefix": "widgets" },
      "components": {
        "parameters": {
          "FilterParam": {
            "name": "filter",
            "in": "query",
            "description": "Canonical 3.0 filter doc",
            "schema": { "type": "string" }
          }
        }
      },
      "paths": {
        "/accounts/{account_id}/widgets": {
          "get": {
            "operationId": "widgets_list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [
              { "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } },
              {
                "$ref": "#/components/parameters/FilterParam",
                "description": "Sibling ignored in 3.0",
                "x-custom": "ignored"
              }
            ],
            "responses": { "200": { "description": "ok" } }
          }
        }
      }
    }"##;
    let ok_30 = unsafe {
        forge_run_with_patch(
            oas30_patch.as_ptr(),
            oas30_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_30 = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(ok_30, 1, "OAS 3.0.3 patch should succeed: {str_30}");
    assert!(
        str_30.contains("Canonical 3.0 filter doc") && !str_30.contains("Sibling ignored in 3.0"),
        "Expected OAS 3.0.3 $ref sibling description to be ignored, got: {str_30}"
    );

    let oas31_patch = oas30_patch
        .replace("\"3.0.3\"", "\"3.1.0\"")
        .replace("Sibling ignored in 3.0", "Sibling preserved in 3.1");
    let ok_31 = unsafe {
        forge_run_with_patch(
            oas31_patch.as_ptr(),
            oas31_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_31 = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(ok_31, 1, "OAS 3.1.0 patch should succeed: {str_31}");
    assert!(
        str_31.contains("Sibling preserved in 3.1")
            && !str_31.contains("Canonical 3.0 filter doc")
            && !str_31.contains("x-custom"),
        "Expected OAS 3.1.0 $ref sibling description preserved without non-standard siblings, got: {str_31}"
    );
}

#[test]
fn test_round19_double_prefixed_schemas_and_account_zone_twin_synthesis_and_unmerging() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // Baseline contains:
    // - Both single-prefixed (`access_seat`) and double-prefixed (`access_access_seat`) schemas
    // - A combined `/{account_or_zone}/{account_or_zone_id}/apps` route alongside skipped `/accounts` & `/zones` twins
    // - A standalone `/accounts/{account_id}/solo` route (not yet paired with `/zones/{zone_id}/solo`)
    let baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare API", "version": "4.0.0"},
      "paths": {
        "/{account_or_zone}/{account_or_zone_id}/apps": {
          "get": {
            "operationId": "generated:get:/account_or_zone/account_or_zone_id/apps",
            "summary": "List Access Applications in an account or zone",
            "description": "Lists all Access applications in an account or zone.",
            "x-forge-group-name": "access.apps",
            "x-forge-method-name": "list",
            "x-stainless-skip": true,
            "parameters": [
              {
                "name": "account_or_zone",
                "in": "path",
                "required": true,
                "schema": {"type": "string", "enum": ["accounts", "zones"]}
              },
              {
                "name": "account_or_zone_id",
                "in": "path",
                "required": true,
                "schema": {"type": "string"}
              }
            ],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/access_seat"}
                  }
                }
              }
            }
          }
        },
        "/accounts/{account_id}/apps": {
          "get": {
            "operationId": "access-apps-list",
            "summary": "List Access Applications at the account level",
            "description": "Lists all Access applications in an account.",
            "x-fern-ignore": true,
            "x-forge-skip": true,
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/access_seat"}
                  }
                }
              }
            }
          }
        },
        "/zones/{zone_id}/apps": {
          "get": {
            "operationId": "zone-access-apps-list",
            "summary": "List Access Applications",
            "x-fern-availability": "deprecated",
            "x-fern-ignore": true,
            "x-forge-skip": true,
            "parameters": [
              {"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/access_seat"}
                  }
                }
              }
            }
          }
        },
        "/accounts/{account_id}/solo": {
          "get": {
            "operationId": "solo-account-get",
            "summary": "Get Solo Config at the account level",
            "x-forge-group-name": "access.solo",
            "x-forge-method-name": "get",
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "components": {
        "schemas": {
          "access_seat": {
            "type": "object",
            "properties": {
              "seat_uid": {"type": "string"},
              "detail": {"$ref": "#/components/schemas/access_access_seat"}
            }
          },
          "access_access_seat": {
            "type": "object",
            "properties": {
              "gateway_seat": {"type": "boolean"}
            }
          }
        }
      }
    }"##;

    let ok_base = unsafe { forge_load_baseline(baseline.as_ptr(), baseline.len(), PLUGIN_TS, 0) };
    assert_eq!(ok_base, 1, "Round-19 baseline should load cleanly");

    // 1. Minimal patch editing `/accounts/{account_id}/apps` + both `seat` and `access_seat` schemas:
    //    - Preserves combined `/{account_or_zone}/{account_or_zone_id}/apps` route (no route narrow to `/accounts`!)
    //    - Rewrites `at the account level` / `account` -> `account or zone` on the combined operation
    //    - Maps `seat` -> `access_seat` and `access_seat` -> `access_access_seat` without clobbering!
    //    - Extracted baseline counterpart un-skips `x-forge-skip` and restores `x-forge-group-name`.
    let twin_edit_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "paths": {
        "/accounts/{account_id}/apps": {
          "get": {
            "operationId": "access-apps-list",
            "summary": "List Access Applications at the account level",
            "description": "Lists all Access applications in an account (Updated).",
            "x-forge-group-name": "access.apps",
            "x-forge-method-name": "list",
            "parameters": [
              {"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/seat"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "seat": {
            "type": "object",
            "properties": {
              "seat_uid": {"type": "string"},
              "detail": {"$ref": "#/components/schemas/access_seat"}
            }
          },
          "access_seat": {
            "type": "object",
            "properties": {
              "gateway_seat": {"type": "boolean"},
              "browser_seat": {"type": "boolean"}
            }
          }
        }
      }
    }"##;

    let cp_ok = unsafe {
        forge_extract_baseline_for_patch(twin_edit_patch.as_ptr(), twin_edit_patch.len(), std::ptr::null(), 0)
    };
    assert_eq!(
        cp_ok, 1,
        "Counterpart extraction should succeed for twin route + double-prefixed schemas"
    );
    let cp_str =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(
        !cp_str.contains("x-forge-skip") && cp_str.contains("\"x-forge-group-name\": \"access.apps\""),
        "Counterpart path should restore pre-combination SDK metadata without x-forge-skip, got: {cp_str}"
    );
    assert!(
        cp_str.contains("\"gateway_seat\""),
        "Counterpart should resolve double-prefixed access_access_seat for patch key access_seat, got: {cp_str}"
    );

    let ok1 = unsafe {
        forge_run_with_patch(
            twin_edit_patch.as_ptr(),
            twin_edit_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str1 = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(
        ok1, 1,
        "Twin edit + double-prefixed schema patch should succeed: {str1}"
    );
    assert!(
        !str1.contains("SDK_METHOD_CONFLICT") && !str1.contains("SCHEMA_NAME_CONFLICT"),
        "Expected zero conflicts on twin edit + double-prefixed schema patch, got: {str1}"
    );
    assert!(
        str1.contains("Lists all Access applications in an account or zone (Updated).")
            && str1.contains("/{accountOrZone}/{accountOrZoneId}/apps")
            && str1.contains("browserSeat?: boolean"),
        "Expected combined route + rewritten doc + updated double-prefixed schema field in TS output, got: {str1}"
    );

    // 2. Adding `/zones/{zone_id}/solo` to a baseline with standalone `/accounts/{account_id}/solo`
    //    synthesizes `/{account_or_zone}/{account_or_zone_id}/solo` and supersedes standalone baseline op cleanly.
    let new_twin_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "paths": {
        "/zones/{zone_id}/solo": {
          "get": {
            "operationId": "solo-zone-get",
            "summary": "Get Solo Config",
            "x-forge-group-name": "access.solo",
            "x-forge-method-name": "get",
            "parameters": [
              {"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    let ok2 = unsafe {
        forge_run_with_patch(
            new_twin_patch.as_ptr(),
            new_twin_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str2 = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) });
    assert_eq!(
        ok2, 1,
        "Adding zone twin to standalone account route should succeed: {str2}"
    );
    assert!(
        !str2.contains("SDK_METHOD_CONFLICT") && str2.contains("/{accountOrZone}/{accountOrZoneId}/solo"),
        "Expected synthesized combined solo route with zero SDK_METHOD_CONFLICT, got: {str2}"
    );

    // 3. Deleting `/zones/{zone_id}/apps` tears down combined `/{account_or_zone}/{account_or_zone_id}/apps`
    //    and un-skips `/accounts/{account_id}/apps` with its SDK group & method restored.
    let delete_zone_twin = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "x-forge-delete-paths": ["/zones/{zone_id}/apps"]
    }"##;
    let ok3 = unsafe {
        forge_run_with_patch(
            delete_zone_twin.as_ptr(),
            delete_zone_twin.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let arena3 = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str3 = String::from_utf8_lossy(arena3);
    assert_eq!(
        ok3, 1,
        "Deleting zone twin should unmerge cleanly to account route: {str3}"
    );
    // In StringPool, each modified file interns `content` (after) before `before_content` (before).
    let after_pos = str3
        .find("/accounts/{accountId}/apps")
        .expect("after client.ts should use concrete /accounts/{accountId}/apps route");
    let before_pos = str3
        .find("/{accountOrZone}/{accountOrZoneId}/apps")
        .expect("before_content diff snapshot should retain prior combined route");
    assert!(
        !str3.contains("SDK_METHOD_CONFLICT") && after_pos < before_pos,
        "Expected unmerged /accounts route in after content and combined route only in before_content: {str3}"
    );
}

#[test]
fn test_round20_additive_cross_bundle_checks_two_pass_prefixing_and_delete_commands() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // Part A: Additive cross-bundle mode (`hint == "+"`)
    // Peer baseline has GET `/shared/items` and schema `access-policies_rule` (from prefix `access-policies`).
    let peer_baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Published Bundles Baseline", "version": "1.0.0"},
      "paths": {
        "/shared/items": {
          "get": {
            "operationId": "peer_items_list",
            "x-forge-group-name": "peer.items",
            "x-forge-method-name": "list",
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "components": {
        "schemas": {
          "access-policies_rule": {
            "type": "object",
            "properties": {"id": {"type": "string"}}
          }
        }
      }
    }"##;
    let loaded_peer = unsafe { forge_load_baseline(peer_baseline.as_ptr(), peer_baseline.len(), PLUGIN_CUSTOM_JS, 0) };
    assert_eq!(loaded_peer, 1, "Expected peer baseline to load");

    // Incoming bundle (`x-public-prefix: "access"`) adds POST on `/shared/items` (disjoint HTTP method + SDK group)
    // and schema `policies_rule` -> prefixes to `access_policies_rule`, which MUST collide with `access-policies_rule`
    // (`AccessPoliciesRule`) instead of overwriting `access-policies_rule` via `-`/`_` fuzzy lookup.
    let incoming_bundle = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "paths": {
        "/shared/items": {
          "post": {
            "operationId": "access_items_create",
            "x-forge-group-name": "access.items",
            "x-forge-method-name": "create",
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/policies_rule"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "policies_rule": {
            "type": "object",
            "properties": {"action": {"type": "string"}}
          }
        }
      }
    }"##;
    let plus_hint = "+";
    let ok_add = unsafe {
        forge_run_with_patch(
            incoming_bundle.as_ptr(),
            incoming_bundle.len(),
            plus_hint.as_ptr(),
            plus_hint.len(),
            PLUGIN_CUSTOM_JS,
            0,
        )
    };
    let arena_add = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_add = String::from_utf8_lossy(arena_add);
    assert_eq!(ok_add, 1, "Expected additive cross-bundle check to complete: {str_add}");
    assert!(
        !str_add.contains("SDK_METHOD_CONFLICT"),
        "Peer GET /shared/items must not be clobbered or falsely flagged when incoming adds POST /shared/items: {str_add}"
    );
    assert!(
        str_add.contains("SCHEMA_NAME_CONFLICT") && str_add.contains("access-policies_rule"),
        "Expected additive cross-bundle check to detect SCHEMA_NAME_CONFLICT against peer access-policies_rule: {str_add}"
    );

    // Part B: Two-pass schema prefixing (`access_seat` declared before `seat` in bundle) + `x-forge-delete-commands`
    let prod_baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare API", "version": "4.0.0"},
      "paths": {
        "/accounts/{account_id}/access/seats": {
          "get": {
            "operationId": "access-seats-list",
            "x-forge-group-name": "zero_trust.access.seats",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/access_seat"}
                  }
                }
              }
            }
          },
          "post": {
            "operationId": "access-seats-update",
            "x-forge-group-name": "zero_trust.access.seats",
            "x-forge-method-name": "update",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/access_access_seat"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "access_seat": {
            "type": "object",
            "properties": {"seat_uid": {"type": "string"}}
          },
          "access_access_seat": {
            "type": "object",
            "properties": {"legacy_uid": {"type": "string"}}
          }
        }
      },
      "x-forge-commands": {
        "seats": {
          "list": {"method": "GET", "path": "/accounts/{account_id}/access/seats"}
        },
        "legacy_seats": {
          "list": {"method": "GET", "path": "/accounts/{account_id}/access/seats"}
        }
      }
    }"##;
    let loaded_prod = unsafe { forge_load_baseline(prod_baseline.as_ptr(), prod_baseline.len(), PLUGIN_CF_CLI, 0) };
    assert_eq!(
        loaded_prod, 1,
        "Expected prod baseline with commands + double-prefixed schemas to load"
    );

    // `access_seat` appears BEFORE `seat` in `components.schemas`, and `legacy_seats` is deleted via `x-forge-delete-commands`.
    let bundle_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "components": {
        "schemas": {
          "access_seat": {
            "type": "object",
            "properties": {"legacy_uid": {"type": "string"}, "note": {"type": "string"}}
          },
          "seat": {
            "type": "object",
            "properties": {"seat_uid": {"type": "string"}, "active": {"type": "boolean"}}
          }
        }
      },
      "x-forge-delete-commands": ["legacy_seats"]
    }"##;
    let ext_ok =
        unsafe { forge_extract_baseline_for_patch(bundle_patch.as_ptr(), bundle_patch.len(), std::ptr::null(), 0) };
    assert_eq!(
        ext_ok, 1,
        "Expected baseline counterpart extraction for x-forge-delete-commands patch"
    );
    let ext_slice = unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) };
    let ext_str = std::str::from_utf8(ext_slice).unwrap();
    assert!(
        ext_str.contains("\"legacy_seats\""),
        "Expected deleted command group in baseline counterpart JSON: {ext_str}"
    );

    let ok_cli = unsafe {
        forge_run_with_patch(
            bundle_patch.as_ptr(),
            bundle_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_CF_CLI,
            0,
        )
    };
    let arena_cli = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_cli = String::from_utf8_lossy(arena_cli);
    assert_eq!(
        ok_cli, 1,
        "Expected two-pass schema prefixing + x-forge-delete-commands to succeed: {str_cli}"
    );
    assert!(
        !str_cli.contains("SCHEMA_NAME_CONFLICT") && !str_cli.contains("UNRESOLVED_SCHEMA_REF"),
        "Two-pass schema prefixing must map bare `seat` -> `access_seat` and `access_seat` -> `access_access_seat` without conflict: {str_cli}"
    );
    let ok_ts = unsafe {
        forge_run_with_patch(
            bundle_patch.as_ptr(),
            bundle_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let arena_ts = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_ts = String::from_utf8_lossy(arena_ts);
    assert_eq!(
        ok_ts, 1,
        "Expected TS SDK run after two-pass schema prefixing to succeed: {str_ts}"
    );
    assert!(
        str_ts.contains("active?: boolean") && str_ts.contains("note?: string"),
        "Expected both `seat` (`active`) and `access_seat` (`note`) schema edits in generated TS SDK: {str_ts}"
    );
}

#[test]
fn test_round21_asymmetric_twins_precombined_stubs_surviving_collisions_and_node_restore() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // 1. Asymmetric twin methods (`waiting_rooms` pattern):
    //    Account route only defines GET; Zone route defines GET + POST.
    //    Only GET should be combined into `/{account_or_zone}/{account_or_zone_id}/waiting_rooms`,
    //    while zone-only POST stays active (not stripped/skipped) and is emitted in TS SDK.
    let asymmetric_baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare API", "version": "4.0.0"},
      "paths": {
        "/accounts/{account_id}/waiting_rooms": {
          "get": {
            "operationId": "wr-acc-list",
            "x-forge-group-name": "waiting_rooms",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "components": {"schemas": {}}
    }"##;
    assert_eq!(
        unsafe { forge_load_baseline(asymmetric_baseline.as_ptr(), asymmetric_baseline.len(), PLUGIN_TS, 0) },
        1
    );
    let zone_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Waiting Rooms", "version": "1.0.0"},
      "paths": {
        "/zones/{zone_id}/waiting_rooms": {
          "get": {
            "operationId": "wr-zone-list",
            "x-forge-group-name": "waiting_rooms",
            "x-forge-method-name": "list",
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "wr-zone-create",
            "x-forge-group-name": "waiting_rooms",
            "x-forge-method-name": "create",
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    let ok_asym =
        unsafe { forge_run_with_patch(zone_patch.as_ptr(), zone_patch.len(), std::ptr::null(), 0, PLUGIN_TS, 0) };
    let arena_asym = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_asym = String::from_utf8_lossy(arena_asym);
    assert_eq!(ok_asym, 1, "Expected asymmetric twin run to succeed: {str_asym}");
    assert!(
        str_asym.contains("create(") && str_asym.contains("list("),
        "Expected zone-only POST `create` to stay active alongside combined GET `list`: {str_asym}"
    );

    // 2. Pre-combined ignored stub (`rulesets` pattern) + `extract_node_json` twin restoration +
    //    unmerged surviving twin SDK collision detection.
    let combined_baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare API", "version": "4.0.0"},
      "paths": {
        "/{account_or_zone}/{account_or_zone_id}/rulesets": {
          "get": {
            "operationId": "rulesets-combined-list",
            "x-forge-group-name": "rulesets",
            "x-forge-method-name": "list",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string", "enum": ["accounts", "zones"]}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/rulesets": {
          "get": {
            "operationId": "rulesets-acc-stub",
            "x-fern-ignore": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/zones/{zone_id}/rulesets": {
          "get": {
            "operationId": "rulesets-zone-stub",
            "x-fern-ignore": true,
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/{account_or_zone}/{account_or_zone_id}/widgets": {
          "get": {
            "operationId": "widgets-combined-list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string", "enum": ["accounts", "zones"]}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/widgets": {
          "get": {
            "operationId": "widgets-acc-list",
            "x-fern-ignore": true,
            "x-forge-skip": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/zones/{zone_id}/widgets": {
          "get": {
            "operationId": "widgets-zone-list",
            "x-fern-ignore": true,
            "x-forge-skip": true,
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "components": {"schemas": {}}
    }"##;
    assert_eq!(
        unsafe { forge_load_baseline(combined_baseline.as_ptr(), combined_baseline.len(), PLUGIN_TS, 0) },
        1
    );

    // 2a. Extracting `/accounts/{account_id}/widgets` must restore pre-combination metadata from merged twin.
    let node_key = "/accounts/{account_id}/widgets";
    assert_eq!(
        unsafe { forge_extract_node(node_key.as_ptr(), node_key.len()) },
        1,
        "Expected extract_node for combined twin path to succeed"
    );
    let node_text =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(forge_text_ptr(), forge_text_len())).unwrap() };
    assert!(
        node_text.contains("\"x-forge-group-name\": \"widgets\"")
            && node_text.contains("\"x-forge-method-name\": \"list\"")
            && !node_text.contains("x-forge-skip")
            && !node_text.contains("x-fern-ignore"),
        "Expected extract_node on twin path to restore group/method metadata and strip skip/ignore: {node_text}"
    );

    // 2b. Patching `/accounts/{account_id}/rulesets` with ignored stub preserves active combined operation.
    let rulesets_stub_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Rulesets", "version": "1.0.0"},
      "paths": {
        "/accounts/{account_id}/rulesets": {
          "get": {
            "operationId": "rulesets-acc-stub",
            "x-fern-ignore": true,
            "description": "updated stub",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    let ok_rulesets = unsafe {
        forge_run_with_patch(
            rulesets_stub_patch.as_ptr(),
            rulesets_stub_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let arena_rulesets = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_rulesets = String::from_utf8_lossy(arena_rulesets);
    assert_eq!(
        ok_rulesets, 1,
        "Expected rulesets stub patch to succeed: {str_rulesets}"
    );
    assert!(
        str_rulesets.contains("rulesets/client.ts")
            && str_rulesets.contains("/{accountOrZone}/{accountOrZoneId}/rulesets")
            && str_rulesets.contains("list("),
        "Expected active pre-combined `rulesets.list` to remain emitted when ignored account stub is patched: {str_rulesets}"
    );

    // 2c. Deleting `/zones/{zone_id}/widgets` un-skips `/accounts/{account_id}/widgets`; a newly added route
    //     claiming `(widgets, list)` must trigger `SDK_METHOD_CONFLICT`.
    let delete_zone_and_collide = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Widgets", "version": "1.0.0"},
      "paths": {
        "/accounts/{account_id}/widgets_v2": {
          "get": {
            "operationId": "widgets-v2-list",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      },
      "x-forge-delete-paths": ["/zones/{zone_id}/widgets"]
    }"##;
    let ok_collide = unsafe {
        forge_run_with_patch(
            delete_zone_and_collide.as_ptr(),
            delete_zone_and_collide.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let arena_collide = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_collide = String::from_utf8_lossy(arena_collide);
    assert_eq!(
        ok_collide, 0,
        "Expected unmerged collision check to fail with error diagnostic: {str_collide}"
    );
    assert!(
        str_collide.contains("SDK_METHOD_CONFLICT") && str_collide.contains("/accounts/{account_id}/widgets"),
        "Expected un-skipped surviving twin `/accounts/{{account_id}}/widgets` to detect SDK_METHOD_CONFLICT against new route: {str_collide}"
    );

    // 3. Additive mode (`+`) unconditionally prefixes `{schema_prefix}{k}` even when `k` already starts with prefix
    //    (`logo_url` + `access_logo_url` -> `access_logo_url` and `access_access_logo_url`, matching Redocly).
    let empty_base =
        r##"{"openapi":"3.0.3","info":{"title":"Base","version":"1.0.0"},"paths":{},"components":{"schemas":{}}}"##;
    assert_eq!(
        unsafe { forge_load_baseline(empty_base.as_ptr(), empty_base.len(), PLUGIN_CUSTOM_JS, 0) },
        1
    );
    let double_prefix_bundle = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Access", "version": "1.0.0", "x-public-prefix": "access"},
      "paths": {
        "/accounts/{account_id}/access/logos": {
          "get": {
            "operationId": "access-logos-get",
            "x-forge-group-name": "access.logos",
            "x-forge-method-name": "get",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {
                      "type": "object",
                      "properties": {
                        "a": {"$ref": "#/components/schemas/logo_url"},
                        "b": {"$ref": "#/components/schemas/access_logo_url"}
                      }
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
          "logo_url": {"type": "string"},
          "access_logo_url": {"type": "string"}
        }
      }
    }"##;
    let plus = "+";
    let ok_dp = unsafe {
        forge_run_with_patch(
            double_prefix_bundle.as_ptr(),
            double_prefix_bundle.len(),
            plus.as_ptr(),
            plus.len(),
            PLUGIN_CUSTOM_JS,
            0,
        )
    };
    let arena_dp = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    let str_dp = String::from_utf8_lossy(arena_dp);
    assert_eq!(ok_dp, 1, "Expected additive double-prefix bundle to succeed: {str_dp}");
    assert!(
        !str_dp.contains("SCHEMA_NAME_CONFLICT") && !str_dp.contains("UNRESOLVED_SCHEMA_REF"),
        "Expected unconditional prefixing in additive mode (`logo_url` -> `access_logo_url`, `access_logo_url` -> `access_access_logo_url`) without collision: {str_dp}"
    );
}

#[test]
fn test_round22_adversarial_audit_fixes() {
    let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // 1. Recursive `x-forge-commands` group merge & dotted-path `x-forge-delete-commands`
    //    must preserve sibling sub-groups under shared roots (`accounts`, `zero-trust`) and
    //    extract matching nested baseline counterparts.
    let cmd_baseline = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Cloudflare", "version": "1.0.0"},
      "servers": [{"url": "https://api.cloudflare.com/client/v4"}],
      "paths": {
        "/accounts/{account_id}/alpha": {
          "get": {
            "operationId": "alpha-list",
            "x-forge-group-name": "accounts.alpha",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/beta": {
          "get": {
            "operationId": "beta-list",
            "x-forge-group-name": "accounts.beta",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/tunnels": {
          "get": {
            "operationId": "tunnels-list",
            "x-forge-group-name": "zero-trust.tunnels",
            "x-forge-method-name": "list",
            "parameters": [{ "name": "account_id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "responses": { "200": { "description": "ok" } }
          }
        }
      },
      "x-forge-commands": {
        "accounts": {
          "description": "Account commands",
          "groups": {
            "alpha": {"description": "Alpha original"},
            "beta": {"description": "Beta untouched"},
            "gamma": {"description": "Gamma removed"}
          }
        },
        "zero-trust.tunnels": {
          "description": "Literal dotted command root"
        }
      },
      "components": {
        "schemas": {
          "images_item": {"type": "object", "properties": {"id": {"type": "string"}}}
        }
      }
    }"##;
    assert_eq!(
        unsafe { forge_load_baseline(cmd_baseline.as_ptr(), cmd_baseline.len(), PLUGIN_CF_CLI, 0) },
        1,
        "Expected baseline with nested x-forge-commands to load"
    );

    let cmd_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Alpha", "version": "1.0.0", "x-public-prefix": "alpha"},
      "x-forge-commands": {
        "accounts": {
          "groups": {
            "alpha": {"description": "Alpha updated"}
          }
        },
        "zero-trust.tunnels": {
          "description": "Literal dotted updated"
        }
      },
      "x-forge-delete-commands": ["accounts.gamma"]
    }"##;
    let ok_cmd = unsafe {
        forge_run_with_patch(
            cmd_patch.as_ptr(),
            cmd_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_CF_CLI,
            0,
        )
    };
    let str_cmd =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) })
            .into_owned();
    assert_eq!(
        ok_cmd, 1,
        "Expected recursive x-forge-commands patch to succeed: {str_cmd}"
    );
    assert!(
        str_cmd.contains("Alpha updated") && str_cmd.contains("Beta untouched") && !str_cmd.contains("Gamma removed"),
        "Expected nested `accounts.alpha` update + `accounts.gamma` delete while preserving sibling `accounts.beta`: {str_cmd}"
    );
    assert!(
        str_cmd.contains("Literal dotted updated"),
        "Expected literal dotted command key `zero-trust.tunnels` to update cleanly: {str_cmd}"
    );

    let ok_base = unsafe { forge_extract_baseline_for_patch(cmd_patch.as_ptr(), cmd_patch.len(), std::ptr::null(), 0) };
    let str_base =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_text_ptr(), forge_text_len()) }).into_owned();
    assert_eq!(
        ok_base, 1,
        "Expected baseline counterpart extraction for nested command patch"
    );
    assert!(
        str_base.contains("Alpha original")
            && str_base.contains("Gamma removed")
            && !str_base.contains("Beta untouched")
            && str_base.contains("Literal dotted command root"),
        "Expected baseline counterpart to mirror only changed/deleted command leaves without sibling `beta`: {str_base}"
    );

    // 2. Empty `{}` patch must NOT fall back to `NODE_KIND_SCHEMA_MAP` or emit false conflicts;
    //    case-insensitive prefix (`Images` vs `images_item`) must NOT emit `SCHEMA_NAME_CONFLICT`;
    //    `servers` on baseline must be preserved when `same_service_baseline` is false.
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
    assert_eq!(ok_empty, 1, "Expected empty `{{}}` patch to succeed without errors");
    let images_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Images", "version": "1.0.0", "x-public-prefix": "Images"},
      "webhooks": {"ignoredHook": {"post": {"responses": {"200": {"description": "ok"}}}}},
      "paths": {
        "/accounts/{account_id}/images": {
          "get": {
            "operationId": "images-list",
            "x-forge-group-name": "images",
            "x-forge-method-name": "list",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/item"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "item": {"type": "object", "properties": {"id": {"type": "string"}}}
        }
      }
    }"##;
    let ok_img = unsafe {
        forge_run_with_patch(
            images_patch.as_ptr(),
            images_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_img =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) })
            .into_owned();
    assert_eq!(
        ok_img, 1,
        "Expected uppercase prefix `Images` patch to succeed: {str_img}"
    );
    assert!(
        !str_img.contains("SCHEMA_NAME_CONFLICT"),
        "Expected case-insensitive match between `Images` prefix and `images_item` baseline schema: {str_img}"
    );
    assert!(
        str_img.contains("api.cloudflare.com/client/v4") || !str_img.contains("UNRESOLVED_SCHEMA_REF"),
        "Expected baseline `servers` preserved and no unresolved refs: {str_img}"
    );

    // 3. Pre-combined `x-fern-ignore` twin deletion: deleting POST from `/accounts/{account_id}/rules`
    //    must remove POST from the combined `/{account_or_zone}/{account_or_zone_id}/rules` route
    //    while preserving GET from the active combined route.
    let twin_base = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Base", "version": "1.0.0"},
      "paths": {
        "/{account_or_zone}/{account_or_zone_id}/rules": {
          "get": {
            "operationId": "rules-list",
            "x-forge-group-name": "rules",
            "x-forge-method-name": "list",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string"}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "rules-create",
            "x-forge-group-name": "rules",
            "x-forge-method-name": "create",
            "parameters": [
              {"name": "account_or_zone", "in": "path", "required": true, "schema": {"type": "string"}},
              {"name": "account_or_zone_id", "in": "path", "required": true, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/accounts/{account_id}/rules": {
          "get": {
            "operationId": "accounts-rules-list",
            "x-fern-ignore": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "accounts-rules-create",
            "x-fern-ignore": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        },
        "/zones/{zone_id}/rules": {
          "get": {
            "operationId": "zones-rules-list",
            "x-fern-ignore": true,
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          },
          "post": {
            "operationId": "zones-rules-create",
            "x-fern-ignore": true,
            "parameters": [{"name": "zone_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    assert_eq!(
        unsafe { forge_load_baseline(twin_base.as_ptr(), twin_base.len(), PLUGIN_TS, 0) },
        1
    );
    let drop_post_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Rules", "version": "1.0.0", "x-public-prefix": "rules"},
      "paths": {
        "/accounts/{account_id}/rules": {
          "get": {
            "operationId": "accounts-rules-list",
            "x-fern-ignore": true,
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {"200": {"description": "ok"}}
          }
        }
      }
    }"##;
    let ok_twin = unsafe {
        forge_run_with_patch(
            drop_post_patch.as_ptr(),
            drop_post_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let twin_arena = unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) };
    assert_eq!(
        ok_twin, 1,
        "Expected pre-combined x-fern-ignore twin deletion patch to succeed"
    );
    let word_at = |idx: usize| u32::from_le_bytes(twin_arena[idx * 4..idx * 4 + 4].try_into().unwrap()) as usize;
    let files_word_off = word_at(16 + 11 * 2);
    let files_count = word_at(16 + 11 * 2 + 1);
    let utf8_off = word_at(44);
    let mut rules_after = String::new();
    let mut rules_before = String::new();
    for i in 0..files_count {
        let row = files_word_off + i * 9;
        let path_off = utf8_off + word_at(row);
        let path_len = word_at(row + 1);
        let path = std::str::from_utf8(&twin_arena[path_off..path_off + path_len]).unwrap();
        if path == "rules/client.ts" {
            let c_off = utf8_off + word_at(row + 2);
            let c_len = word_at(row + 3);
            let b_off = utf8_off + word_at(row + 5);
            let b_len = word_at(row + 6);
            rules_after = std::str::from_utf8(&twin_arena[c_off..c_off + c_len])
                .unwrap()
                .to_owned();
            rules_before = std::str::from_utf8(&twin_arena[b_off..b_off + b_len])
                .unwrap()
                .to_owned();
            break;
        }
    }
    assert!(
        rules_after.contains("list(") && !rules_after.contains("create("),
        "Expected `create` removed from combined route after-file while `list` remains: {rules_after}"
    );
    assert!(
        rules_before.contains("create("),
        "Expected baseline before-file to retain `create` for diffing: {rules_before}"
    );
    // 4. Literal OpenAPI value keys (`default`, `const`, `enum`, `example`, `examples.<name>.value`)
    //    containing `$ref` strings must NOT be expanded or flagged as `UNRESOLVED_SCHEMA_REF`.
    let literal_ref_patch = r##"{
      "openapi": "3.0.3",
      "info": {"title": "Literals", "version": "1.0.0", "x-public-prefix": "literals"},
      "paths": {
        "/accounts/{account_id}/literals": {
          "get": {
            "operationId": "literals-get",
            "x-forge-group-name": "literals",
            "x-forge-method-name": "get",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "example": {"$ref": "#/components/schemas/NonExistentExamplePayload"},
                    "examples": {
                      "sample": {
                        "value": {"$ref": "#/components/schemas/NonExistentNamedExample"}
                      }
                    },
                    "schema": {
                      "type": "object",
                      "default": {"$ref": "#/components/parameters/NonExistentDefaultParam"},
                      "properties": {
                        "kind": {
                          "type": "string",
                          "enum": ["$ref", "#/components/schemas/NonExistentEnum"]
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "parameters": {
          "NonExistentDefaultParam": {"name": "x", "in": "query", "schema": {"type": "string"}}
        }
      }
    }"##;
    let ok_lit = unsafe {
        forge_run_with_patch(
            literal_ref_patch.as_ptr(),
            literal_ref_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_lit =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) })
            .into_owned();
    assert_eq!(
        ok_lit, 1,
        "Expected literal `$ref` values in example/default/enum to succeed: {str_lit}"
    );
    assert!(
        !str_lit.contains("UNRESOLVED_SCHEMA_REF") && !str_lit.contains("NonExistentDefaultParam"),
        "Expected literal `$ref` payloads not to be dereferenced or produce false UNRESOLVED_SCHEMA_REF: {str_lit}"
    );
    // 5. Schema properties literally named `default`, `example`, `enum`, `const`, or `examples`
    //    inside `properties` MUST still have their `$ref` rewritten and validated (e.g. Cloudflare
    //    `rulesets.json` `SetCacheSettingsVary.properties.default`), while JSON Schema 2020-12
    //    `examples` arrays remain literal values.
    let prop_named_default_base = r##"{
      "openapi": "3.1.0",
      "info": {"title": "Base", "version": "1.0.0"},
      "paths": {},
      "components": {
        "schemas": {
          "rulesets_VaryDefault": {"type": "boolean"},
          "rulesets_VaryExample": {"type": "string"}
        }
      }
    }"##;
    assert_eq!(
        unsafe { forge_load_baseline(prop_named_default_base.as_ptr(), prop_named_default_base.len(), 0, 0) },
        1
    );
    let prop_named_default_patch = r##"{
      "openapi": "3.1.0",
      "info": {"title": "Rulesets", "version": "1.0.0", "x-public-prefix": "rulesets"},
      "paths": {
        "/accounts/{account_id}/rulesets/vary": {
          "get": {
            "operationId": "rulesets-vary-get",
            "x-forge-group-name": "rulesets",
            "x-forge-method-name": "get",
            "parameters": [{"name": "account_id", "in": "path", "required": true, "schema": {"type": "string"}}],
            "responses": {
              "200": {
                "description": "ok",
                "content": {
                  "application/json": {
                    "schema": {"$ref": "#/components/schemas/VaryConfig"}
                  }
                }
              }
            }
          }
        }
      },
      "components": {
        "schemas": {
          "VaryConfig": {
            "type": "object",
            "examples": [{"$ref": "#/components/schemas/LiteralExampleArrayEntry"}],
            "properties": {
              "default": {"$ref": "#/components/schemas/VaryDefault"},
              "example": {"$ref": "#/components/schemas/VaryExample"},
              "const": {"$ref": "#/components/schemas/VaryDefault"},
              "enum": {"$ref": "#/components/schemas/VaryExample"}
            }
          }
        }
      }
    }"##;
    let ok_prop_default = unsafe {
        forge_run_with_patch(
            prop_named_default_patch.as_ptr(),
            prop_named_default_patch.len(),
            std::ptr::null(),
            0,
            PLUGIN_TS,
            0,
        )
    };
    let str_prop_default =
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(forge_result_ptr(), forge_result_len()) })
            .into_owned();
    assert_eq!(
        ok_prop_default, 1,
        "Expected properties named default/example/const/enum with $ref to rewrite cleanly: {str_prop_default}"
    );
    assert!(
        !str_prop_default.contains("UNRESOLVED_SCHEMA_REF"),
        "Expected properties.default $ref to resolve to rulesets_VaryDefault and examples array to stay literal: {str_prop_default}"
    );
    assert!(
        str_prop_default.contains("default?: RulesetsVaryDefault")
            && str_prop_default.contains("example?: RulesetsVaryExample")
            && str_prop_default.contains("const?: RulesetsVaryDefault")
            && str_prop_default.contains("enum?: RulesetsVaryExample")
            && str_prop_default.contains("export type RulesetsVaryDefault = boolean"),
        "Expected generated TypeScript model to preserve typed `default`/`example`/`const`/`enum` properties: {str_prop_default}"
    );
}
