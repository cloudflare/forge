use std::sync::Mutex;

use forge_web_wasm::{
    arena::{ARENA_MAGIC, DiffStatus},
    forge_extract_baseline_for_patch, forge_extract_node, forge_load_baseline, forge_nodes_len, forge_result_len,
    forge_result_ptr, forge_run_with_patch, forge_text_len, forge_text_ptr,
    plugins::{PLUGIN_CAPNWEB, PLUGIN_CF_CLI, PLUGIN_INSPECTOR, PLUGIN_TS},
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
