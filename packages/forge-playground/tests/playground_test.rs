use forge_web_wasm::{
    arena::{ARENA_MAGIC, DiffStatus},
    forge_extract_node, forge_load_baseline, forge_nodes_len, forge_result_len, forge_result_ptr, forge_run_with_patch,
    forge_text_len, forge_text_ptr,
    plugins::{PLUGIN_CAPNWEB, PLUGIN_INSPECTOR, PLUGIN_TS},
};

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
}
