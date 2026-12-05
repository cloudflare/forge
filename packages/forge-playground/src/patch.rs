//! Baseline indexing, replacement node auto-detection, live patching into the full
//! `api-schemas` baseline, and full-picture conflict/diagnostic analysis.

use crate::arena::{ArenaDiagnostic, BaselineNodeEntry, DiagnosticSeverity};
use forge::{Forge, Name};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, value::RawValue};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Deref;
use std::sync::Arc;

/// Reference-counted `RawValue` so cloning `FastOpenApiDoc` on each patch is O(N) pointer increments
/// instead of copying 28.7 MB of heap strings on every keystroke.
#[derive(Clone, Debug)]
pub struct SharedRawValue(Arc<RawValue>);

impl SharedRawValue {
    #[inline]
    pub fn from_raw_box(b: Box<RawValue>) -> Self {
        Self(Arc::from(b))
    }

    #[inline]
    pub fn from_string(s: String) -> Result<Self, serde_json::Error> {
        RawValue::from_string(s).map(Self::from_raw_box)
    }

    #[inline]
    pub fn from_value<T: Serialize>(v: &T) -> Result<Self, serde_json::Error> {
        serde_json::value::to_raw_value(v).map(Self::from_raw_box)
    }
}

impl Deref for SharedRawValue {
    type Target = RawValue;
    #[inline]
    fn deref(&self) -> &RawValue {
        &self.0
    }
}

impl Serialize for SharedRawValue {
    #[inline]
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for SharedRawValue {
    #[inline]
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Box::<RawValue>::deserialize(deserializer).map(Self::from_raw_box)
    }
}

pub const NODE_KIND_NONE: u32 = 0;
pub const NODE_KIND_FULL_SPEC: u32 = 1;
pub const NODE_KIND_SERVICE_BUNDLE: u32 = 2;
pub const NODE_KIND_PARTIAL_OPENAPI: u32 = 3;
pub const NODE_KIND_PATH_ITEM_MAP: u32 = 4;
pub const NODE_KIND_SINGLE_PATH_ITEM: u32 = 5;
pub const NODE_KIND_SINGLE_OPERATION: u32 = 6;
pub const NODE_KIND_SCHEMA_MAP: u32 = 7;
pub const NODE_KIND_SINGLE_SCHEMA: u32 = 8;

const HTTP_METHODS: &[&str] = &[
    "get", "put", "post", "delete", "options", "head", "patch", "trace", "query", "connect",
];

#[derive(Clone, Debug)]
pub struct OperationMeta {
    pub path: String,
    pub method: String,
    pub group_norm: String,
    pub group_display: String,
    pub method_raw: String,
    pub method_norm: String,
    pub operation_id: String,
    pub ignored: bool,
}

#[derive(Default, Deserialize, Serialize, Clone)]
pub struct FastComponents {
    #[serde(default)]
    pub schemas: BTreeMap<String, SharedRawValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<SharedRawValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responses: Option<SharedRawValue>,
    #[serde(default, rename = "requestBodies", skip_serializing_if = "Option::is_none")]
    pub request_bodies: Option<SharedRawValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<SharedRawValue>,
    #[serde(default, rename = "pathItems", skip_serializing_if = "Option::is_none")]
    pub path_items: Option<SharedRawValue>,
    #[serde(default, rename = "securitySchemes", skip_serializing_if = "Option::is_none")]
    pub security_schemes: Option<SharedRawValue>,
}

#[derive(Default, Clone)]
pub struct FastOpenApiDoc {
    pub openapi: Option<SharedRawValue>,
    pub info: Option<SharedRawValue>,
    pub servers: Option<SharedRawValue>,
    pub paths: BTreeMap<String, SharedRawValue>,
    pub webhooks: Option<SharedRawValue>,
    pub components: Option<FastComponents>,
    pub commands: Option<BTreeMap<String, SharedRawValue>>,
    pub security: Option<SharedRawValue>,
    pub tags: Option<SharedRawValue>,
    pub external_docs: Option<SharedRawValue>,
    pub extra: BTreeMap<String, SharedRawValue>,
}

impl Serialize for FastOpenApiDoc {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        if let Some(v) = &self.openapi {
            map.serialize_entry("openapi", v)?;
        }
        if let Some(v) = &self.info {
            map.serialize_entry("info", v)?;
        }
        if let Some(v) = &self.servers {
            map.serialize_entry("servers", v)?;
        }
        map.serialize_entry("paths", &self.paths)?;
        if let Some(v) = &self.webhooks {
            map.serialize_entry("webhooks", v)?;
        }
        if let Some(v) = &self.components {
            map.serialize_entry("components", v)?;
        }
        if let Some(v) = &self.commands {
            map.serialize_entry("x-forge-commands", v)?;
        }
        if let Some(v) = &self.security {
            map.serialize_entry("security", v)?;
        }
        if let Some(v) = &self.tags {
            map.serialize_entry("tags", v)?;
        }
        if let Some(v) = &self.external_docs {
            map.serialize_entry("externalDocs", v)?;
        }
        for (k, v) in &self.extra {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for FastOpenApiDoc {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DocVisitor;
        impl<'de> serde::de::Visitor<'de> for DocVisitor {
            type Value = FastOpenApiDoc;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an OpenAPI JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut doc = FastOpenApiDoc::default();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "openapi" => doc.openapi = map.next_value()?,
                        "info" => doc.info = map.next_value()?,
                        "servers" => doc.servers = map.next_value()?,
                        "paths" => doc.paths = map.next_value()?,
                        "webhooks" => doc.webhooks = map.next_value()?,
                        "components" => doc.components = map.next_value()?,
                        "x-forge-commands" => doc.commands = map.next_value()?,
                        "security" => doc.security = map.next_value()?,
                        "tags" => doc.tags = map.next_value()?,
                        "externalDocs" => doc.external_docs = map.next_value()?,
                        _ => {
                            doc.extra.insert(key, map.next_value()?);
                        }
                    }
                }
                Ok(doc)
            }
        }
        deserializer.deserialize_map(DocVisitor)
    }
}

pub struct BaselineState {
    pub raw_doc: FastOpenApiDoc,
    pub normalized_doc: FastOpenApiDoc,
    pub raw_len: usize,
    pub has_legacy_ext: bool,
    pub nodes: Vec<BaselineNodeEntry>,
    pub operations: Vec<OperationMeta>,
    pub ops_by_group_method: HashMap<(String, String), Vec<usize>>,
    pub schemas_by_norm: HashMap<String, Vec<String>>,
    pub paths_by_group: HashMap<String, Vec<String>>,
    pub model_groups: HashMap<String, String>,
    pub schema_props: Vec<(String, Vec<String>)>,
    pub parse_ms: u32,
}

pub struct PatchOutcome {
    pub detected_kind: u32,
    pub target_summary: String,
    pub patched_json: String,
    pub pre_normalized: bool,
    pub diagnostics: Vec<ArenaDiagnostic>,
}

fn norm_words(s: &str) -> String {
    Name::new(s).words().join(" ")
}

fn norm_group(v: &Value) -> Option<(String, String)> {
    match v {
        Value::String(s) => {
            if s.is_empty() {
                return Some((String::new(), String::new()));
            }
            let parts: Vec<String> = s.split('.').map(norm_words).collect();
            if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
                None
            } else {
                Some((parts.join("."), s.clone()))
            }
        }
        Value::Array(arr) => {
            if arr.is_empty() {
                return Some((String::new(), String::new()));
            }
            let mut norm_parts = Vec::with_capacity(arr.len());
            let mut disp_parts = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str()?;
                let nw = norm_words(s);
                if nw.is_empty() {
                    return None;
                }
                norm_parts.push(nw);
                disp_parts.push(s.to_owned());
            }
            Some((norm_parts.join("."), disp_parts.join(".")))
        }
        _ => None,
    }
}

struct ResolvedOpRoute {
    group_norm: String,
    group_display: String,
    method_raw: String,
    method_norm: String,
    method_ptr_suffix: &'static str,
}

fn format_sdk_method_label(group_display: &str, method_raw: &str) -> String {
    if group_display.is_empty() {
        method_raw.to_owned()
    } else {
        format!("{group_display}.{method_raw}")
    }
}

/// Resolves an OpenAPI operation's SDK `(group, method)` route using Forge's exact
/// `src/link.rs` precedence:
/// 1. Non-empty `x-forge-method-name` (or `x-fern-sdk-method-name`), paired with optional
///    `x-forge-group-name` (or `x-fern-sdk-group-name`; omitted/empty means root group).
/// 2. Fallback to `operationId` (`rsplit_once('.')` into `(groups, method)`, or root `method`).
fn resolve_operation_sdk_route(
    op_obj: &Map<String, Value>,
    http_method: &str,
    path_key: &str,
    op_ptr: &str,
    mut diagnostics: Option<&mut Vec<ArenaDiagnostic>>,
) -> Option<ResolvedOpRoute> {
    let (raw_group, group_key) = if let Some(v) = op_obj.get("x-forge-group-name") {
        (Some(v), "x-forge-group-name")
    } else if let Some(v) = op_obj.get("x-fern-sdk-group-name") {
        (Some(v), "x-fern-sdk-group-name")
    } else {
        (None, "x-forge-group-name")
    };

    let (raw_method, method_key) = if let Some(v) = op_obj.get("x-forge-method-name") {
        (v.as_str(), "x-forge-method-name")
    } else if let Some(v) = op_obj.get("x-fern-sdk-method-name") {
        (v.as_str(), "x-fern-sdk-method-name")
    } else {
        (None, "x-forge-method-name")
    };

    if let Some(m_str) = raw_method
        && !m_str.is_empty()
    {
        let (group_norm, group_display) = match raw_group {
            None | Some(Value::Null) => (String::new(), String::new()),
            Some(g_val) => {
                let Some(pair) = norm_group(g_val) else {
                    if let Some(diags) = diagnostics.as_deref_mut() {
                        diags.push(ArenaDiagnostic {
                            severity: DiagnosticSeverity::Error,
                            code: "INVALID_SDK_GROUP_NAME".to_owned(),
                            message: format!(
                                "{} {}: `{group_key}` has a segment with no letters or digits.",
                                http_method.to_uppercase(),
                                path_key
                            ),
                            json_pointer: format!("{op_ptr}/{group_key}"),
                            related_pointer: String::new(),
                        });
                    }
                    return None;
                };
                pair
            }
        };
        let method_norm = norm_words(m_str);
        if method_norm.is_empty() {
            if let Some(diags) = diagnostics.as_deref_mut() {
                diags.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "INVALID_SDK_METHOD_NAME".to_owned(),
                    message: format!(
                        "{} {}: `{method_key}` ('{m_str}') has no letters or digits.",
                        http_method.to_uppercase(),
                        path_key
                    ),
                    json_pointer: format!("{op_ptr}/{method_key}"),
                    related_pointer: String::new(),
                });
            }
            return None;
        }
        return Some(ResolvedOpRoute {
            group_norm,
            group_display,
            method_raw: m_str.to_owned(),
            method_norm,
            method_ptr_suffix: method_key,
        });
    }

    let has_non_empty_group_ext = match raw_group {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(arr)) => !arr.is_empty(),
        Some(_) => true,
    };
    let op_id = op_obj.get("operationId").and_then(Value::as_str).unwrap_or("");

    if has_non_empty_group_ext && let Some(diags) = diagnostics.as_deref_mut() {
        let msg = if op_id.is_empty() {
            format!(
                "{} {}: `{group_key}` is set without `x-forge-method-name` or `operationId`; operation will not generate an SDK method.",
                http_method.to_uppercase(),
                path_key
            )
        } else {
            format!(
                "{} {}: `{group_key}` is ignored when `x-forge-method-name` is omitted; Forge falls back to `operationId` ('{op_id}').",
                http_method.to_uppercase(),
                path_key
            )
        };
        diags.push(ArenaDiagnostic {
            severity: DiagnosticSeverity::Warning,
            code: "INCOMPLETE_SDK_EXTENSION".to_owned(),
            message: msg,
            json_pointer: format!("{op_ptr}/{group_key}"),
            related_pointer: String::new(),
        });
    }

    if !op_id.is_empty() {
        let (group_norm, group_display, method_raw) = match op_id.rsplit_once('.') {
            Some((groups_str, name_str)) => {
                let parts: Vec<String> = groups_str.split('.').map(norm_words).collect();
                if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
                    if let Some(diags) = diagnostics.as_deref_mut() {
                        diags.push(ArenaDiagnostic {
                            severity: DiagnosticSeverity::Error,
                            code: "INVALID_SDK_GROUP_NAME".to_owned(),
                            message: format!(
                                "{} {}: `operationId` ('{op_id}') has a group segment with no letters or digits.",
                                http_method.to_uppercase(),
                                path_key
                            ),
                            json_pointer: format!("{op_ptr}/operationId"),
                            related_pointer: String::new(),
                        });
                    }
                    return None;
                }
                (parts.join("."), groups_str.to_owned(), name_str.to_owned())
            }
            None => (String::new(), String::new(), op_id.to_owned()),
        };
        let method_norm = norm_words(&method_raw);
        if method_norm.is_empty() {
            if let Some(diags) = diagnostics.as_deref_mut() {
                diags.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "INVALID_SDK_METHOD_NAME".to_owned(),
                    message: format!(
                        "{} {}: `operationId` ('{op_id}') has a method name with no letters or digits.",
                        http_method.to_uppercase(),
                        path_key
                    ),
                    json_pointer: format!("{op_ptr}/operationId"),
                    related_pointer: String::new(),
                });
            }
            return None;
        }
        return Some(ResolvedOpRoute {
            group_norm,
            group_display,
            method_raw,
            method_norm,
            method_ptr_suffix: "operationId",
        });
    }

    if !has_non_empty_group_ext && let Some(diags) = diagnostics {
        diags.push(ArenaDiagnostic {
              severity: DiagnosticSeverity::Warning,
              code: "INCOMPLETE_SDK_EXTENSION".to_owned(),
              message: format!(
                  "{} {}: Operation has neither `operationId` nor `x-forge-method-name` and will not generate an SDK method or CLI command.",
                  http_method.to_uppercase(),
                  path_key
              ),
              json_pointer: op_ptr.to_owned(),
              related_pointer: String::new(),
          });
    }
    None
}
fn twin_route_info(path: &str) -> Option<(bool, &str)> {
    if let Some((is_zone, _param_id, subpath)) = parse_account_or_zone_subpath(path) {
        return Some((is_zone, subpath));
    }
    if let Some(seg) = path.strip_prefix("/accounts/")
        && !seg.contains('/')
        && seg.starts_with('{')
        && seg.ends_with('}')
        && seg.len() > 2
    {
        return Some((false, ""));
    }
    if let Some(seg) = path.strip_prefix("/zones/")
        && !seg.contains('/')
        && seg.starts_with('{')
        && seg.ends_with('}')
        && seg.len() > 2
    {
        return Some((true, ""));
    }
    None
}

fn parse_account_or_zone_subpath(path: &str) -> Option<(bool, &str, &str)> {
    if let Some(after) = path.strip_prefix("/accounts/") {
        let (param_seg, subpath) = after.split_once('/')?;
        if !subpath.is_empty() && param_seg.starts_with('{') && param_seg.ends_with('}') && param_seg.len() > 2 {
            return Some((false, &param_seg[1..param_seg.len() - 1], subpath));
        }
    } else if let Some(after) = path.strip_prefix("/zones/") {
        let (param_seg, subpath) = after.split_once('/')?;
        if !subpath.is_empty() && param_seg.starts_with('{') && param_seg.ends_with('}') && param_seg.len() > 2 {
            return Some((true, &param_seg[1..param_seg.len() - 1], subpath));
        }
    }
    None
}

fn merged_account_zone_counterpart_path(path: &str) -> Option<String> {
    let (_, _, subpath) = parse_account_or_zone_subpath(path)?;
    Some(format!("/{{account_or_zone}}/{{account_or_zone_id}}/{subpath}"))
}

fn find_existing_prefixed_schema_key(
    schemas: &BTreeMap<String, SharedRawValue>,
    schema_prefix: &str,
    bare_name: &str,
) -> Option<String> {
    let exact = format!("{schema_prefix}{bare_name}");
    if schemas.contains_key(&exact) {
        return Some(exact);
    }
    if bare_name.starts_with(schema_prefix) && schemas.contains_key(bare_name) {
        return Some(bare_name.to_owned());
    }
    let pfx_under = schema_prefix.replace('-', "_");
    if pfx_under != schema_prefix {
        let pfx_under_exact = format!("{pfx_under}{bare_name}");
        if schemas.contains_key(&pfx_under_exact) {
            return Some(pfx_under_exact);
        }
        if bare_name.starts_with(&pfx_under) && schemas.contains_key(bare_name) {
            return Some(bare_name.to_owned());
        }
    }
    let pfx_hyphen = schema_prefix.replace('_', "-");
    if pfx_hyphen != schema_prefix {
        let pfx_hyphen_exact = format!("{pfx_hyphen}{bare_name}");
        if schemas.contains_key(&pfx_hyphen_exact) {
            return Some(pfx_hyphen_exact);
        }
    }
    let hyphenated = format!("{schema_prefix}{}", bare_name.replace('_', "-"));
    if hyphenated != exact && schemas.contains_key(&hyphenated) {
        return Some(hyphenated);
    }
    let underscored = format!("{schema_prefix}{}", bare_name.replace('-', "_"));
    if underscored != exact && schemas.contains_key(&underscored) {
        return Some(underscored);
    }
    if pfx_under != schema_prefix {
        let both_under = format!("{pfx_under}{}", bare_name.replace('-', "_"));
        if schemas.contains_key(&both_under) {
            return Some(both_under);
        }
        let under_pfx_hyphen_bare = format!("{pfx_under}{}", bare_name.replace('_', "-"));
        if schemas.contains_key(&under_pfx_hyphen_bare) {
            return Some(under_pfx_hyphen_bare);
        }
    }
    // Case-insensitive prefix fallback (e.g. `info["x-public-prefix"]: "Images"` vs `images_*` in baseline).
    let lower_pfx = schema_prefix.to_ascii_lowercase();
    if lower_pfx != schema_prefix
        && let Some(found) = find_existing_prefixed_schema_key(schemas, &lower_pfx, bare_name)
    {
        return Some(found);
    }
    if let Some(found) = schemas.keys().find(|k| k.eq_ignore_ascii_case(&exact)) {
        return Some(found.clone());
    }
    None
}

fn split_command_path(path: &str) -> Vec<&str> {
    path.split('.').map(str::trim).filter(|s| !s.is_empty()).collect()
}

fn merge_command_object(target: &mut Map<String, Value>, patch_entry: &Map<String, Value>) {
    for (k, v) in patch_entry {
        if k == "groups"
            && let Some(patch_groups) = v.as_object()
        {
            let target_groups = target
                .entry("groups".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if !target_groups.is_object() {
                *target_groups = Value::Object(Map::new());
            }
            if let Some(tg) = target_groups.as_object_mut() {
                for (gk, gv) in patch_groups {
                    insert_command_into_map(tg, gk, gv.clone());
                }
            }
        } else {
            target.insert(k.clone(), v.clone());
        }
    }
}

fn insert_command_into_map(map: &mut Map<String, Value>, path: &str, entry_val: Value) {
    let segs = split_command_path(path);
    let Some((first, rest)) = segs.split_first() else {
        return;
    };
    let entry = map
        .entry((*first).to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    let Some(entry_obj) = entry.as_object_mut() else {
        return;
    };
    if rest.is_empty() {
        if let Value::Object(patch_obj) = entry_val {
            merge_command_object(entry_obj, &patch_obj);
        } else {
            *entry = entry_val;
        }
        return;
    }
    let groups_val = entry_obj
        .entry("groups".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !groups_val.is_object() {
        *groups_val = Value::Object(Map::new());
    }
    if let Some(groups_obj) = groups_val.as_object_mut() {
        insert_command_into_map(groups_obj, &rest.join("."), entry_val);
    }
}

fn insert_command_path(cmds: &mut BTreeMap<String, SharedRawValue>, path: &str, entry_val: Value) {
    let segs = split_command_path(path);
    let Some((root, rest)) = segs.split_first() else {
        return;
    };
    let prior_dotted = if !rest.is_empty() {
        cmds.remove(path)
            .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok())
    } else {
        None
    };
    let mut root_val = cmds
        .get(*root)
        .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()));
    if let Some(root_obj) = root_val.as_object_mut() {
        if rest.is_empty() {
            if let Value::Object(patch_obj) = entry_val {
                merge_command_object(root_obj, &patch_obj);
            } else {
                root_val = entry_val;
            }
        } else {
            let groups_val = root_obj
                .entry("groups".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if !groups_val.is_object() {
                *groups_val = Value::Object(Map::new());
            }
            if let Some(groups_obj) = groups_val.as_object_mut() {
                let rest_path = rest.join(".");
                if let Some(prior) = prior_dotted {
                    insert_command_into_map(groups_obj, &rest_path, prior);
                }
                insert_command_into_map(groups_obj, &rest_path, entry_val);
            }
        }
    }
    if let Ok(rv) = SharedRawValue::from_value(&root_val) {
        cmds.insert((*root).to_owned(), rv);
    }
}

fn delete_command_in_obj(obj: &mut Map<String, Value>, segs: &[&str]) -> bool {
    let Some((head, tail)) = segs.split_first() else {
        return false;
    };
    let Some(groups_obj) = obj.get_mut("groups").and_then(Value::as_object_mut) else {
        return false;
    };
    let removed = if tail.is_empty() {
        if let Some(child_obj) = groups_obj.get_mut(*head).and_then(Value::as_object_mut) {
            let has_nonempty_groups = child_obj
                .get("groups")
                .and_then(Value::as_object)
                .is_some_and(|g| !g.is_empty());
            if has_nonempty_groups {
                child_obj.remove("description").is_some()
            } else {
                groups_obj.remove(*head).is_some()
            }
        } else {
            groups_obj.remove(*head).is_some()
        }
    } else if let Some(child_obj) = groups_obj.get_mut(*head).and_then(Value::as_object_mut) {
        let r = delete_command_in_obj(child_obj, tail);
        if r {
            let has_desc = child_obj.contains_key("description");
            let has_groups = child_obj
                .get("groups")
                .and_then(Value::as_object)
                .is_some_and(|g| !g.is_empty());
            if !has_desc && !has_groups {
                groups_obj.remove(*head);
            }
        }
        r
    } else {
        false
    };
    if removed && groups_obj.is_empty() {
        obj.remove("groups");
    }
    removed
}

fn delete_command_path(cmds: &mut BTreeMap<String, SharedRawValue>, path: &str) -> bool {
    let segs = split_command_path(path);
    let Some((root, rest)) = segs.split_first() else {
        return false;
    };
    if rest.is_empty() || cmds.contains_key(path) {
        let key = if rest.is_empty() { *root } else { path };
        let Some(existing_rv) = cmds.get(key) else {
            return false;
        };
        if let Ok(mut root_val) = serde_json::from_str::<Value>(existing_rv.get())
            && let Some(root_obj) = root_val.as_object_mut()
        {
            let has_nonempty_groups = root_obj
                .get("groups")
                .and_then(Value::as_object)
                .is_some_and(|g| !g.is_empty());
            if has_nonempty_groups {
                if root_obj.remove("description").is_some() {
                    if let Ok(rv) = SharedRawValue::from_value(&root_val) {
                        cmds.insert(key.to_owned(), rv);
                    }
                    return true;
                }
                return false;
            }
        }
        return cmds.remove(key).is_some();
    }
    let Some(existing_rv) = cmds.get(*root) else {
        return false;
    };
    let Ok(mut root_val) = serde_json::from_str::<Value>(existing_rv.get()) else {
        return false;
    };
    let Some(root_obj) = root_val.as_object_mut() else {
        return false;
    };
    if !delete_command_in_obj(root_obj, rest) {
        return false;
    }
    let has_desc = root_obj.contains_key("description");
    let has_groups = root_obj
        .get("groups")
        .and_then(Value::as_object)
        .is_some_and(|g| !g.is_empty());
    if !has_desc && !has_groups {
        cmds.remove(*root);
    } else if let Ok(rv) = SharedRawValue::from_value(&root_val) {
        cmds.insert((*root).to_owned(), rv);
    }
    true
}

fn lookup_command_path<'a>(val: &'a Value, segs: &[&str]) -> Option<&'a Value> {
    let mut cur = val;
    for seg in segs {
        cur = cur.as_object()?.get("groups")?.as_object()?.get(*seg)?;
    }
    Some(cur)
}

fn mirror_command_patch(base_entry: &Value, patch_entry: &Value) -> Option<Value> {
    let (Some(base_obj), Some(patch_obj)) = (base_entry.as_object(), patch_entry.as_object()) else {
        return Some(base_entry.clone());
    };
    let mut out = Map::new();
    for (k, v) in patch_obj {
        if k == "groups"
            && let Some(patch_groups) = v.as_object()
            && let Some(base_groups) = base_obj.get("groups").and_then(Value::as_object)
        {
            let mut out_groups = Map::new();
            for (gk, gv) in patch_groups {
                let segs = split_command_path(gk);
                if segs.len() == 1 {
                    if let Some(bgv) = base_groups.get(gk)
                        && let Some(mirrored) = mirror_command_patch(bgv, gv)
                    {
                        out_groups.insert(gk.clone(), mirrored);
                    }
                } else if let Some((first, rest)) = segs.split_first()
                    && let Some(bgv) = base_groups.get(*first)
                    && let Some(leaf) = lookup_command_path(bgv, rest)
                    && let Some(mirrored) = mirror_command_patch(leaf, gv)
                {
                    out_groups.insert(gk.clone(), mirrored);
                }
            }
            if !out_groups.is_empty() {
                out.insert("groups".to_owned(), Value::Object(out_groups));
            }
        } else if let Some(bv) = base_obj.get(k) {
            out.insert(k.clone(), bv.clone());
        }
    }
    if out.is_empty() { None } else { Some(Value::Object(out)) }
}

fn resolve_command_value(raw_cmds: &BTreeMap<String, SharedRawValue>, path: &str) -> Option<Value> {
    if let Some(raw_direct) = raw_cmds.get(path)
        && let Ok(val) = serde_json::from_str::<Value>(raw_direct.get())
    {
        return Some(val);
    }
    let segs = split_command_path(path);
    for split_at in (1..segs.len()).rev() {
        let prefix = segs[..split_at].join(".");
        if let Some(raw_prefix) = raw_cmds.get(&prefix)
            && let Ok(prefix_val) = serde_json::from_str::<Value>(raw_prefix.get())
            && let Some(leaf) = lookup_command_path(&prefix_val, &segs[split_at..])
        {
            return Some(leaf.clone());
        }
    }
    None
}

fn mirror_deleted_command_path(raw_cmds: &BTreeMap<String, SharedRawValue>, out: &mut Map<String, Value>, path: &str) {
    let Some(leaf) = resolve_command_value(raw_cmds, path) else {
        return;
    };
    let segs = split_command_path(path);
    if segs.len() <= 1 {
        if !out.contains_key(path) {
            out.insert(path.to_owned(), leaf);
        }
        return;
    }
    insert_command_into_map(out, path, leaf);
}

fn is_account_zone_twin_pair(m_a: &str, path_a: &str, m_b: &str, path_b: &str) -> bool {
    if !m_a.eq_ignore_ascii_case(m_b) {
        return false;
    }
    let (Some((zone_a, rest_a)), Some((zone_b, rest_b))) = (twin_route_info(path_a), twin_route_info(path_b)) else {
        return false;
    };
    zone_a != zone_b && rest_a == rest_b
}

fn escape_ptr(s: &str) -> String {
    s.replace('~', "~0").replace('/', "~1")
}

fn unescape_ptr(s: &str) -> String {
    s.replace("~1", "/").replace("~0", "~")
}

impl BaselineState {
    pub fn from_json_str(raw: &str, parse_ms: u32) -> Result<Self, String> {
        let raw_doc: FastOpenApiDoc = serde_json::from_str(raw).map_err(|e| format!("Invalid baseline JSON: {e}"))?;
        let raw_len = raw.len();
        let has_legacy_ext = crate::normalize::has_legacy_vendor_ext(raw);
        let mut normalized_doc = raw_doc.clone();
        if has_legacy_ext {
            for rv in normalized_doc.paths.values_mut() {
                if let Ok(Some(norm_s)) = crate::normalize::normalize_path_item_raw(rv.get())
                    && let Ok(updated) = SharedRawValue::from_string(norm_s)
                {
                    *rv = updated;
                }
            }
            if let Some(wh) = &mut normalized_doc.webhooks
                && let Ok(Some(norm_s)) = crate::normalize::normalize_section_raw(wh.get(), "webhooks", None)
                && let Ok(updated) = SharedRawValue::from_string(norm_s)
            {
                *wh = updated;
            }
            if let Some(comp) = &mut normalized_doc.components {
                for rv in comp.schemas.values_mut() {
                    if let Ok(Some(norm_s)) = crate::normalize::normalize_schema_raw(rv.get())
                        && let Ok(updated) = SharedRawValue::from_string(norm_s)
                    {
                        *rv = updated;
                    }
                }
                for (slot, subkey) in [
                    (&mut comp.parameters, "parameters"),
                    (&mut comp.responses, "responses"),
                    (&mut comp.request_bodies, "requestBodies"),
                    (&mut comp.headers, "headers"),
                    (&mut comp.path_items, "pathItems"),
                ] {
                    if let Some(rv) = slot
                        && let Ok(Some(norm_s)) =
                            crate::normalize::normalize_section_raw(rv.get(), "components", Some(subkey))
                        && let Ok(updated) = SharedRawValue::from_string(norm_s)
                    {
                        *rv = updated;
                    }
                }
            }
        }
        let mut nodes = Vec::new();
        let mut operations = Vec::new();
        let mut ops_by_group_method: HashMap<(String, String), Vec<usize>> = HashMap::new();
        let mut schemas_by_norm: HashMap<String, Vec<String>> = HashMap::new();
        let mut paths_by_group: HashMap<String, Vec<String>> = HashMap::new();
        let mut schema_props: Vec<(String, Vec<String>)> = Vec::new();
        let mut group_op_counts: BTreeMap<String, (String, u32)> = BTreeMap::new();

        for (path_key, raw_path_item) in &raw_doc.paths {
            let Ok(path_val) = serde_json::from_str::<Value>(raw_path_item.get()) else {
                continue;
            };
            let Some(path_obj) = path_val.as_object() else {
                continue;
            };
            let mut method_count = 0u32;
            let mut primary_group = String::new();

            for &m in HTTP_METHODS {
                let Some(op_val) = path_obj.get(m) else {
                    continue;
                };
                let Some(op_obj) = op_val.as_object() else {
                    continue;
                };
                method_count += 1;

                let ignored = op_obj
                    .get("x-forge-skip")
                    .or_else(|| op_obj.get("x-fern-ignore"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let resolved = resolve_operation_sdk_route(op_obj, m, path_key, "", None);
                let (group_norm, group_display, method_raw, method_norm) = match resolved {
                    Some(r) => (r.group_norm, r.group_display, r.method_raw, r.method_norm),
                    None => (String::new(), String::new(), String::new(), String::new()),
                };
                if primary_group.is_empty() && !group_display.is_empty() {
                    primary_group = group_display.clone();
                }

                if !group_display.is_empty() {
                    let parts: Vec<&str> = group_display.split('.').collect();
                    let top_group = parts[0].to_owned();
                    let entry = group_op_counts
                        .entry(top_group.clone())
                        .or_insert_with(|| (top_group.clone(), 0));
                    entry.1 += 1;

                    // Index under raw top_group, dot-joined, and camelCase slash-joined prefixes
                    // so clicking any SDK file (e.g. `accounts/logs/audit/client.ts` or `abuseReports/appeals/models.ts`)
                    // can extract its exact OpenAPI source.
                    let mut keys_to_index = vec![top_group, group_display.clone()];
                    let mut camel_parts = Vec::with_capacity(parts.len());
                    for p in &parts {
                        camel_parts.push(Name::new(p).camel());
                        keys_to_index.push(camel_parts.join("/"));
                    }
                    for gk in keys_to_index {
                        let gp = paths_by_group.entry(gk).or_default();
                        if gp.last().map(String::as_str) != Some(path_key.as_str()) {
                            gp.push(path_key.clone());
                        }
                    }
                }

                let operation_id = op_obj
                    .get("operationId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let idx = operations.len();
                operations.push(OperationMeta {
                    path: path_key.clone(),
                    method: m.to_owned(),
                    group_norm: group_norm.clone(),
                    group_display: group_display.clone(),
                    method_raw: method_raw.clone(),
                    method_norm: method_norm.clone(),
                    operation_id,
                    ignored,
                });

                if !ignored && !method_norm.is_empty() {
                    ops_by_group_method
                        .entry((group_norm, method_norm))
                        .or_default()
                        .push(idx);
                }
            }

            nodes.push(BaselineNodeEntry {
                kind: 1, // Path
                key: path_key.clone(),
                label: path_key.clone(),
                group: primary_group,
                sub_count: method_count,
            });
        }

        // Insert service/group entries at the front of `nodes`
        let mut group_nodes = Vec::with_capacity(group_op_counts.len());
        for (group_key, (label, op_count)) in &group_op_counts {
            group_nodes.push(BaselineNodeEntry {
                kind: 0, // Service / Group bundle
                key: format!("group:{group_key}"),
                label: format!("{label} ({op_count} ops)"),
                group: group_key.clone(),
                sub_count: *op_count,
            });
        }
        group_nodes.extend(nodes);
        let mut nodes = group_nodes;

        if let Some(comp) = &raw_doc.components {
            for (schema_key, raw_schema) in &comp.schemas {
                let mut eff_name = schema_key.clone();
                let mut prop_count = 0u32;
                let mut s_skipped = false;
                if let Ok(s_val) = serde_json::from_str::<Value>(raw_schema.get())
                    && let Some(s_obj) = s_val.as_object()
                {
                    s_skipped = s_obj
                        .get("x-forge-skip")
                        .or_else(|| s_obj.get("x-fern-ignore"))
                        .or_else(|| s_obj.get("x-stainless-skip"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if let Some(ext_name) = s_obj
                        .get("x-forge-model-name")
                        .or_else(|| s_obj.get("x-fern-type-name"))
                        .and_then(Value::as_str)
                        && !ext_name.is_empty()
                    {
                        eff_name = ext_name.to_owned();
                    }
                    if let Some(props) = s_obj.get("properties").and_then(Value::as_object) {
                        prop_count = props.len() as u32;
                        if !s_skipped && !props.is_empty() {
                            schema_props.push((schema_key.clone(), props.keys().cloned().collect()));
                        }
                    }
                }
                let nw = norm_words(&eff_name);
                if !s_skipped && !nw.is_empty() {
                    schemas_by_norm.entry(nw).or_default().push(schema_key.clone());
                }
                let prefix_group = schema_key
                    .split_once('_')
                    .map(|(p, _)| p.to_owned())
                    .unwrap_or_default();
                nodes.push(BaselineNodeEntry {
                    kind: 3, // Schema
                    key: schema_key.clone(),
                    label: schema_key.clone(),
                    group: prefix_group,
                    sub_count: prop_count,
                });
            }
        }
        Ok(Self {
            raw_doc,
            normalized_doc,
            raw_len,
            has_legacy_ext,
            nodes,
            operations,
            ops_by_group_method,
            schemas_by_norm,
            paths_by_group,
            model_groups: HashMap::new(),
            schema_props,
            parse_ms,
        })
    }

    /// Populates model scope mapping once [`Forge`] has been constructed from the baseline.
    pub fn populate_model_groups(&mut self, forge: &Forge) {
        self.model_groups.clear();
        if let Some(root) = forge.groups().next() {
            for m in root.models() {
                self.model_groups
                    .insert(m.schema_name().to_owned(), "models.ts (root shared)".to_owned());
            }
        }
        for g in forge.groups() {
            if g.parent().is_none() {
                continue;
            }
            let gpath = g.path().map(|n| n.camel()).collect::<Vec<_>>().join("/");
            for m in g.models() {
                self.model_groups
                    .insert(m.schema_name().to_owned(), format!("{gpath}/models.ts"));
            }
        }
    }

    /// Serializes `normalized_doc` into a single pre-sized buffer without geometric reallocations.
    pub fn serialize_normalized(&self) -> Result<String, String> {
        let mut buf = Vec::with_capacity(self.raw_len + 1024);
        serde_json::to_writer(&mut buf, &self.normalized_doc)
            .map_err(|e| format!("Failed to serialize normalized baseline: {e}"))?;
        String::from_utf8(buf).map_err(|e| format!("Invalid UTF-8 in serialized baseline: {e}"))
    }

    /// Disambiguates pre-existing normalized schema name collisions in `normalized_doc`
    /// by assigning a unique `x-forge-model-name` to the 2nd+ colliding schema(s) while
    /// preserving their schema keys (so existing `$ref`s stay valid) and leaving `raw_doc`
    /// and `schemas_by_norm` intact so user patches are still checked for new conflicts.
    pub fn sanitize_upstream_schema_collisions(&mut self) -> Vec<(String, String)> {
        let Some(comp) = &mut self.normalized_doc.components else {
            return Vec::new();
        };
        let mut buckets: Vec<(&String, &Vec<String>)> =
            self.schemas_by_norm.iter().filter(|(_, keys)| keys.len() > 1).collect();
        if buckets.is_empty() {
            return Vec::new();
        }
        buckets.sort_by(|a, b| a.0.cmp(b.0));

        let mut used_norms: HashSet<String> = self.schemas_by_norm.keys().cloned().collect();
        let mut isolated: Vec<(String, String)> = Vec::new();

        for (_, keys) in buckets {
            let mut sorted_keys = keys.clone();
            sorted_keys.sort();
            let canonical_key = &sorted_keys[0];
            for (idx, dup_key) in sorted_keys.iter().skip(1).enumerate() {
                let Some(raw_slot) = comp.schemas.get_mut(dup_key) else {
                    continue;
                };
                let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(raw_slot.get()) else {
                    continue;
                };
                let mut suffix = idx + 1;
                let mut candidate = format!("{dup_key}_upstream_dup_{suffix}");
                while used_norms.contains(&norm_words(&candidate)) {
                    suffix += 1;
                    candidate = format!("{dup_key}_upstream_dup_{suffix}");
                }
                used_norms.insert(norm_words(&candidate));
                obj.insert("x-forge-model-name".to_owned(), Value::String(candidate));
                if let Ok(updated_json) = serde_json::to_string(&Value::Object(obj))
                    && let Ok(updated_raw) = SharedRawValue::from_string(updated_json)
                {
                    *raw_slot = updated_raw;
                    isolated.push((canonical_key.clone(), dup_key.clone()));
                }
            }
        }
        isolated
    }

    /// Resolves a `"group:<name>"` or `"file:<path>"` selector against `paths_by_group`,
    /// handling optional leading `src/` prefixes and snake_case / camelCase / dot-joined keys.
    fn resolve_group_paths<'a>(&'a self, key: &str) -> Option<(String, &'a Vec<String>)> {
        let raw_dir = if let Some(file_path) = key.strip_prefix("file:") {
            let trimmed = file_path.strip_prefix("src/").unwrap_or(file_path);
            let dir = trimmed.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            if dir.is_empty() || dir == "_" {
                return None;
            }
            dir
        } else {
            key.strip_prefix("group:")?
        };
        if let Some(paths) = self.paths_by_group.get(raw_dir) {
            return Some((raw_dir.to_owned(), paths));
        }
        let dotted = raw_dir.replace('/', ".");
        if let Some(paths) = self.paths_by_group.get(&dotted) {
            return Some((dotted, paths));
        }
        let camel_joined = raw_dir
            .split(['/', '.'])
            .filter(|s| !s.is_empty())
            .map(|p| Name::new(p).camel())
            .collect::<Vec<_>>()
            .join("/");
        if let Some(paths) = self.paths_by_group.get(&camel_joined) {
            return Some((camel_joined, paths));
        }
        None
    }

    /// Extracts the pretty-printed JSON of a node from the baseline by selector key:
    /// - `"group:<name>"` or `"file:<path>"` -> Partial OpenAPI containing the group's `x-forge-commands`, `paths`, and referenced `components.schemas`
    /// - `"/path/..."` -> Single PathItem or `{ "/path/...": { ... } }`
    /// - `"<schema_name>"` -> Single Schema from `components.schemas`
    pub fn extract_node_json(&self, key: &str) -> Option<String> {
        if key.starts_with("group:") || key.starts_with("file:") {
            let (group_name, paths) = self.resolve_group_paths(key)?;
            let path_set: HashSet<&str> = paths.iter().map(String::as_str).collect();
            let mut out_paths = Map::new();
            let mut referenced_schemas = Vec::new();
            let mut seen_schemas = HashSet::new();

            for p in paths {
                if let Some(raw_p) = self.raw_doc.paths.get(p)
                    && let Ok(mut val) = serde_json::from_str::<Value>(raw_p.get())
                {
                    if merged_account_zone_counterpart_path(p).is_none_or(|mk| !path_set.contains(mk.as_str())) {
                        restore_twin_path_metadata_from_merged(&self.raw_doc.paths, p, &mut val);
                    }
                    collect_schema_refs(&val, &mut referenced_schemas, &mut seen_schemas);
                    out_paths.insert(p.clone(), val);
                }
            }

            // Expand 1 level of transitive schema refs so the group snippet is self-contextual
            if let Some(comp) = &self.raw_doc.components {
                let initial = referenced_schemas.clone();
                for s_name in initial {
                    if let Some(raw_s) = comp.schemas.get(&s_name)
                        && let Ok(val) = serde_json::from_str::<Value>(raw_s.get())
                    {
                        collect_schema_refs(&val, &mut referenced_schemas, &mut seen_schemas);
                    }
                }
            }

            let mut out_schemas = Map::new();
            if let Some(comp) = &self.raw_doc.components {
                for s_name in referenced_schemas.into_iter().take(40) {
                    if let Some(raw_s) = comp.schemas.get(&s_name)
                        && let Ok(val) = serde_json::from_str::<Value>(raw_s.get())
                    {
                        out_schemas.insert(s_name, val);
                    }
                }
            }

            let mut root = Map::new();
            let top_cmd_key = group_name.split(['/', '.']).next().unwrap_or(&group_name);
            if let Some(cmds) = &self.raw_doc.commands {
                let matched = cmds
                    .get(&group_name)
                    .map(|raw| (group_name.as_str(), raw))
                    .or_else(|| cmds.get(top_cmd_key).map(|raw| (top_cmd_key, raw)));
                if let Some((cmd_key, raw_cmd)) = matched
                    && let Ok(cmd_val) = serde_json::from_str::<Value>(raw_cmd.get())
                {
                    let mut cmd_map = Map::new();
                    cmd_map.insert(cmd_key.to_owned(), cmd_val);
                    root.insert("x-forge-commands".to_owned(), Value::Object(cmd_map));
                }
            }
            root.insert("paths".to_owned(), Value::Object(out_paths));
            if !out_schemas.is_empty() {
                let mut comp_map = Map::new();
                comp_map.insert("schemas".to_owned(), Value::Object(out_schemas));
                root.insert("components".to_owned(), Value::Object(comp_map));
            }
            return serde_json::to_string_pretty(&Value::Object(root)).ok();
        }

        if key.starts_with('/') {
            let raw_p = self.raw_doc.paths.get(key)?;
            let mut val: Value = serde_json::from_str(raw_p.get()).ok()?;
            restore_twin_path_metadata_from_merged(&self.raw_doc.paths, key, &mut val);
            let mut wrapper = Map::new();
            wrapper.insert(key.to_owned(), val);
            return serde_json::to_string_pretty(&Value::Object(wrapper)).ok();
        }

        if let Some(comp) = &self.raw_doc.components
            && let Some(raw_s) = comp.schemas.get(key)
        {
            let val: Value = serde_json::from_str(raw_s.get()).ok()?;
            let mut wrapper = Map::new();
            wrapper.insert(key.to_owned(), val);
            return serde_json::to_string_pretty(&Value::Object(wrapper)).ok();
        }

        None
    }
}

/// Returns `true` when `json_str` defines at least one OpenAPI path operation
/// but contains no Forge/Stainless/Fern SDK or CLI routing extensions.
pub fn spec_has_paths_without_sdk_extensions(json_str: &str) -> bool {
    if json_str.contains("x-forge-group-name")
        || json_str.contains("x-forge-method-name")
        || json_str.contains("x-forge-commands")
        || json_str.contains("x-fern-sdk-group-name")
        || json_str.contains("x-fern-sdk-method-name")
        || json_str.contains("x-stainless-namespace")
    {
        return false;
    }
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(json_str) else {
        return false;
    };
    let Some(Value::Object(paths)) = root.get("paths") else {
        return false;
    };
    paths.values().any(|p| {
        p.as_object()
            .is_some_and(|obj| HTTP_METHODS.iter().any(|m| obj.contains_key(*m)))
    })
}

/// Parse an OpenAPI 3.x `discriminator.mapping` or `discriminator.defaultMapping`
/// target string into `(schema_name, is_json_pointer_ref)`. Mirrors `src/link.rs`'s
/// `mapping_ty`: strings without `#` or `/` name a schema directly in
/// `components.schemas`; strings starting with `#/components/schemas/` are JSON
/// Pointer references.
fn parse_discriminator_schema_target(target: &str) -> Option<(String, bool)> {
    if let Some(raw_s_name) = target.strip_prefix("#/components/schemas/") {
        Some((unescape_ptr(raw_s_name), true))
    } else if !target.is_empty() && !target.contains('#') && !target.contains('/') {
        Some((target.to_owned(), false))
    } else {
        None
    }
}

fn format_discriminator_schema_target(schema_name: &str, is_json_pointer_ref: bool) -> String {
    if is_json_pointer_ref {
        format!("#/components/schemas/{}", escape_ptr(schema_name))
    } else {
        schema_name.to_owned()
    }
}

fn collect_schema_refs(v: &Value, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    match v {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get("$ref")
                && let Some(raw_name) = r.strip_prefix("#/components/schemas/")
            {
                let s_name = unescape_ptr(raw_name);
                if seen.insert(s_name.clone()) {
                    out.push(s_name);
                }
            }
            let mut handled_discriminator = false;
            if let Some(Value::Object(disc)) = map.get("discriminator")
                && disc.get("propertyName").and_then(|v| v.as_str()).is_some()
            {
                handled_discriminator = true;
                if let Some(Value::Object(mapping)) = disc.get("mapping") {
                    for target_val in mapping.values() {
                        if let Some(target) = target_val.as_str()
                            && let Some((s_name, _)) = parse_discriminator_schema_target(target)
                            && seen.insert(s_name.clone())
                        {
                            out.push(s_name);
                        }
                    }
                }
                if let Some(target) = disc.get("defaultMapping").and_then(|v| v.as_str())
                    && let Some((s_name, _)) = parse_discriminator_schema_target(target)
                    && seen.insert(s_name.clone())
                {
                    out.push(s_name);
                }
            }
            for (k, val) in map {
                if !(handled_discriminator && k == "discriminator") {
                    collect_schema_refs(val, out, seen);
                }
            }
        }
        Value::Array(arr) => {
            for val in arr {
                collect_schema_refs(val, out, seen);
            }
        }
        _ => {}
    }
}

/// Auto-detects the kind of replacement JSON snippet, patches it into `baseline`,
/// and runs full-picture conflict and lint diagnostics before `forge` links the spec.
pub fn apply_replacement_patch(
    baseline: &BaselineState,
    replacement_str: &str,
    target_key_hint: &str,
) -> Result<PatchOutcome, String> {
    let mut patch_val: Value =
        serde_json::from_str(replacement_str).map_err(|e| format!("Invalid replacement JSON: {e}"))?;
    let Some(patch_obj) = patch_val.as_object_mut() else {
        return Err("Replacement JSON must be a JSON object.".to_owned());
    };
    let mut doc = baseline.normalized_doc.clone();
    let mut diagnostics: Vec<ArenaDiagnostic> = Vec::new();
    let hint = target_key_hint.trim();
    let additive_only = hint == "+";
    let has_openapi = patch_obj.contains_key("openapi");
    let has_info = patch_obj.contains_key("info");
    let has_paths = patch_obj.contains_key("paths");
    let has_components = patch_obj.contains_key("components");
    let has_commands = patch_obj.contains_key("x-forge-commands");
    let public_prefix = patch_obj
        .get("info")
        .and_then(Value::as_object)
        .and_then(|i| i.get("x-public-prefix"))
        .and_then(Value::as_str)
        .or_else(|| patch_obj.get("x-public-prefix").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let detected_kind: u32;
    let mut target_summary: String;
    let mut patched_paths: Vec<(String, Value)> = Vec::new();
    let mut patched_schemas: Vec<(String, Value)> = Vec::new();
    let mut removed_paths: HashSet<String> = HashSet::new();
    let mut removed_schemas: HashSet<String> = HashSet::new();
    let mut bundle_schema_renames: HashMap<String, String> = HashMap::new();
    let mut removed_commands: HashSet<String> = HashSet::new();
    let mut had_delete_or_replace_directive = false;

    if let Some(Value::Array(del_paths)) = patch_obj.remove("x-forge-delete-paths") {
        had_delete_or_replace_directive = true;
        for p in del_paths {
            if let Some(ps) = p.as_str()
                && doc.paths.remove(ps).is_some()
            {
                removed_paths.insert(ps.to_owned());
            }
        }
    }
    if let Some(Value::Array(del_schemas)) = patch_obj.remove("x-forge-delete-schemas") {
        had_delete_or_replace_directive = true;
        for s in del_schemas {
            if let Some(ss) = s.as_str()
                && let Some(comp) = &mut doc.components
            {
                let mut removed = false;
                if let Some(pfx) = public_prefix.as_deref() {
                    let schema_prefix = format!("{pfx}_");
                    if let Some(prefixed) = find_existing_prefixed_schema_key(&comp.schemas, &schema_prefix, ss)
                        && comp.schemas.remove(&prefixed).is_some()
                    {
                        removed_schemas.insert(prefixed);
                        removed = true;
                    }
                }
                if !removed && comp.schemas.remove(ss).is_some() {
                    removed_schemas.insert(ss.to_owned());
                }
            }
        }
    }
    if let Some(Value::Array(del_cmds)) = patch_obj.remove("x-forge-delete-commands") {
        had_delete_or_replace_directive = true;
        for c in del_cmds {
            if let Some(cs) = c.as_str()
                && doc.commands.as_mut().is_some_and(|cmds| delete_command_path(cmds, cs))
            {
                removed_commands.insert(cs.to_owned());
            }
        }
    }
    if let Some(Value::Object(rep_paths)) = patch_obj.remove("x-forge-replace-paths") {
        had_delete_or_replace_directive = true;
        for (old_p, _new_p) in rep_paths {
            if doc.paths.remove(&old_p).is_some() {
                removed_paths.insert(old_p);
            }
        }
    }
    if let Some(Value::Object(rep_schemas)) = patch_obj.remove("x-forge-replace-schemas") {
        had_delete_or_replace_directive = true;
        for (old_s, new_s_val) in rep_schemas {
            let Some(new_s) = new_s_val.as_str() else {
                continue;
            };
            let old_resolved = if let Some(pfx) = public_prefix.as_deref() {
                let schema_prefix = format!("{pfx}_");
                doc.components
                    .as_ref()
                    .and_then(|c| find_existing_prefixed_schema_key(&c.schemas, &schema_prefix, &old_s))
                    .or_else(|| {
                        doc.components
                            .as_ref()
                            .filter(|c| c.schemas.contains_key(&old_s))
                            .map(|_| old_s.clone())
                    })
            } else if doc.components.as_ref().is_some_and(|c| c.schemas.contains_key(&old_s)) {
                Some(old_s.clone())
            } else {
                None
            };
            if let Some(old_key) = old_resolved {
                let new_key = if let Some(pfx) = public_prefix.as_deref() {
                    let pfx_underscore = format!("{pfx}_");
                    if old_key != old_s || (!new_s.starts_with(&pfx_underscore) && old_key.starts_with(&pfx_underscore))
                    {
                        let nk = format!("{pfx_underscore}{new_s}");
                        bundle_schema_renames.insert(new_s.to_owned(), nk.clone());
                        nk
                    } else {
                        new_s.to_owned()
                    }
                } else {
                    new_s.to_owned()
                };
                if let Some(comp) = &mut doc.components {
                    comp.schemas.remove(&old_key);
                }
                rewrite_doc_schema_ref(&mut doc, &old_key, &new_key);
                removed_schemas.insert(old_key);
            }
        }
    }

    if has_openapi
        && has_paths
        && public_prefix.is_none()
        && !had_delete_or_replace_directive
        && removed_paths.is_empty()
        && removed_schemas.is_empty()
        && removed_commands.is_empty()
    {
        detected_kind = NODE_KIND_FULL_SPEC;
        target_summary = "Full OpenAPI Spec Replacement".to_owned();
        let patched_json = serde_json::to_string(&patch_val).map_err(|e| format!("Serialize error: {e}"))?;
        collect_full_spec_diagnostics(&patch_val, &patched_json, &mut diagnostics);
        return Ok(PatchOutcome {
            detected_kind,
            target_summary,
            patched_json,
            pre_normalized: false,
            diagnostics,
        });
    }

    // `FastOpenApiDoc` only merges `paths` and `components.schemas` into the baseline.
    // Service bundles (`bundle.yaml`) and partial patches also keep shared
    // `components.{parameters,responses,requestBodies,headers,pathItems}`;
    // extract and inline those before `rewrite_bundle_schema_refs` so any `#/components/schemas/<Name>`
    // nested inside an inlined component (along with `$ref` sibling overrides) is also prefixed.
    let allow_ref_sibling_meta = patch_obj
        .get("openapi")
        .and_then(Value::as_str)
        .map_or(true, supports_ref_sibling_metadata);
    let mut non_schema_components = Map::new();
    if let Some(comp) = patch_obj.get_mut("components").and_then(Value::as_object_mut) {
        for section in ["parameters", "responses", "requestBodies", "headers", "pathItems"] {
            if let Some(sec_val) = comp.remove(section) {
                non_schema_components.insert(section.to_owned(), sec_val);
            }
        }
    }
    if !non_schema_components.is_empty() {
        let mut seen_refs = HashSet::new();
        let mut expanded_nodes = 0usize;
        inline_non_schema_component_refs(
            &mut patch_val,
            &non_schema_components,
            allow_ref_sibling_meta,
            0,
            &mut seen_refs,
            &mut expanded_nodes,
            None,
        );
    }
    let Some(patch_obj) = patch_val.as_object_mut() else {
        return Err("Replacement JSON must be a JSON object.".to_owned());
    };

    if has_openapi
        && (has_paths
            || has_components
            || has_commands
            || has_info
            || had_delete_or_replace_directive
            || !removed_paths.is_empty()
            || !removed_schemas.is_empty()
            || !removed_commands.is_empty())
        && public_prefix.is_some()
    {
        detected_kind = NODE_KIND_SERVICE_BUNDLE;
        let prefix = public_prefix.unwrap_or_default();
        target_summary = format!("Service Bundle (`x-public-prefix: {prefix}`)");

        // Rewrite internal `#/components/schemas/<Name>` refs to prefixed names if the bundle uses unprefixed schemas
        let schema_prefix = format!("{prefix}_");
        let mut rename_map = bundle_schema_renames;
        if let Some(schemas) = patch_obj
            .get("components")
            .and_then(Value::as_object)
            .and_then(|c| c.get("schemas"))
            .and_then(Value::as_object)
        {
            if additive_only {
                // Cross-bundle conflict checks (`hint == "+"`) mirror `redocly join --prefix-components-with-info-prop`:
                // Redocly prefixes every schema key in `components.schemas` unconditionally (`{prefix}_{k}`),
                // even when `k` already starts with `{prefix}_` (e.g. `access_logo_url` -> `access_access_logo_url`).
                for k in schemas.keys() {
                    if !rename_map.contains_key(k) {
                        rename_map.insert(k.clone(), format!("{schema_prefix}{k}"));
                    }
                }
            } else {
                let mut claimed_targets: HashSet<String> = rename_map.values().cloned().collect();
                // Pass 1: claim exact `{schema_prefix}{k}` matches first so a bare schema `seat` claims
                // `access_seat` before a sibling `access_seat` in the same bundle can fall back to it.
                let pfx_under = schema_prefix.replace('-', "_");
                let pfx_hyphen = schema_prefix.replace('_', "-");
                for k in schemas.keys() {
                    if rename_map.contains_key(k) {
                        continue;
                    }
                    let exact_candidates = [
                        format!("{schema_prefix}{k}"),
                        format!("{pfx_under}{k}"),
                        format!("{pfx_hyphen}{k}"),
                        format!("{}{k}", schema_prefix.to_ascii_lowercase()),
                    ];
                    if let Some(found) = doc.components.as_ref().and_then(|c| {
                        exact_candidates
                            .into_iter()
                            .find(|cand| !claimed_targets.contains(cand) && c.schemas.contains_key(cand))
                    }) {
                        claimed_targets.insert(found.clone());
                        if found != *k {
                            rename_map.insert(k.clone(), found);
                        }
                    }
                }
                for k in schemas.keys() {
                    if rename_map.contains_key(k) {
                        continue;
                    }
                    if let Some(existing_prefixed) = doc
                        .components
                        .as_ref()
                        .and_then(|c| find_existing_prefixed_schema_key(&c.schemas, &schema_prefix, k))
                        .filter(|target| !claimed_targets.contains(target))
                    {
                        claimed_targets.insert(existing_prefixed.clone());
                        if existing_prefixed != *k {
                            rename_map.insert(k.clone(), existing_prefixed);
                        }
                    } else if claimed_targets.contains(k)
                        || !doc.components.as_ref().is_some_and(|c| c.schemas.contains_key(k))
                    {
                        let target = format!("{schema_prefix}{k}");
                        claimed_targets.insert(target.clone());
                        rename_map.insert(k.clone(), target);
                    }
                }
            }
        }

        rewrite_bundle_schema_refs(&mut patch_val, &schema_prefix, &rename_map, &doc);
        let Some(patch_obj) = patch_val.as_object_mut() else {
            return Err("Replacement JSON must be a JSON object.".to_owned());
        };

        if let Some(Value::Object(paths)) = patch_obj.remove("paths") {
            for (k, v) in paths {
                patched_paths.push((k, v));
            }
        }
        if let Some(Value::Object(mut comp)) = patch_obj.remove("components")
            && let Some(Value::Object(schemas)) = comp.remove("schemas")
        {
            for (k, v) in schemas {
                let final_key = rename_map.get(&k).cloned().unwrap_or(k);
                patched_schemas.push((final_key, v));
            }
        }
        if let Some(Value::Object(cmds)) = patch_obj.remove("x-forge-commands") {
            for (k, v) in cmds {
                let doc_cmds = doc.commands.get_or_insert_with(BTreeMap::new);
                insert_command_path(doc_cmds, &k, v);
            }
        }
        if let Some(Value::Object(patch_info)) = patch_obj.remove("info") {
            let existing_info = doc
                .info
                .as_ref()
                .and_then(|rv| serde_json::from_str::<Map<String, Value>>(rv.get()).ok());
            let same_service_baseline = existing_info
                .as_ref()
                .and_then(|m| m.get("x-public-prefix"))
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|p| p == prefix);
            if same_service_baseline {
                let mut merged_info = existing_info.unwrap_or_default();
                if patch_info.contains_key("title") && patch_info.contains_key("version") {
                    merged_info.remove("summary");
                    merged_info.remove("description");
                }
                for (ik, iv) in patch_info {
                    merged_info.insert(ik, iv);
                }
                if let Ok(rv) = SharedRawValue::from_value(&Value::Object(merged_info)) {
                    doc.info = Some(rv);
                }
                for (meta_k, slot) in [
                    ("servers", &mut doc.servers),
                    ("webhooks", &mut doc.webhooks),
                    ("security", &mut doc.security),
                    ("tags", &mut doc.tags),
                    ("externalDocs", &mut doc.external_docs),
                ] {
                    if let Some(mv) = patch_obj.remove(meta_k)
                        && let Ok(rv) = SharedRawValue::from_value(&mv)
                    {
                        *slot = Some(rv);
                    }
                }
            }
        }
    } else if has_paths
        || has_components
        || has_commands
        || (has_info && public_prefix.is_none())
        || had_delete_or_replace_directive
        || !removed_paths.is_empty()
        || !removed_schemas.is_empty()
        || !removed_commands.is_empty()
    {
        detected_kind = NODE_KIND_PARTIAL_OPENAPI;
        let mut parts = Vec::new();
        if public_prefix.is_none()
            && let Some(Value::Object(patch_info)) = patch_obj.remove("info")
        {
            let mut merged_info = doc
                .info
                .as_ref()
                .and_then(|rv| serde_json::from_str::<Map<String, Value>>(rv.get()).ok())
                .unwrap_or_default();
            if patch_info.contains_key("title") && patch_info.contains_key("version") {
                merged_info.remove("summary");
                merged_info.remove("description");
            }
            for (ik, iv) in patch_info {
                merged_info.insert(ik, iv);
            }
            if let Ok(rv) = SharedRawValue::from_value(&Value::Object(merged_info)) {
                doc.info = Some(rv);
                parts.push("info".to_owned());
            }
        }
        if public_prefix.is_none() {
            for (meta_k, slot) in [
                ("servers", &mut doc.servers),
                ("webhooks", &mut doc.webhooks),
                ("security", &mut doc.security),
                ("tags", &mut doc.tags),
                ("externalDocs", &mut doc.external_docs),
            ] {
                if let Some(mv) = patch_obj.remove(meta_k)
                    && let Ok(rv) = SharedRawValue::from_value(&mv)
                {
                    *slot = Some(rv);
                }
            }
        }
        if let Some(Value::Object(paths)) = patch_obj.remove("paths") {
            parts.push(format!("{} path(s)", paths.len()));
            for (k, v) in paths {
                patched_paths.push((k, v));
            }
        }
        if let Some(Value::Object(mut comp)) = patch_obj.remove("components")
            && let Some(Value::Object(schemas)) = comp.remove("schemas")
        {
            parts.push(format!("{} schema(s)", schemas.len()));
            for (k, v) in schemas {
                patched_schemas.push((k, v));
            }
        }
        if let Some(Value::Object(cmds)) = patch_obj.remove("x-forge-commands") {
            parts.push(format!("{} command group(s)", cmds.len()));
            for (k, v) in cmds {
                let doc_cmds = doc.commands.get_or_insert_with(BTreeMap::new);
                insert_command_path(doc_cmds, &k, v);
            }
        }
        if !removed_paths.is_empty() {
            parts.push(format!("{} deleted path(s)", removed_paths.len()));
        }
        if !removed_schemas.is_empty() {
            parts.push(format!("{} deleted schema(s)", removed_schemas.len()));
        }
        if !removed_commands.is_empty() {
            parts.push(format!("{} deleted command group(s)", removed_commands.len()));
        }
        target_summary = format!("Partial OpenAPI Patch ({})", parts.join(", "));
    } else if !patch_obj.is_empty() && patch_obj.keys().all(|k| k.starts_with('/')) {
        detected_kind = NODE_KIND_PATH_ITEM_MAP;
        let keys: Vec<String> = patch_obj.keys().cloned().collect();
        target_summary = if keys.len() == 1 {
            format!("Path `{}`", keys[0])
        } else {
            format!("{} Paths (`{}` ...)", keys.len(), keys[0])
        };
        for (k, v) in std::mem::take(patch_obj) {
            patched_paths.push((k, v));
        }
    } else if patch_obj.keys().any(|k| HTTP_METHODS.contains(&k.as_str())) {
        detected_kind = NODE_KIND_SINGLE_PATH_ITEM;
        let path_key = if hint.starts_with('/') {
            hint.split('#').next().unwrap_or(hint).to_owned()
        } else {
            infer_path_for_path_item(baseline, patch_obj).unwrap_or_else(|| "/patched/endpoint".to_owned())
        };
        target_summary = format!("Path Item `{path_key}`");
        patched_paths.push((path_key, patch_val));
    } else if patch_obj.contains_key("responses")
        || patch_obj.contains_key("x-forge-method-name")
        || patch_obj.contains_key("x-fern-sdk-method-name")
        || patch_obj.contains_key("operationId")
    {
        detected_kind = NODE_KIND_SINGLE_OPERATION;
        let (path_key, method_key) = if !hint.is_empty() && hint.contains('/') {
            parse_operation_hint(hint)
        } else {
            infer_path_and_method_for_operation(baseline, patch_obj).unwrap_or_else(|| parse_operation_hint(hint))
        };
        target_summary = format!("Operation `{} {}`", method_key.to_uppercase(), path_key);
        let mut path_item_val = doc
            .paths
            .get(&path_key)
            .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok())
            .unwrap_or_else(|| Value::Object(Map::new()));
        if let Some(p_obj) = path_item_val.as_object_mut() {
            p_obj.insert(method_key, patch_val);
        }
        patched_paths.push((path_key, path_item_val));
    } else if patch_obj.contains_key("type")
        || patch_obj.contains_key("properties")
        || patch_obj.contains_key("allOf")
        || patch_obj.contains_key("oneOf")
        || patch_obj.contains_key("anyOf")
        || patch_obj.contains_key("$ref")
        || patch_obj.contains_key("enum")
    {
        detected_kind = NODE_KIND_SINGLE_SCHEMA;
        let schema_key = if !hint.is_empty() && !hint.starts_with('/') && !hint.starts_with("group:") {
            hint.strip_prefix("#/components/schemas/").unwrap_or(hint).to_owned()
        } else {
            infer_schema_key_for_single_schema(baseline, patch_obj).unwrap_or_else(|| "PatchedModel".to_owned())
        };
        target_summary = format!("Schema `components.schemas.{schema_key}`");
        patched_schemas.push((schema_key, patch_val));
    } else if patch_obj.is_empty() {
        detected_kind = NODE_KIND_PARTIAL_OPENAPI;
        target_summary = "No changes (empty patch)".to_owned();
    } else {
        detected_kind = NODE_KIND_SCHEMA_MAP;
        let keys: Vec<String> = patch_obj.keys().cloned().collect();
        target_summary = if keys.len() == 1 {
            format!("Schema `components.schemas.{}`", keys[0])
        } else {
            format!("{} Schemas", keys.len())
        };
        for (k, v) in std::mem::take(patch_obj) {
            patched_schemas.push((k, v));
        }
    }
    // Process explicit origin / replacement directives in `hint` (`|`-separated):
    // - `old_schema->new_schema` or `/old/path->/new/path` (from 1-click "Replace <existing> instead" on a conflict diagnostic)
    // - `group:<name>` or `file:<path>` (from loading a service group / SDK file)
    // - `/old/path` or `old_schema` (from loading a single baseline path or schema and renaming its root key in the editor)
    if !hint.is_empty() && hint != "+" {
        let new_path_set: HashSet<String> = patched_paths.iter().map(|(k, _)| k.clone()).collect();
        for directive in hint.split('|').map(str::trim).filter(|s| !s.is_empty()) {
            if let Some((old_item, new_item)) = directive.split_once("->") {
                let old_item = old_item.trim();
                let new_item = new_item.trim();
                if old_item.starts_with('/') {
                    if doc.paths.remove(old_item).is_some() {
                        removed_paths.insert(old_item.to_owned());
                    }
                } else if doc
                    .components
                    .as_mut()
                    .and_then(|c| c.schemas.remove(old_item))
                    .is_some()
                {
                    rewrite_doc_schema_ref(&mut doc, old_item, new_item);
                    removed_schemas.insert(old_item.to_owned());
                }
                continue;
            } else if let Some((_, orig_paths)) = baseline.resolve_group_paths(directive) {
                for old_p in orig_paths {
                    if !new_path_set.contains(old_p) {
                        doc.paths.remove(old_p);
                        removed_paths.insert(old_p.clone());
                    }
                }
            } else if directive.starts_with('/') {
                let old_path = directive.split('#').next().unwrap_or(directive);
                if patched_paths.len() == 1 && patched_paths[0].0 != old_path {
                    let new_path = patched_paths[0].0.clone();
                    if doc.paths.remove(old_path).is_some() {
                        target_summary = format!("Path `{new_path}` (renamed from `{old_path}`)");
                        removed_paths.insert(old_path.to_owned());
                    }
                }
            } else {
                let old_key = directive.strip_prefix("#/components/schemas/").unwrap_or(directive);
                if patched_schemas.len() == 1 && patched_schemas[0].0 != old_key {
                    let new_key = patched_schemas[0].0.clone();
                    if doc
                        .components
                        .as_mut()
                        .and_then(|c| c.schemas.remove(old_key))
                        .is_some()
                    {
                        rewrite_doc_schema_ref(&mut doc, old_key, &new_key);
                        target_summary = format!("Schema `{new_key}` (renamed from `{old_key}`)");
                        removed_schemas.insert(old_key.to_owned());
                    }
                }
            }
        }
    }

    // Minimum-Diff Rename Resolver: when `hint != "+"` and a newly introduced path or schema key
    // does not exist verbatim in `doc`, compare Diff(Replace candidate) vs. Diff(Add as New).
    // If replacing an existing candidate cuts the line diff by >= 50% (`replace_diff * 2 <= add_only_diff`),
    // treat it as a rename and surface a `MIN_DIFF_RENAME` Info diagnostic.
    if hint != "+" {
        let new_path_set: HashSet<String> = patched_paths.iter().map(|(k, _)| k.clone()).collect();
        for (new_path, path_val) in &patched_paths {
            let has_twin_or_merged_counterpart =
                parse_account_or_zone_subpath(new_path).is_some_and(|(is_zone, _, subpath)| {
                    let mp = format!("/{{account_or_zone}}/{{account_or_zone_id}}/{subpath}");
                    baseline.raw_doc.paths.contains_key(&mp)
                        || find_doc_twin_path(&doc.paths, !is_zone, subpath).is_some()
                        || new_path_set.iter().any(|p| {
                            parse_account_or_zone_subpath(p).is_some_and(|(z, _, sp)| z == !is_zone && sp == subpath)
                        })
                });
            if !doc.paths.contains_key(new_path)
                && !has_twin_or_merged_counterpart
                && removed_paths.is_empty()
                && let Some((old_path, rep_diff, add_diff)) =
                    find_min_diff_path_replacement(baseline, new_path, path_val)
                && !new_path_set.contains(&old_path)
                && doc.paths.remove(&old_path).is_some()
            {
                if patched_paths.len() == 1 {
                    target_summary = format!("Path `{new_path}` (min-diff rename of `{old_path}`)");
                }
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Info,
                    code: "MIN_DIFF_RENAME".to_owned(),
                    message: format!(
                        "Minimum-diff match: treated `{new_path}` as renaming `{old_path}` (diff reduced from +{add_diff} lines to {rep_diff} changed line(s))."
                    ),
                    json_pointer: format!("/paths/{}", escape_ptr(new_path)),
                    related_pointer: format!("/paths/{}", escape_ptr(&old_path)),
                });
                removed_paths.insert(old_path);
            }
        }

        let new_schema_set: HashSet<String> = patched_schemas.iter().map(|(k, _)| k.clone()).collect();
        for (new_key, schema_val) in &patched_schemas {
            let exists_in_doc = doc.components.as_ref().is_some_and(|c| c.schemas.contains_key(new_key));
            if !exists_in_doc
                && removed_schemas.is_empty()
                && let Some((old_key, rep_diff, add_diff)) =
                    find_min_diff_schema_replacement(baseline, new_key, schema_val)
                && !new_schema_set.contains(&old_key)
                && doc
                    .components
                    .as_mut()
                    .and_then(|c| c.schemas.remove(&old_key))
                    .is_some()
            {
                rewrite_doc_schema_ref(&mut doc, &old_key, new_key);
                if patched_schemas.len() == 1 {
                    target_summary = format!("Schema `{new_key}` (min-diff rename of `{old_key}`)");
                }
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Info,
                    code: "MIN_DIFF_RENAME".to_owned(),
                    message: format!(
                        "Minimum-diff match: treated schema `{new_key}` as renaming `{old_key}` (diff reduced from +{add_diff} lines to {rep_diff} changed line(s))."
                    ),
                    json_pointer: format!("/components/schemas/{}", escape_ptr(new_key)),
                    related_pointer: format!("/components/schemas/{}", escape_ptr(&old_key)),
                });
                removed_schemas.insert(old_key);
            }
        }
    }

    let mut superseded_merged_ops: HashSet<(String, String)> = HashSet::new();
    let mut synthesized_op_sources: HashMap<(String, String), String> = HashMap::new();
    let mut synthesized_combined_paths: HashSet<String> = HashSet::new();
    apply_account_zone_route_combination(
        baseline,
        &mut doc,
        &mut patched_paths,
        &mut removed_paths,
        &mut superseded_merged_ops,
        &mut synthesized_op_sources,
        &mut synthesized_combined_paths,
        additive_only,
    )?;

    // Supersede combined `/{account_or_zone}/{account_or_zone_id}/<rest>` baseline operations
    // when a patch introduces a concrete `/accounts/{account_id}/<rest>` or `/zones/{zone_id}/<rest>`
    // operation with the same HTTP method and normalized SDK `(group, method)` route.
    for (patch_path, patch_path_val) in &patched_paths {
        if additive_only {
            break;
        }
        let Some(merged_path) = merged_account_zone_counterpart_path(patch_path) else {
            continue;
        };
        let Some(patch_path_obj) = patch_path_val.as_object() else {
            continue;
        };
        let Some(merged_raw) = doc.paths.get(&merged_path).cloned() else {
            continue;
        };
        let Ok(mut merged_val) = serde_json::from_str::<Value>(merged_raw.get()) else {
            continue;
        };
        let Some(merged_obj) = merged_val.as_object_mut() else {
            continue;
        };
        let baseline_twin_obj = baseline
            .raw_doc
            .paths
            .get(patch_path)
            .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok())
            .and_then(|v| v.as_object().cloned());
        let is_newly_synthesized = synthesized_combined_paths.contains(&merged_path);
        let mut modified_merged = false;
        for &m in HTTP_METHODS {
            let Some(patch_op) = patch_path_obj.get(m).and_then(Value::as_object) else {
                // If this method existed on the baseline twin and was removed from the patched twin
                // (without a synthesized replacement), drop the ghost method from the combined route.
                if !is_newly_synthesized
                    && merged_obj.contains_key(m)
                    && let Some(base_op) = baseline_twin_obj
                        .as_ref()
                        .and_then(|b| b.get(m))
                        .and_then(Value::as_object)
                {
                    let base_was_stub = COMBINED_ROUTE_METHODS.contains(&m)
                        && (base_op.get("x-fern-ignore").and_then(Value::as_bool) == Some(true)
                            || base_op.get("x-forge-skip").and_then(Value::as_bool) == Some(true));
                    let base_matches_merged = base_was_stub
                        || resolve_operation_sdk_route(base_op, m, patch_path, "", None).is_some_and(|base_route| {
                            merged_obj
                                .get(m)
                                .and_then(Value::as_object)
                                .and_then(|merged_op| resolve_operation_sdk_route(merged_op, m, &merged_path, "", None))
                                .is_some_and(|merged_route| {
                                    merged_route.group_norm == base_route.group_norm
                                        && merged_route.method_norm == base_route.method_norm
                                })
                        });
                    if base_matches_merged {
                        merged_obj.remove(m);
                        superseded_merged_ops.insert((merged_path.clone(), m.to_owned()));
                        modified_merged = true;
                    }
                }
                continue;
            };
            let patch_ignored = patch_op
                .get("x-forge-skip")
                .or_else(|| patch_op.get("x-fern-ignore"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if patch_ignored {
                continue;
            }
            let Some(patch_route) = resolve_operation_sdk_route(patch_op, m, patch_path, "", None) else {
                continue;
            };
            let matches_merged = merged_obj
                .get(m)
                .and_then(Value::as_object)
                .and_then(|merged_op| {
                    let merged_ignored = merged_op
                        .get("x-forge-skip")
                        .or_else(|| merged_op.get("x-fern-ignore"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if merged_ignored {
                        return None;
                    }
                    resolve_operation_sdk_route(merged_op, m, &merged_path, "", None)
                })
                .is_some_and(|merged_route| {
                    merged_route.group_norm == patch_route.group_norm
                        && merged_route.method_norm == patch_route.method_norm
                });
            if matches_merged {
                merged_obj.remove(m);
                superseded_merged_ops.insert((merged_path.clone(), m.to_owned()));
                modified_merged = true;
            }
        }
        if modified_merged {
            let has_remaining_ops = HTTP_METHODS.iter().any(|&m| merged_obj.contains_key(m));
            if has_remaining_ops {
                if let Ok(rv) = SharedRawValue::from_value(&merged_val) {
                    doc.paths.insert(merged_path, rv);
                }
            } else {
                doc.paths.remove(&merged_path);
                removed_paths.insert(merged_path);
            }
        }
    }

    // Run full-picture conflict diagnostics against the baseline index
    check_patch_diagnostics(
        baseline,
        &patched_paths,
        &patched_schemas,
        &removed_paths,
        &removed_schemas,
        &superseded_merged_ops,
        &synthesized_op_sources,
        additive_only,
        &mut diagnostics,
    );

    // Apply patched paths and schemas into `doc` (normalizing only the newly patched fragments)
    for (k, v) in &patched_paths {
        let raw_s = serde_json::to_string(v).map_err(|e| format!("Failed to serialize path {k}: {e}"))?;
        let final_s = match crate::normalize::normalize_path_item_raw(&raw_s)? {
            Some(norm_s) => norm_s,
            None => raw_s,
        };
        let rv = SharedRawValue::from_string(final_s).map_err(|e| format!("Failed to wrap path {k}: {e}"))?;
        doc.paths.insert(k.clone(), rv);
    }
    if !patched_schemas.is_empty() {
        let comp = doc.components.get_or_insert_with(FastComponents::default);
        for (k, v) in &patched_schemas {
            let raw_s = serde_json::to_string(v).map_err(|e| format!("Failed to serialize schema {k}: {e}"))?;
            let final_s = match crate::normalize::normalize_schema_raw(&raw_s)? {
                Some(norm_s) => norm_s,
                None => raw_s,
            };
            let rv = SharedRawValue::from_string(final_s).map_err(|e| format!("Failed to wrap schema {k}: {e}"))?;
            comp.schemas.insert(k.clone(), rv);
        }
    }

    // Check for unresolved `$ref`s in the patched nodes against the merged `doc`
    for (k, v) in &patched_paths {
        if synthesized_combined_paths.contains(k) {
            continue;
        }
        check_unresolved_refs(v, &doc, &format!("/paths/{}", escape_ptr(k)), &mut diagnostics);
    }
    for (k, v) in &patched_schemas {
        check_unresolved_refs(
            v,
            &doc,
            &format!("#/components/schemas/{}", escape_ptr(k)),
            &mut diagnostics,
        );
    }

    let mut out_buf = Vec::with_capacity(baseline.raw_len + replacement_str.len() + 1024);
    serde_json::to_writer(&mut out_buf, &doc).map_err(|e| format!("Failed to assemble patched spec: {e}"))?;
    let patched_json = String::from_utf8(out_buf).map_err(|e| format!("Invalid UTF-8 in patched spec: {e}"))?;
    Ok(PatchOutcome {
        detected_kind,
        target_summary,
        patched_json,
        pre_normalized: true,
        diagnostics,
    })
}

fn parse_operation_hint(hint: &str) -> (String, String) {
    let trimmed = hint.trim();
    if let Some((m, p)) = trimmed.split_once(' ')
        && p.starts_with('/')
    {
        return (p.trim().to_owned(), m.trim().to_lowercase());
    }
    if let Some((p, m)) = trimmed.split_once('#')
        && p.starts_with('/')
    {
        return (p.trim().to_owned(), m.trim().to_lowercase());
    }
    if trimmed.starts_with('/') {
        return (trimmed.to_owned(), "get".to_owned());
    }
    ("/patched/endpoint".to_owned(), "get".to_owned())
}

fn infer_path_and_method_for_operation(
    baseline: &BaselineState,
    op_obj: &Map<String, Value>,
) -> Option<(String, String)> {
    if let Some(op_id) = op_obj.get("operationId").and_then(Value::as_str)
        && !op_id.is_empty()
        && let Some(found) = baseline.operations.iter().find(|o| o.operation_id == op_id)
    {
        return Some((found.path.clone(), found.method.clone()));
    }
    if let Some(route) = resolve_operation_sdk_route(op_obj, "", "", "", None)
        && let Some(indices) = baseline.ops_by_group_method.get(&(route.group_norm, route.method_norm))
        && let Some(&idx) = indices.first()
        && let Some(found) = baseline.operations.get(idx)
    {
        return Some((found.path.clone(), found.method.clone()));
    }
    None
}

fn infer_path_for_path_item(baseline: &BaselineState, path_item_obj: &Map<String, Value>) -> Option<String> {
    for &m in HTTP_METHODS {
        if let Some(op_obj) = path_item_obj.get(m).and_then(Value::as_object)
            && let Some((path, _)) = infer_path_and_method_for_operation(baseline, op_obj)
        {
            return Some(path);
        }
    }
    None
}

fn infer_schema_key_for_single_schema(baseline: &BaselineState, schema_obj: &Map<String, Value>) -> Option<String> {
    for field in ["x-forge-model-name", "x-fern-type-name", "title"] {
        if let Some(name) = schema_obj.get(field).and_then(Value::as_str)
            && !name.is_empty()
        {
            if baseline
                .raw_doc
                .components
                .as_ref()
                .is_some_and(|c| c.schemas.contains_key(name))
            {
                return Some(name.to_owned());
            }
            let nw = norm_words(name);
            if let Some(keys) = baseline.schemas_by_norm.get(&nw)
                && let Some(first) = keys.first()
            {
                return Some(first.clone());
            }
        }
    }
    if let Some(props) = schema_obj.get("properties").and_then(Value::as_object)
        && !props.is_empty()
    {
        let prop_set: HashSet<&str> = props.keys().map(String::as_str).collect();
        let mut best: Option<(&str, usize, usize)> = None;
        for (s_key, s_props) in &baseline.schema_props {
            let overlap = s_props.iter().filter(|p| prop_set.contains(p.as_str())).count();
            if overlap >= 2 && overlap * 2 >= s_props.len().min(prop_set.len()) {
                let diff_len = s_props.len().abs_diff(prop_set.len());
                match best {
                    None => best = Some((s_key.as_str(), overlap, diff_len)),
                    Some((_, best_ov, best_diff)) => {
                        if overlap > best_ov || (overlap == best_ov && diff_len < best_diff) {
                            best = Some((s_key.as_str(), overlap, diff_len));
                        }
                    }
                }
            }
        }
        if let Some((matched_key, _, _)) = best {
            return Some(matched_key.to_owned());
        }
    }
    None
}

fn canonicalize_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_unstable();
            let mut out = Map::with_capacity(map.len());
            for k in keys {
                if let Some(v) = map.get(k) {
                    out.insert(k.clone(), canonicalize_value(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        _ => val.clone(),
    }
}

fn find_min_diff_path_replacement(
    baseline: &BaselineState,
    new_path: &str,
    new_val: &Value,
) -> Option<(String, u32, u32)> {
    let path_obj = new_val.as_object()?;
    let cand_path = infer_path_for_path_item(baseline, path_obj)?;
    if cand_path == new_path {
        return None;
    }
    let raw_old = baseline.raw_doc.paths.get(&cand_path)?;
    let old_val: Value = serde_json::from_str(raw_old.get()).ok()?;
    let before_pretty = serde_json::to_string_pretty(&canonicalize_value(&old_val)).ok()?;
    let after_pretty = serde_json::to_string_pretty(&canonicalize_value(new_val)).ok()?;
    let add_only_diff = after_pretty.lines().count() as u32;
    if add_only_diff < 8 {
        return None;
    }
    let (added, removed) = crate::plugins::count_line_diff(&before_pretty, &after_pretty);
    let replace_diff = added + removed;
    if replace_diff * 2 <= add_only_diff {
        Some((cand_path, replace_diff, add_only_diff))
    } else {
        None
    }
}

fn find_min_diff_schema_replacement(
    baseline: &BaselineState,
    new_key: &str,
    new_val: &Value,
) -> Option<(String, u32, u32)> {
    let schema_obj = new_val.as_object()?;
    let after_pretty = serde_json::to_string_pretty(&canonicalize_value(new_val)).ok()?;
    let add_only_diff = after_pretty.lines().count() as u32;
    if add_only_diff < 8 {
        return None;
    }

    let mut candidates: Vec<String> = Vec::new();
    let nw = norm_words(new_key);
    if !nw.is_empty()
        && let Some(keys) = baseline.schemas_by_norm.get(&nw)
    {
        for k in keys {
            if k != new_key && !candidates.contains(k) {
                candidates.push(k.clone());
            }
        }
    }
    // Property-set inference (`infer_schema_key_for_single_schema`) is only for anonymous
    // single-schema snippets (`__patched_schema__`). Named schemas in a bundle that share
    // generic property sets (e.g. SCIM `{primary, type, value}` on `access_scim_email` vs
    // `access_users_emailsItem`) are distinct types, not renames.
    if new_key == "__patched_schema__"
        && let Some(inferred) = infer_schema_key_for_single_schema(baseline, schema_obj)
        && inferred != new_key
        && !candidates.contains(&inferred)
    {
        candidates.push(inferred);
    }

    let comp = baseline.raw_doc.components.as_ref()?;
    let mut best: Option<(String, u32, u32)> = None;
    for cand_key in candidates {
        let Some(raw_old) = comp.schemas.get(&cand_key) else {
            continue;
        };
        let Ok(old_val) = serde_json::from_str::<Value>(raw_old.get()) else {
            continue;
        };
        let Ok(before_pretty) = serde_json::to_string_pretty(&canonicalize_value(&old_val)) else {
            continue;
        };
        let (added, removed) = crate::plugins::count_line_diff(&before_pretty, &after_pretty);
        let replace_diff = added + removed;
        if replace_diff * 2 <= add_only_diff {
            match &best {
                None => best = Some((cand_key, replace_diff, add_only_diff)),
                Some((_, best_rep, _)) if replace_diff < *best_rep => {
                    best = Some((cand_key, replace_diff, add_only_diff));
                }
                _ => {}
            }
        }
    }
    best
}

fn resolve_bundle_schema_target(
    s_name: &str,
    schema_prefix: &str,
    rename_map: &HashMap<String, String>,
    doc: &FastOpenApiDoc,
) -> Option<String> {
    if let Some(new_name) = rename_map.get(s_name) {
        return Some(new_name.clone());
    }
    doc.components
        .as_ref()
        .and_then(|c| find_existing_prefixed_schema_key(&c.schemas, schema_prefix, s_name))
}

fn is_openapi_map_container_key(key: &str) -> bool {
    matches!(
        key,
        "properties"
            | "patternProperties"
            | "dependentSchemas"
            | "$defs"
            | "definitions"
            | "schemas"
            | "parameters"
            | "responses"
            | "requestBodies"
            | "headers"
            | "pathItems"
            | "paths"
            | "content"
            | "encoding"
            | "examples"
    )
}

fn is_literal_openapi_value_key(key: &str, parent_key: Option<&str>) -> bool {
    if parent_key.is_some_and(is_openapi_map_container_key) {
        return false;
    }
    if parent_key == Some("examples_item") {
        return key == "value";
    }
    matches!(key, "const" | "enum" | "example" | "default")
}

fn next_parent_key<'a>(key: &'a str, parent_key: Option<&str>) -> Option<&'a str> {
    if parent_key == Some("examples") {
        return Some("examples_item");
    }
    if parent_key.is_some_and(is_openapi_map_container_key) || parent_key == Some("examples_item") {
        return None;
    }
    if is_openapi_map_container_key(key) {
        return Some(key);
    }
    None
}

fn rewrite_bundle_schema_refs(
    val: &mut Value,
    schema_prefix: &str,
    rename_map: &HashMap<String, String>,
    doc: &FastOpenApiDoc,
) {
    rewrite_bundle_schema_refs_inner(val, schema_prefix, rename_map, doc, None);
}

fn rewrite_bundle_schema_refs_inner(
    val: &mut Value,
    schema_prefix: &str,
    rename_map: &HashMap<String, String>,
    doc: &FastOpenApiDoc,
    parent_key: Option<&str>,
) {
    match val {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get_mut("$ref")
                && let Some(raw_s_name) = r.strip_prefix("#/components/schemas/")
            {
                let s_name = unescape_ptr(raw_s_name);
                if let Some(resolved) = resolve_bundle_schema_target(&s_name, schema_prefix, rename_map, doc) {
                    *r = format!("#/components/schemas/{}", escape_ptr(&resolved));
                }
            }
            let mut handled_discriminator = false;
            if !parent_key.is_some_and(is_openapi_map_container_key)
                && let Some(Value::Object(disc)) = map.get_mut("discriminator")
                && disc.get("propertyName").and_then(|v| v.as_str()).is_some()
            {
                handled_discriminator = true;
                if let Some(Value::Object(mapping)) = disc.get_mut("mapping") {
                    for target_val in mapping.values_mut() {
                        if let Some(target) = target_val.as_str()
                            && let Some((s_name, is_ptr)) = parse_discriminator_schema_target(target)
                            && let Some(resolved) =
                                resolve_bundle_schema_target(&s_name, schema_prefix, rename_map, doc)
                        {
                            *target_val = Value::String(format_discriminator_schema_target(&resolved, is_ptr));
                        }
                    }
                }
                if let Some(target_val) = disc.get_mut("defaultMapping")
                    && let Some(target) = target_val.as_str()
                    && let Some((s_name, is_ptr)) = parse_discriminator_schema_target(target)
                    && let Some(resolved) = resolve_bundle_schema_target(&s_name, schema_prefix, rename_map, doc)
                {
                    *target_val = Value::String(format_discriminator_schema_target(&resolved, is_ptr));
                }
            }
            for (k, v) in map.iter_mut() {
                if (handled_discriminator && k == "discriminator") || is_literal_openapi_value_key(k, parent_key) {
                    continue;
                }
                rewrite_bundle_schema_refs_inner(v, schema_prefix, rename_map, doc, next_parent_key(k, parent_key));
            }
        }
        Value::Array(arr) => {
            if parent_key == Some("examples") {
                return;
            }
            for v in arr {
                rewrite_bundle_schema_refs_inner(v, schema_prefix, rename_map, doc, None);
            }
        }
        _ => {}
    }
}

const MAX_INLINE_REF_DEPTH: u8 = 16;
const MAX_INLINE_EXPANSION_NODES: usize = 50_000;

// >16 levels deep inside `paths` -> `responses` -> `allOf` still inline while cyclic `$ref`s terminate.
fn supports_ref_sibling_metadata(openapi_ver: &str) -> bool {
    let trimmed = openapi_ver.trim();
    let Some(rest) = trimmed.strip_prefix("3.") else {
        return false;
    };
    let minor_str = rest.split('.').next().unwrap_or("");
    minor_str.parse::<u32>().is_ok_and(|minor| minor >= 1)
}

fn inline_non_schema_component_refs(
    val: &mut Value,
    components: &Map<String, Value>,
    allow_ref_sibling_meta: bool,
    ref_depth: u8,
    seen: &mut HashSet<String>,
    expanded_nodes: &mut usize,
    parent_key: Option<&str>,
) {
    if ref_depth > MAX_INLINE_REF_DEPTH || *expanded_nodes >= MAX_INLINE_EXPANSION_NODES {
        return;
    }
    if ref_depth > 0 {
        *expanded_nodes += 1;
        if *expanded_nodes >= MAX_INLINE_EXPANSION_NODES {
            return;
        }
    }
    match val {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get("$ref")
                && let Some(rest) = r.strip_prefix("#/components/")
                && let Some((section, raw_name)) = rest.split_once('/')
                && matches!(
                    section,
                    "parameters" | "responses" | "requestBodies" | "headers" | "pathItems"
                )
                && let Some(sec_obj) = components.get(section).and_then(Value::as_object)
                && !seen.contains(r)
            {
                let ref_str = r.clone();
                let name = raw_name.replace("~1", "/").replace("~0", "~");
                if let Some(target) = sec_obj.get(&name) {
                    let mut inlined = target.clone();
                    seen.insert(ref_str.clone());
                    inline_non_schema_component_refs(
                        &mut inlined,
                        components,
                        allow_ref_sibling_meta,
                        ref_depth + 1,
                        seen,
                        expanded_nodes,
                        None,
                    );
                    seen.remove(&ref_str);
                    if allow_ref_sibling_meta
                        && map.len() > 1
                        && let Value::Object(mut merged) = inlined
                    {
                        for key in ["summary", "description"] {
                            if let Some(Value::String(s)) = map.get(key) {
                                merged.insert(key.to_owned(), Value::String(s.clone()));
                            }
                        }
                        *val = Value::Object(merged);
                    } else {
                        *val = inlined;
                    }
                    return;
                }
            }
            for (k, v) in map.iter_mut() {
                if is_literal_openapi_value_key(k, parent_key) {
                    continue;
                }
                inline_non_schema_component_refs(
                    v,
                    components,
                    allow_ref_sibling_meta,
                    ref_depth,
                    seen,
                    expanded_nodes,
                    next_parent_key(k, parent_key),
                );
            }
        }
        Value::Array(arr) => {
            if parent_key == Some("examples") {
                return;
            }
            for v in arr {
                inline_non_schema_component_refs(
                    v,
                    components,
                    allow_ref_sibling_meta,
                    ref_depth,
                    seen,
                    expanded_nodes,
                    None,
                );
            }
        }
        _ => {}
    }
}
fn rewrite_doc_schema_ref(doc: &mut FastOpenApiDoc, old_key: &str, new_key: &str) {
    let Ok(needle) = serde_json::to_string(&format!("#/components/schemas/{}", escape_ptr(old_key))) else {
        return;
    };
    let Ok(replacement) = serde_json::to_string(&format!("#/components/schemas/{}", escape_ptr(new_key))) else {
        return;
    };
    for rv in doc.paths.values_mut() {
        if rv.get().contains(&needle)
            && let Ok(updated) = SharedRawValue::from_string(rv.get().replace(&needle, &replacement))
        {
            *rv = updated;
        }
    }
    if let Some(comp) = &mut doc.components {
        for rv in comp.schemas.values_mut() {
            if rv.get().contains(&needle)
                && let Ok(updated) = SharedRawValue::from_string(rv.get().replace(&needle, &replacement))
            {
                *rv = updated;
            }
        }
    }
}

fn check_unresolved_refs(val: &Value, doc: &FastOpenApiDoc, ptr: &str, diagnostics: &mut Vec<ArenaDiagnostic>) {
    check_unresolved_refs_inner(val, doc, ptr, diagnostics, None);
}

fn check_unresolved_refs_inner(
    val: &Value,
    doc: &FastOpenApiDoc,
    ptr: &str,
    diagnostics: &mut Vec<ArenaDiagnostic>,
    parent_key: Option<&str>,
) {
    match val {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get("$ref")
                && let Some(s_name) = r.strip_prefix("#/components/schemas/")
            {
                let unescaped = unescape_ptr(s_name);
                let exists = doc
                    .components
                    .as_ref()
                    .is_some_and(|c| c.schemas.contains_key(s_name) || c.schemas.contains_key(&unescaped));
                if !exists {
                    diagnostics.push(ArenaDiagnostic {
                        code: "UNRESOLVED_SCHEMA_REF".to_owned(),
                        severity: DiagnosticSeverity::Error,
                        message: format!("Unresolved $ref: schema '{s_name}' does not exist in components.schemas."),
                        json_pointer: format!("{ptr}/$ref"),
                        related_pointer: String::new(),
                    });
                }
            }
            let mut handled_discriminator = false;
            if !parent_key.is_some_and(is_openapi_map_container_key)
                && let Some(Value::Object(disc)) = map.get("discriminator")
                && disc.get("propertyName").and_then(|v| v.as_str()).is_some()
            {
                handled_discriminator = true;
                if let Some(Value::Object(mapping)) = disc.get("mapping") {
                    for (map_key, target_val) in mapping {
                        if let Some(target) = target_val.as_str()
                            && let Some((s_name, _)) = parse_discriminator_schema_target(target)
                        {
                            let exists = doc.components.as_ref().is_some_and(|c| c.schemas.contains_key(&s_name));
                            if !exists {
                                diagnostics.push(ArenaDiagnostic {
                                    code: "UNRESOLVED_SCHEMA_REF".to_owned(),
                                    severity: DiagnosticSeverity::Error,
                                    message: format!(
                                        "Unresolved discriminator mapping '{map_key}': schema '{s_name}' does not exist in components.schemas."
                                    ),
                                    json_pointer: format!(
                                        "{ptr}/discriminator/mapping/{}",
                                        escape_ptr(map_key)
                                    ),
                                    related_pointer: String::new(),
                                });
                            }
                        }
                    }
                }
                if let Some(target) = disc.get("defaultMapping").and_then(|v| v.as_str())
                    && let Some((s_name, _)) = parse_discriminator_schema_target(target)
                {
                    let exists = doc.components.as_ref().is_some_and(|c| c.schemas.contains_key(&s_name));
                    if !exists {
                        diagnostics.push(ArenaDiagnostic {
                            code: "UNRESOLVED_SCHEMA_REF".to_owned(),
                            severity: DiagnosticSeverity::Error,
                            message: format!(
                                "Unresolved discriminator defaultMapping: schema '{s_name}' does not exist in components.schemas."
                            ),
                            json_pointer: format!("{ptr}/discriminator/defaultMapping"),
                            related_pointer: String::new(),
                        });
                    }
                }
            }
            for (k, v) in map {
                if (handled_discriminator && k == "discriminator") || is_literal_openapi_value_key(k, parent_key) {
                    continue;
                }
                check_unresolved_refs_inner(
                    v,
                    doc,
                    &format!("{ptr}/{}", escape_ptr(k)),
                    diagnostics,
                    next_parent_key(k, parent_key),
                );
            }
        }
        Value::Array(arr) => {
            if parent_key == Some("examples") {
                return;
            }
            for (i, v) in arr.iter().enumerate() {
                check_unresolved_refs_inner(v, doc, &format!("{ptr}/{i}"), diagnostics, None);
            }
        }
        _ => {}
    }
}
const COMBINED_ROUTE_METHODS: &[&str] = &["get", "put", "post", "delete", "patch"];
const STRIPPED_TWIN_OP_KEYS: &[&str] = &[
    "x-fern-sdk-group-name",
    "x-fern-sdk-method-name",
    "x-fern-sdk-name",
    "x-fern-sdk-aliases",
    "x-forge-group-name",
    "x-forge-method-name",
    "x-forge-aliases",
];

fn rewrite_account_zone_doc(s: &str) -> String {
    let stripped = s.replace(" at the account level", "");
    let bytes = stripped.as_bytes();
    let mut out = String::with_capacity(stripped.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        if i + 7 <= bytes.len()
            && stripped.is_char_boundary(i)
            && stripped.is_char_boundary(i + 7)
            && stripped[i..i + 7].eq_ignore_ascii_case("account")
        {
            out.push_str("account or zone");
            i += 7;
        } else {
            let ch = stripped[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn resolve_local_parameter_obj(doc: &FastOpenApiDoc, param: &Value) -> Option<Map<String, Value>> {
    let obj = param.as_object()?;
    if let Some(r) = obj.get("$ref").and_then(Value::as_str) {
        let raw_name = r.strip_prefix("#/components/parameters/")?;
        let name = unescape_ptr(raw_name);
        let params_raw = doc.components.as_ref()?.parameters.as_ref()?;
        let params_map: Map<String, Value> = serde_json::from_str(params_raw.get()).ok()?;
        return params_map.get(&name)?.as_object().cloned();
    }
    Some(obj.clone())
}

fn rename_account_params_for_combined(doc: &FastOpenApiDoc, params_val: &mut Value, account_id: &str) {
    let Some(arr) = params_val.as_array_mut() else {
        return;
    };
    if account_id.is_empty() {
        return;
    }
    for item in arr.iter_mut() {
        let Some(mut resolved) = resolve_local_parameter_obj(doc, item) else {
            continue;
        };
        if resolved.get("name").and_then(Value::as_str) == Some(account_id)
            && resolved.get("in").and_then(Value::as_str) == Some("path")
        {
            resolved.insert("name".to_owned(), Value::String("account_or_zone_id".to_owned()));
            resolved.insert(
                "description".to_owned(),
                Value::String("The account ID or zone ID, as selected by ${account_or_zone}.".to_owned()),
            );
            *item = Value::Object(resolved);
        }
    }
}

fn build_account_or_zone_selector_param() -> Value {
    serde_json::json!({
        "name": "account_or_zone",
        "in": "path",
        "description": "Whether ${account_or_zone} is an account ID (`accounts`) or a zone ID (`zones`).",
        "schema": { "type": "string", "enum": ["accounts", "zones"] },
        "required": true,
        "allowEmptyValue": false,
    })
}

fn strip_and_skip_twin_methods(path_obj: &mut Map<String, Value>, methods: &[&str]) -> bool {
    let mut changed = false;
    for &m in methods {
        if let Some(Value::Object(op)) = path_obj.get_mut(m) {
            for &k in STRIPPED_TWIN_OP_KEYS {
                op.remove(k);
            }
            op.insert("x-fern-ignore".to_owned(), Value::Bool(true));
            op.insert("x-forge-skip".to_owned(), Value::Bool(true));
            changed = true;
        }
    }
    changed
}

fn restore_twin_op_from_combined(op_obj: &mut Map<String, Value>, comb_op: Option<&Map<String, Value>>) -> bool {
    if op_obj.get("x-forge-skip").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    op_obj.remove("x-forge-skip");
    if op_obj.get("x-fern-availability").and_then(Value::as_str) != Some("deprecated") {
        op_obj.remove("x-fern-ignore");
    }
    if let Some(comb_op) = comb_op {
        for &k in STRIPPED_TWIN_OP_KEYS {
            if !op_obj.contains_key(k)
                && let Some(val) = comb_op.get(k)
            {
                op_obj.insert(k.to_owned(), val.clone());
            }
        }
    }
    true
}

fn restore_twin_path_metadata_from_merged(
    paths: &BTreeMap<String, SharedRawValue>,
    path_key: &str,
    path_val: &mut Value,
) {
    if let Some(merged_key) = merged_account_zone_counterpart_path(path_key)
        && let Some(merged_rv) = paths.get(&merged_key)
        && let Ok(merged_obj) = serde_json::from_str::<Map<String, Value>>(merged_rv.get())
        && let Some(path_obj) = path_val.as_object_mut()
    {
        for &m in COMBINED_ROUTE_METHODS {
            if let Some(Value::Object(op_obj)) = path_obj.get_mut(m)
                && let Some(Value::Object(comb_op)) = merged_obj.get(m)
            {
                restore_twin_op_from_combined(op_obj, Some(comb_op));
            }
        }
    }
}
fn synthesize_combined_path_item(
    doc: &FastOpenApiDoc,
    account_item: &Map<String, Value>,
    account_id: &str,
    combined_path: &str,
    base_combined: Option<Map<String, Value>>,
    baseline_account_item: Option<&Map<String, Value>>,
) -> (Map<String, Value>, Vec<String>) {
    let mut combined_item = base_combined.unwrap_or_default();
    if let Some(base_acc) = baseline_account_item {
        for &m in COMBINED_ROUTE_METHODS {
            if let Some(bop) = base_acc.get(m).and_then(Value::as_object) {
                let base_is_precombined_stub = combined_item.get(m).is_some()
                    && (bop.get("x-fern-ignore").and_then(Value::as_bool) == Some(true)
                        || bop.get("x-forge-skip").and_then(Value::as_bool) == Some(true));
                let orig_is_skip_stub = account_item.get(m).and_then(Value::as_object).is_some_and(|op| {
                    op.get("x-forge-skip").and_then(Value::as_bool) == Some(true)
                        || op.get("x-fern-ignore").and_then(Value::as_bool) == Some(true)
                });
                if !base_is_precombined_stub || !orig_is_skip_stub {
                    combined_item.remove(m);
                }
            }
        }
    }
    for (k, v) in account_item {
        if HTTP_METHODS.contains(&k.as_str()) {
            continue;
        }
        combined_item.insert(k.clone(), v.clone());
    }
    if let Some(Value::String(desc)) = combined_item.get("description").cloned() {
        combined_item.insert("description".to_owned(), Value::String(rewrite_account_zone_doc(&desc)));
    }
    if let Some(params) = combined_item.get_mut("parameters") {
        rename_account_params_for_combined(doc, params, account_id);
    }
    let op_id_path = combined_path.replace('{', "").replace('}', "").replace('/', "_");
    let mut synthesized_methods = Vec::new();
    for &m in COMBINED_ROUTE_METHODS {
        let Some(Value::Object(orig_op)) = account_item.get(m) else {
            continue;
        };
        let orig_is_ignored_stub = orig_op.get("x-forge-skip").and_then(Value::as_bool) == Some(true)
            || (orig_op.get("x-fern-ignore").and_then(Value::as_bool) == Some(true)
                && baseline_account_item
                    .and_then(|ba| ba.get(m))
                    .and_then(Value::as_object)
                    .is_some_and(|bop| {
                        bop.get("x-fern-ignore").and_then(Value::as_bool) == Some(true)
                            || bop.get("x-forge-skip").and_then(Value::as_bool) == Some(true)
                    }));
        if orig_is_ignored_stub
            && combined_item
                .get(m)
                .and_then(Value::as_object)
                .is_some_and(|cop| cop.get("x-fern-ignore").and_then(Value::as_bool) != Some(true))
        {
            continue;
        }
        let mut op = orig_op.clone();
        if let Some(Value::String(desc)) = op.get("description").cloned() {
            op.insert("description".to_owned(), Value::String(rewrite_account_zone_doc(&desc)));
        }
        if let Some(Value::String(sum)) = op.get("summary").cloned() {
            op.insert("summary".to_owned(), Value::String(rewrite_account_zone_doc(&sum)));
        }
        let mut params_val = op
            .get("parameters")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        rename_account_params_for_combined(doc, &mut params_val, account_id);
        if let Some(arr) = params_val.as_array_mut() {
            arr.insert(0, build_account_or_zone_selector_param());
        }
        op.insert("parameters".to_owned(), params_val);
        op.insert(
            "operationId".to_owned(),
            Value::String(format!("generated:{m}:{op_id_path}")),
        );
        op.insert("x-stainless-skip".to_owned(), Value::Bool(true));
        if let Some(Value::Object(responses)) = op.get_mut("responses") {
            for resp_val in responses.values_mut() {
                if let Some(resp_obj) = resp_val.as_object_mut()
                    && let Some(Value::String(rdesc)) = resp_obj.get("description").cloned()
                {
                    resp_obj.insert(
                        "description".to_owned(),
                        Value::String(rewrite_account_zone_doc(&rdesc)),
                    );
                }
            }
        }
        combined_item.insert(m.to_owned(), Value::Object(op));
        synthesized_methods.push(m.to_owned());
    }
    (combined_item, synthesized_methods)
}

fn find_doc_twin_path(
    paths: &BTreeMap<String, SharedRawValue>,
    is_zone: bool,
    target_subpath: &str,
) -> Option<(String, String)> {
    let prefix = if is_zone { "/zones/{" } else { "/accounts/{" };
    for k in paths.range(prefix.to_owned()..).map(|(k, _)| k) {
        if !k.starts_with(prefix) {
            break;
        }
        if let Some((z, param_id, subpath)) = parse_account_or_zone_subpath(k)
            && z == is_zone
            && subpath == target_subpath
        {
            return Some((k.clone(), param_id.to_owned()));
        }
    }
    None
}

fn apply_account_zone_route_combination(
    baseline: &BaselineState,
    doc: &mut FastOpenApiDoc,
    patched_paths: &mut Vec<(String, Value)>,
    removed_paths: &mut HashSet<String>,
    superseded_merged_ops: &mut HashSet<(String, String)>,
    synthesized_op_sources: &mut HashMap<(String, String), String>,
    synthesized_combined_paths: &mut HashSet<String>,
    additive_only: bool,
) -> Result<(), String> {
    let mut touched_subpaths: Vec<String> = Vec::new();
    let mut seen_subpaths: HashSet<String> = HashSet::new();
    for (p, _) in patched_paths.iter() {
        if let Some((_, _, subpath)) = parse_account_or_zone_subpath(p)
            && seen_subpaths.insert(subpath.to_owned())
        {
            touched_subpaths.push(subpath.to_owned());
        }
    }
    let mut removed_snapshot: Vec<String> = removed_paths.iter().cloned().collect();
    removed_snapshot.sort();
    for p in &removed_snapshot {
        if let Some((_, _, subpath)) = parse_account_or_zone_subpath(p)
            && seen_subpaths.insert(subpath.to_owned())
        {
            touched_subpaths.push(subpath.to_owned());
        }
    }
    if touched_subpaths.is_empty() {
        return Ok(());
    }

    for subpath in touched_subpaths {
        let combined_path = format!("/{{account_or_zone}}/{{account_or_zone_id}}/{subpath}");
        let explicit_combined_in_patch = patched_paths.iter().any(|(k, _)| k == &combined_path);

        let patch_acc_idx = patched_paths
            .iter()
            .position(|(k, _)| parse_account_or_zone_subpath(k).is_some_and(|(z, _, sp)| !z && sp == subpath));
        let patch_zone_idx = patched_paths
            .iter()
            .position(|(k, _)| parse_account_or_zone_subpath(k).is_some_and(|(z, _, sp)| z && sp == subpath));

        let doc_acc = if !additive_only && patch_acc_idx.is_none() {
            find_doc_twin_path(&doc.paths, false, &subpath)
        } else {
            None
        };
        let doc_zone = if !additive_only && patch_zone_idx.is_none() {
            find_doc_twin_path(&doc.paths, true, &subpath)
        } else {
            None
        };

        let acc_exists = patch_acc_idx.is_some() || doc_acc.is_some();
        let zone_exists = patch_zone_idx.is_some() || doc_zone.is_some();

        if acc_exists && zone_exists {
            if !explicit_combined_in_patch {
                let mut combined_methods: Vec<&'static str> = Vec::new();
                if let Some(acc_idx) = patch_acc_idx {
                    let acc_path = patched_paths[acc_idx].0.clone();
                    let acc_id = parse_account_or_zone_subpath(&acc_path)
                        .map(|(_, id, _)| id.to_owned())
                        .unwrap_or_else(|| "account_id".to_owned());
                    if let Some(acc_obj) = patched_paths[acc_idx].1.as_object().cloned() {
                        combined_methods = COMBINED_ROUTE_METHODS
                            .iter()
                            .copied()
                            .filter(|&m| acc_obj.get(m).and_then(Value::as_object).is_some())
                            .collect();
                        let base_combined = doc
                            .paths
                            .get(&combined_path)
                            .and_then(|rv| serde_json::from_str::<Map<String, Value>>(rv.get()).ok());
                        let base_acc = find_doc_twin_path(&baseline.raw_doc.paths, false, &subpath)
                            .and_then(|(bk, _)| baseline.raw_doc.paths.get(&bk))
                            .and_then(|rv| serde_json::from_str::<Map<String, Value>>(rv.get()).ok());
                        let (combined_item, synth_methods) = synthesize_combined_path_item(
                            doc,
                            &acc_obj,
                            &acc_id,
                            &combined_path,
                            base_combined,
                            base_acc.as_ref(),
                        );
                        let has_any_op = HTTP_METHODS.iter().any(|&m| combined_item.get(m).is_some());
                        if has_any_op {
                            for m in synth_methods {
                                synthesized_op_sources.insert((combined_path.clone(), m), acc_path.clone());
                            }
                            synthesized_combined_paths.insert(combined_path.clone());
                            removed_paths.remove(&combined_path);
                            patched_paths.push((combined_path.clone(), Value::Object(combined_item)));
                        } else if doc.paths.remove(&combined_path).is_some() {
                            removed_paths.insert(combined_path.clone());
                        }
                    }
                } else if let Some((acc_path, acc_id)) = &doc_acc
                    && let Some(acc_rv) = doc.paths.get(acc_path)
                    && let Ok(acc_obj) = serde_json::from_str::<Map<String, Value>>(acc_rv.get())
                {
                    combined_methods = COMBINED_ROUTE_METHODS
                        .iter()
                        .copied()
                        .filter(|&m| acc_obj.get(m).and_then(Value::as_object).is_some())
                        .collect();
                    if !doc.paths.contains_key(&combined_path) {
                        let (combined_item, synth_methods) =
                            synthesize_combined_path_item(doc, &acc_obj, acc_id, &combined_path, None, None);
                        if HTTP_METHODS.iter().any(|&m| combined_item.get(m).is_some()) {
                            if let Some(z_idx) = patch_zone_idx {
                                let zone_src = patched_paths[z_idx].0.clone();
                                for m in synth_methods {
                                    synthesized_op_sources.insert((combined_path.clone(), m), zone_src.clone());
                                }
                            }
                            synthesized_combined_paths.insert(combined_path.clone());
                            removed_paths.remove(&combined_path);
                            patched_paths.push((combined_path.clone(), Value::Object(combined_item)));
                        }
                    }
                }

                if !combined_methods.is_empty() {
                    if let Some(acc_idx) = patch_acc_idx {
                        let acc_key = patched_paths[acc_idx].0.clone();
                        for &m in &combined_methods {
                            superseded_merged_ops.insert((acc_key.clone(), m.to_owned()));
                        }
                        if let Some(acc_obj) = patched_paths[acc_idx].1.as_object_mut() {
                            strip_and_skip_twin_methods(acc_obj, &combined_methods);
                        }
                    } else if let Some((acc_path, _)) = &doc_acc {
                        for &m in &combined_methods {
                            superseded_merged_ops.insert((acc_path.clone(), m.to_owned()));
                        }
                        if let Some(acc_rv) = doc.paths.get(acc_path).cloned()
                            && let Ok(mut acc_obj) = serde_json::from_str::<Map<String, Value>>(acc_rv.get())
                            && strip_and_skip_twin_methods(&mut acc_obj, &combined_methods)
                        {
                            let s = serde_json::to_string(&acc_obj)
                                .map_err(|e| format!("Failed to serialize twin path {acc_path}: {e}"))?;
                            let rv = SharedRawValue::from_string(s)
                                .map_err(|e| format!("Failed to wrap twin path {acc_path}: {e}"))?;
                            doc.paths.insert(acc_path.clone(), rv);
                        }
                    }

                    if let Some(zone_idx) = patch_zone_idx {
                        let zone_key = patched_paths[zone_idx].0.clone();
                        for &m in &combined_methods {
                            superseded_merged_ops.insert((zone_key.clone(), m.to_owned()));
                        }
                        if let Some(zone_obj) = patched_paths[zone_idx].1.as_object_mut() {
                            strip_and_skip_twin_methods(zone_obj, &combined_methods);
                        }
                    } else if let Some((zone_path, _)) = &doc_zone {
                        for &m in &combined_methods {
                            superseded_merged_ops.insert((zone_path.clone(), m.to_owned()));
                        }
                        if let Some(zone_rv) = doc.paths.get(zone_path).cloned()
                            && let Ok(mut zone_obj) = serde_json::from_str::<Map<String, Value>>(zone_rv.get())
                            && strip_and_skip_twin_methods(&mut zone_obj, &combined_methods)
                        {
                            let s = serde_json::to_string(&zone_obj)
                                .map_err(|e| format!("Failed to serialize twin path {zone_path}: {e}"))?;
                            let rv = SharedRawValue::from_string(s)
                                .map_err(|e| format!("Failed to wrap twin path {zone_path}: {e}"))?;
                            doc.paths.insert(zone_path.clone(), rv);
                        }
                    }
                }
            }
        } else if !explicit_combined_in_patch {
            let twin_was_removed = removed_paths
                .iter()
                .any(|rp| parse_account_or_zone_subpath(rp).is_some_and(|(_, _, sp)| sp == subpath));
            if twin_was_removed
                && let Some(combined_rv) = doc.paths.get(&combined_path).cloned()
                && let Ok(mut combined_obj) = serde_json::from_str::<Map<String, Value>>(combined_rv.get())
            {
                let base_acc = find_doc_twin_path(&baseline.raw_doc.paths, false, &subpath)
                    .and_then(|(bk, _)| baseline.raw_doc.paths.get(&bk))
                    .and_then(|rv| serde_json::from_str::<Map<String, Value>>(rv.get()).ok());

                if patch_acc_idx.is_none()
                    && let Some((acc_path, _)) = &doc_acc
                    && let Some(acc_rv) = doc.paths.get(acc_path).cloned()
                    && let Ok(mut acc_obj) = serde_json::from_str::<Map<String, Value>>(acc_rv.get())
                {
                    let mut changed = false;
                    for &m in COMBINED_ROUTE_METHODS {
                        if let Some(Value::Object(acc_op)) = acc_obj.get_mut(m)
                            && restore_twin_op_from_combined(acc_op, combined_obj.get(m).and_then(Value::as_object))
                        {
                            changed = true;
                        }
                    }
                    if changed {
                        let s = serde_json::to_string(&acc_obj)
                            .map_err(|e| format!("Failed to serialize unmerged path {acc_path}: {e}"))?;
                        let rv = SharedRawValue::from_string(s)
                            .map_err(|e| format!("Failed to wrap unmerged path {acc_path}: {e}"))?;
                        doc.paths.insert(acc_path.clone(), rv);
                        synthesized_combined_paths.insert(acc_path.clone());
                        patched_paths.push((acc_path.clone(), Value::Object(acc_obj)));
                    }
                }
                if patch_zone_idx.is_none()
                    && let Some((zone_path, _)) = &doc_zone
                    && let Some(zone_rv) = doc.paths.get(zone_path).cloned()
                    && let Ok(mut zone_obj) = serde_json::from_str::<Map<String, Value>>(zone_rv.get())
                {
                    let mut changed = false;
                    for &m in COMBINED_ROUTE_METHODS {
                        if let Some(Value::Object(zone_op)) = zone_obj.get_mut(m)
                            && restore_twin_op_from_combined(zone_op, combined_obj.get(m).and_then(Value::as_object))
                        {
                            changed = true;
                        }
                    }
                    if changed {
                        let s = serde_json::to_string(&zone_obj)
                            .map_err(|e| format!("Failed to serialize unmerged path {zone_path}: {e}"))?;
                        let rv = SharedRawValue::from_string(s)
                            .map_err(|e| format!("Failed to wrap unmerged path {zone_path}: {e}"))?;
                        doc.paths.insert(zone_path.clone(), rv);
                        synthesized_combined_paths.insert(zone_path.clone());
                        patched_paths.push((zone_path.clone(), Value::Object(zone_obj)));
                    }
                }
                let mut modified = false;
                for &m in COMBINED_ROUTE_METHODS {
                    let from_twin = base_acc
                        .as_ref()
                        .is_none_or(|ba| ba.get(m).and_then(Value::as_object).is_some());
                    if from_twin && combined_obj.remove(m).is_some() {
                        superseded_merged_ops.insert((combined_path.clone(), m.to_owned()));
                        modified = true;
                    }
                }
                let has_remaining_ops = HTTP_METHODS.iter().any(|&m| combined_obj.contains_key(m));
                if !has_remaining_ops {
                    doc.paths.remove(&combined_path);
                    removed_paths.insert(combined_path);
                } else if modified {
                    let s = serde_json::to_string(&combined_obj)
                        .map_err(|e| format!("Failed to serialize combined path {combined_path}: {e}"))?;
                    let rv = SharedRawValue::from_string(s)
                        .map_err(|e| format!("Failed to wrap combined path {combined_path}: {e}"))?;
                    doc.paths.insert(combined_path, rv);
                }
            }
        }
    }
    Ok(())
}

fn check_patch_diagnostics(
    baseline: &BaselineState,
    patched_paths: &[(String, Value)],
    patched_schemas: &[(String, Value)],
    removed_paths: &HashSet<String>,
    removed_schemas: &HashSet<String>,
    superseded_merged_ops: &HashSet<(String, String)>,
    synthesized_op_sources: &HashMap<(String, String), String>,
    additive_only: bool,
    diagnostics: &mut Vec<ArenaDiagnostic>,
) {
    let patched_path_set: HashSet<&str> = patched_paths.iter().map(|(k, _)| k.as_str()).collect();
    let patched_schema_set: HashSet<&str> = patched_schemas.iter().map(|(k, _)| k.as_str()).collect();

    // Track methods introduced by patched paths to catch both intra-patch and patch-vs-baseline collisions
    let mut seen_patch_methods: HashMap<(String, String), (String, String)> = HashMap::new();

    for (path_key, path_val) in patched_paths {
        let Some(path_obj) = path_val.as_object() else {
            continue;
        };
        for &m in HTTP_METHODS {
            let Some(op_val) = path_obj.get(m) else {
                continue;
            };
            let Some(op_obj) = op_val.as_object() else {
                continue;
            };
            let effective_ptr_path = synthesized_op_sources
                .get(&(path_key.clone(), m.to_owned()))
                .map(String::as_str)
                .unwrap_or(path_key.as_str());
            let op_ptr = format!("/paths/{}/{}", escape_ptr(effective_ptr_path), m);

            let ignored = op_obj
                .get("x-forge-skip")
                .or_else(|| op_obj.get("x-fern-ignore"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let is_internal = op_obj.get("x-forge-internal").and_then(Value::as_bool).unwrap_or(false)
                || op_obj
                    .get("tags")
                    .and_then(Value::as_array)
                    .is_some_and(|t| t.iter().any(|v| v.as_str() == Some("Internal")));
            if is_internal && !ignored {
                diagnostics.push(ArenaDiagnostic {
                     severity: DiagnosticSeverity::Warning,
                     code: "INTERNAL_MISSING_IGNORE".to_owned(),
                     message: format!(
                         "{} {}: Operation is marked Internal (`tags: [\"Internal\"]` or `x-forge-internal: true`) without `x-forge-skip: true`.",
                         m.to_uppercase(),
                         path_key
                     ),
                     json_pointer: op_ptr.clone(),
                     related_pointer: String::new(),
                 });
            }
            if ignored {
                continue;
            }
            if let Some(route) = resolve_operation_sdk_route(op_obj, m, path_key, &op_ptr, Some(diagnostics)) {
                let method_label = format_sdk_method_label(&route.group_display, &route.method_raw);
                let key = (route.group_norm.clone(), route.method_norm.clone());
                // Check against other operations in the same patch / standalone spec
                if let Some((prev_path, prev_m)) = seen_patch_methods.get(&key) {
                    let is_twin = is_account_zone_twin_pair(m, path_key, prev_m, prev_path);
                    diagnostics.push(ArenaDiagnostic {
                          severity: if is_twin {
                              DiagnosticSeverity::Info
                          } else {
                              DiagnosticSeverity::Error
                          },
                          code: "SDK_METHOD_CONFLICT".to_owned(),
                          message: if is_twin {
                              format!(
                                  "forge/no-duplicate-method-name: {} {} ({method_label}) pairs with {} {} (Account/Zone twin pair).",
                                  m.to_uppercase(),
                                  path_key,
                                  prev_m.to_uppercase(),
                                  prev_path
                              )
                          } else {
                              format!(
                                  "forge/no-duplicate-method-name: {} {} ({method_label}) normalizes to the same SDK method as {} {}.",
                                  m.to_uppercase(),
                                  path_key,
                                  prev_m.to_uppercase(),
                                  prev_path
                              )
                          },
                          json_pointer: format!("{op_ptr}/{}", route.method_ptr_suffix),
                          related_pointer: format!(
                              "/paths/{}/{}",
                              escape_ptr(prev_path),
                              prev_m
                          ),
                      });
                } else {
                    seen_patch_methods.insert(key.clone(), (path_key.clone(), m.to_owned()));
                }

                // Check against untouched baseline operations
                if let Some(existing_indices) = baseline.ops_by_group_method.get(&key) {
                    for &idx in existing_indices {
                        let existing = &baseline.operations[idx];
                        if (!additive_only && patched_path_set.contains(existing.path.as_str()))
                            || removed_paths.contains(existing.path.as_str())
                            || superseded_merged_ops.contains(&(existing.path.clone(), existing.method.clone()))
                        {
                            continue;
                        }
                        let existing_label = format_sdk_method_label(&existing.group_display, &existing.method_raw);
                        let is_twin =
                            !additive_only && is_account_zone_twin_pair(m, path_key, &existing.method, &existing.path);
                        diagnostics.push(ArenaDiagnostic {
                              severity: if is_twin {
                                  DiagnosticSeverity::Info
                              } else {
                                  DiagnosticSeverity::Error
                              },
                              code: "SDK_METHOD_CONFLICT".to_owned(),
                              message: if is_twin {
                                  format!(
                                      "forge/no-duplicate-method-name: {} {} ({method_label}) pairs with existing baseline operation {} {} ({existing_label}) (Account/Zone twin pair).",
                                      m.to_uppercase(),
                                      path_key,
                                      existing.method.to_uppercase(),
                                      existing.path
                                  )
                              } else {
                                  format!(
                                      "forge/no-duplicate-method-name: {} {} ({method_label}) collides with existing baseline operation {} {} ({existing_label}).",
                                      m.to_uppercase(),
                                      path_key,
                                      existing.method.to_uppercase(),
                                      existing.path
                                  )
                              },
                              json_pointer: format!("{op_ptr}/{}", route.method_ptr_suffix),
                              related_pointer: format!(
                                  "/paths/{}/{}",
                                  escape_ptr(&existing.path),
                                  existing.method
                              ),
                          });
                    }
                }
            }

            // Check parameter name collisions on this operation. Operation-level parameters
            // override path-level ones with the same `(in, name)` pair before grouping.
            let mut merged_params: Vec<(String, &Map<String, Value>)> = Vec::new();
            let op_param_keys: HashSet<(String, String)> = op_obj
                .get("parameters")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|v| {
                    let o = v.as_object()?;
                    Some((o.get("in")?.as_str()?.to_owned(), o.get("name")?.as_str()?.to_owned()))
                })
                .collect();
            if let Some(path_params) = path_obj.get("parameters").and_then(Value::as_array) {
                for (p_idx, p_val) in path_params.iter().enumerate() {
                    let Some(p_obj) = p_val.as_object() else {
                        continue;
                    };
                    let (Some(p_in), Some(p_name)) = (
                        p_obj.get("in").and_then(Value::as_str),
                        p_obj.get("name").and_then(Value::as_str),
                    ) else {
                        continue;
                    };
                    if !op_param_keys.contains(&(p_in.to_owned(), p_name.to_owned())) {
                        merged_params.push((format!("/paths/{}/parameters/{p_idx}", escape_ptr(path_key)), p_obj));
                    }
                }
            }
            if let Some(op_params) = op_obj.get("parameters").and_then(Value::as_array) {
                for (p_idx, p_val) in op_params.iter().enumerate() {
                    if let Some(p_obj) = p_val.as_object() {
                        merged_params.push((format!("{op_ptr}/parameters/{p_idx}"), p_obj));
                    }
                }
            }
            if !merged_params.is_empty() {
                let mut seen_params: HashMap<(bool, String), String> = HashMap::new();
                for (param_ptr, p_obj) in merged_params {
                    let p_skipped = p_obj
                        .get("x-forge-skip")
                        .or_else(|| p_obj.get("x-fern-ignore"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        || p_obj.get("readOnly").and_then(Value::as_bool).unwrap_or(false)
                        || p_obj
                            .get("schema")
                            .and_then(Value::as_object)
                            .and_then(|s| s.get("readOnly"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                    if p_skipped {
                        continue;
                    }
                    let Some(p_name) = p_obj.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let is_header = p_obj.get("in").and_then(Value::as_str) == Some("header");
                    if is_header
                        && matches!(
                            p_name.to_ascii_lowercase().as_str(),
                            "accept" | "content-type" | "authorization"
                        )
                    {
                        continue;
                    }
                    let ext_name = p_obj
                        .get("x-forge-parameter-name")
                        .or_else(|| p_obj.get("x-fern-parameter-name"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    let eff = ext_name.unwrap_or(p_name);
                    let nw = norm_words(eff);
                    if nw.is_empty() {
                        let label = match ext_name {
                            Some(ext) => format!("`{p_name}` (`x-forge-parameter-name`: `{ext}`)"),
                            None => format!("`{p_name}`"),
                        };
                        diagnostics.push(ArenaDiagnostic {
                                severity: DiagnosticSeverity::Error,
                                code: "INVALID_PARAMETER_NAME".to_owned(),
                                message: format!(
                                    "forge/no-conflicting-parameter-names: Parameter {label} on `{} {}` has no letters or digits.",
                                    m.to_uppercase(),
                                    path_key
                                ),
                                json_pointer: param_ptr,
                                related_pointer: op_ptr.clone(),
                            });
                    } else {
                        let p_key = (is_header, nw);
                        if let Some(prev_p) = seen_params.get(&p_key) {
                            diagnostics.push(ArenaDiagnostic {
                                    severity: DiagnosticSeverity::Error,
                                    code: "PARAMETER_NAME_CONFLICT".to_owned(),
                                    message: format!(
                                        "forge/no-conflicting-parameter-names: Parameter `{p_name}` on `{} {}` normalizes to the same SDK identifier as `{prev_p}`.",
                                        m.to_uppercase(),
                                        path_key
                                    ),
                                    json_pointer: param_ptr,
                                    related_pointer: op_ptr.clone(),
                                });
                        } else {
                            seen_params.insert(p_key, p_name.to_owned());
                        }
                    }
                }
            }
        }
    }

    // Check schema name collisions and property name collisions in patched schemas
    let mut seen_patch_schemas: HashMap<String, String> = HashMap::new();
    for (schema_key, schema_val) in patched_schemas {
        let schema_ptr = format!("/components/schemas/{}", escape_ptr(schema_key));
        let Some(s_obj) = schema_val.as_object() else {
            continue;
        };
        let skipped = s_obj
            .get("x-forge-skip")
            .or_else(|| s_obj.get("x-fern-ignore"))
            .or_else(|| s_obj.get("x-stainless-skip"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if skipped {
            continue;
        }
        let eff_name = s_obj
            .get("x-forge-model-name")
            .or_else(|| s_obj.get("x-fern-type-name"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(schema_key);
        let nw = norm_words(eff_name);
        if nw.is_empty() {
            diagnostics.push(ArenaDiagnostic {
                severity: DiagnosticSeverity::Error,
                code: "INVALID_SCHEMA_NAME".to_owned(),
                message: format!("forge/no-conflicting-schema-names: Schema `{schema_key}` has no letters or digits."),
                json_pointer: schema_ptr.clone(),
                related_pointer: String::new(),
            });
        } else {
            if let Some(prev_s) = seen_patch_schemas.get(&nw)
                && prev_s != schema_key
            {
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "SCHEMA_NAME_CONFLICT".to_owned(),
                    message: format!(
                    "forge/no-conflicting-schema-names: Schema `{schema_key}` normalizes to the same SDK type name (`{}`) as `{prev_s}`.",
                        Name::new(eff_name).pascal()
                    ),
                    json_pointer: schema_ptr.clone(),
                    related_pointer: format!("/components/schemas/{}", escape_ptr(prev_s)),
                });
            } else {
                seen_patch_schemas.insert(nw.clone(), schema_key.clone());
            }

            if let Some(existing_keys) = baseline.schemas_by_norm.get(&nw) {
                for existing_key in existing_keys {
                    if (additive_only || existing_key != schema_key)
                        && (additive_only || !patched_schema_set.contains(existing_key.as_str()))
                        && !removed_schemas.contains(existing_key.as_str())
                    {
                        diagnostics.push(ArenaDiagnostic {
                            severity: DiagnosticSeverity::Error,
                            code: "SCHEMA_NAME_CONFLICT".to_owned(),
                            message: format!(
                        "forge/no-conflicting-schema-names: Schema `{schema_key}` normalizes to the same SDK type name (`{}`) as existing baseline schema `{existing_key}`.",
                                Name::new(eff_name).pascal()
                            ),
                            json_pointer: schema_ptr.clone(),
                            related_pointer: format!(
                                "/components/schemas/{}",
                                escape_ptr(existing_key)
                            ),
                        });
                    }
                }
            }
        }

        // Check property name collisions inside this schema
        check_object_property_conflicts(schema_val, &schema_ptr, schema_key, diagnostics);
    }
}

fn check_object_property_conflicts(val: &Value, ptr: &str, owner_label: &str, diagnostics: &mut Vec<ArenaDiagnostic>) {
    let Some(obj) = val.as_object() else {
        return;
    };
    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        let mut seen_props: HashMap<String, String> = HashMap::new();
        for (prop_key, prop_val) in props {
            let prop_ptr = format!("{ptr}/properties/{}", escape_ptr(prop_key));
            let p_obj = prop_val.as_object();
            if p_obj
                .and_then(|o| o.get("x-forge-skip").or_else(|| o.get("x-stainless-skip")))
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                continue;
            }
            let ext_name = p_obj
                .and_then(|o| o.get("x-forge-property-name").or_else(|| o.get("x-fern-property-name")))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let eff = ext_name.unwrap_or(prop_key);
            let nw = norm_words(eff);
            if nw.is_empty() {
                let label = match ext_name {
                    Some(ext) => format!("`{prop_key}` (`x-forge-property-name`: `{ext}`)"),
                    None => format!("`{prop_key}`"),
                };
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "INVALID_PROPERTY_NAME".to_owned(),
                    message: format!(
                        "forge/no-conflicting-property-names: Property {label} on `{owner_label}` has no letters or digits (use `additionalProperties` for wildcard maps)."
                    ),
                    json_pointer: prop_ptr.clone(),
                    related_pointer: ptr.to_owned(),
                });
            } else if let Some(prev_prop) = seen_props.get(&nw) {
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "PROPERTY_NAME_CONFLICT".to_owned(),
                    message: format!(
                        "forge/no-conflicting-property-names: Property `{prop_key}` on `{owner_label}` normalizes to the same SDK field name (`{}`) as `{prev_prop}`.",
                        Name::new(eff).camel()
                    ),
                    json_pointer: prop_ptr.clone(),
                    related_pointer: format!("{ptr}/properties/{}", escape_ptr(prev_prop)),
                });
            } else {
                seen_props.insert(nw, prop_key.to_owned());
            }
            check_object_property_conflicts(prop_val, &prop_ptr, owner_label, diagnostics);
        }
    }
    if let Some(items) = obj.get("items") {
        check_object_property_conflicts(items, &format!("{ptr}/items"), owner_label, diagnostics);
    }
    if let Some(add_props) = obj.get("additionalProperties")
        && add_props.is_object()
    {
        check_object_property_conflicts(
            add_props,
            &format!("{ptr}/additionalProperties"),
            owner_label,
            diagnostics,
        );
    }
}

fn collect_full_spec_diagnostics(spec_val: &Value, spec_json: &str, diagnostics: &mut Vec<ArenaDiagnostic>) {
    let full_paths: Vec<(String, Value)> = spec_val
        .get("paths")
        .and_then(Value::as_object)
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let full_schemas: Vec<(String, Value)> = spec_val
        .get("components")
        .and_then(Value::as_object)
        .and_then(|c| c.get("schemas"))
        .and_then(Value::as_object)
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let empty_baseline = BaselineState {
        raw_doc: FastOpenApiDoc::default(),
        normalized_doc: FastOpenApiDoc::default(),
        raw_len: 0,
        has_legacy_ext: false,
        nodes: Vec::new(),
        operations: Vec::new(),
        ops_by_group_method: HashMap::new(),
        schemas_by_norm: HashMap::new(),
        paths_by_group: HashMap::new(),
        model_groups: HashMap::new(),
        schema_props: Vec::new(),
        parse_ms: 0,
    };
    check_patch_diagnostics(
        &empty_baseline,
        &full_paths,
        &full_schemas,
        &HashSet::new(),
        &HashSet::new(),
        &HashSet::new(),
        &HashMap::new(),
        false,
        diagnostics,
    );
    if let Ok(full_doc) = serde_json::from_str::<FastOpenApiDoc>(spec_json) {
        for (k, v) in &full_paths {
            check_unresolved_refs(v, &full_doc, &format!("/paths/{}", escape_ptr(k)), diagnostics);
        }
        for (k, v) in &full_schemas {
            check_unresolved_refs(
                v,
                &full_doc,
                &format!("/components/schemas/{}", escape_ptr(k)),
                diagnostics,
            );
        }
    }
}

/// Runs structured conflict, unresolved `$ref`, and SDK extension lint checks directly on a
/// standalone OpenAPI document (`baselineMode === 'none'`) so Standalone Mode produces the exact
/// same JSON-pointer diagnostics as Baseline Mode.
pub fn collect_standalone_diagnostics(spec_json: &str, diagnostics: &mut Vec<ArenaDiagnostic>) {
    if let Ok(spec_val) = serde_json::from_str::<Value>(spec_json) {
        collect_full_spec_diagnostics(&spec_val, spec_json, diagnostics);
    }
}

/// Compares model placement in the patched `Forge` AST against the baseline's model placement,
/// emitting `Info` diagnostics when a patch causes a model to hoist to root `models.ts` or
/// move between group scopes.
pub fn detect_model_scope_shifts(
    baseline: &BaselineState,
    patched_forge: &Forge,
    diagnostics: &mut Vec<ArenaDiagnostic>,
) {
    if baseline.model_groups.is_empty() {
        return;
    }
    let mut shifts = 0usize;
    if let Some(root) = patched_forge.groups().next() {
        for m in root.models() {
            let s_name = m.schema_name();
            let new_loc = "models.ts (root shared)";
            if let Some(old_loc) = baseline.model_groups.get(s_name)
                && old_loc != new_loc
                && shifts < 15
            {
                shifts += 1;
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Info,
                    code: "MODEL_SCOPE_SHIFT".to_owned(),
                    message: format!(
                        "Model `{s_name}` (`{}`) hoisted from `{old_loc}` to `{new_loc}` because it is now shared across multiple top-level SDK groups.",
                        m.name().pascal()
                    ),
                    json_pointer: format!("/components/schemas/{}", escape_ptr(s_name)),
                    related_pointer: String::new(),
                });
            }
        }
    }
    for g in patched_forge.groups() {
        if g.parent().is_none() {
            continue;
        }
        let gpath = g.path().map(|n| n.camel()).collect::<Vec<_>>().join("/");
        let new_loc = format!("{gpath}/models.ts");
        for m in g.models() {
            let s_name = m.schema_name();
            if let Some(old_loc) = baseline.model_groups.get(s_name)
                && old_loc != &new_loc
                && shifts < 15
            {
                shifts += 1;
                diagnostics.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Info,
                    code: "MODEL_SCOPE_SHIFT".to_owned(),
                    message: format!(
                        "Model `{s_name}` (`{}`) moved from `{old_loc}` to `{new_loc}`.",
                        m.name().pascal()
                    ),
                    json_pointer: format!("/components/schemas/{}", escape_ptr(s_name)),
                    related_pointer: String::new(),
                });
            }
        }
    }
}

/// Builds a JSON document mirroring the structure and key order of `patch_str`,
/// populated with the corresponding unmodified baseline nodes from `baseline.raw_doc`
/// so the UI can highlight the exact changed lines inside the left OpenAPI editor.
pub fn extract_baseline_counterpart_json(baseline: &BaselineState, patch_str: &str, hint_str: &str) -> Option<String> {
    let patch_val: Value = serde_json::from_str(patch_str).ok()?;
    let patch_obj = patch_val.as_object()?;
    if patch_obj.is_empty() {
        return None;
    }

    let public_prefix = patch_obj
        .get("info")
        .and_then(Value::as_object)
        .and_then(|i| i.get("x-public-prefix"))
        .and_then(Value::as_str)
        .or_else(|| patch_obj.get("x-public-prefix").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    // Build reverse replacement maps (`new_key -> old_key`) from `x-forge-replace-*` and `hint_str`
    let mut rev_paths: HashMap<String, String> = HashMap::new();
    let mut rev_schemas: HashMap<String, String> = HashMap::new();
    if let Some(rep_p) = patch_obj.get("x-forge-replace-paths").and_then(Value::as_object) {
        for (old_k, new_v) in rep_p {
            if let Some(new_k) = new_v.as_str() {
                rev_paths.insert(new_k.to_owned(), old_k.clone());
            }
        }
    }
    if let Some(rep_s) = patch_obj.get("x-forge-replace-schemas").and_then(Value::as_object) {
        for (old_k, new_v) in rep_s {
            if let Some(new_k) = new_v.as_str() {
                rev_schemas.insert(new_k.to_owned(), old_k.clone());
            }
        }
    }
    for part in hint_str
        .split('|')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "+")
    {
        if let Some((old_item, new_item)) = part.split_once("->") {
            if old_item.starts_with('/') {
                rev_paths.insert(new_item.trim().to_owned(), old_item.trim().to_owned());
            } else {
                rev_schemas.insert(new_item.trim().to_owned(), old_item.trim().to_owned());
            }
        }
    }

    let resolve_baseline_path = |k: &str| -> Option<Value> {
        let lookup_key = rev_paths.get(k).map(String::as_str).unwrap_or(k);
        if let Some(rv) = baseline.raw_doc.paths.get(lookup_key) {
            let mut path_val: Value = serde_json::from_str(rv.get()).ok()?;
            restore_twin_path_metadata_from_merged(&baseline.raw_doc.paths, lookup_key, &mut path_val);
            return Some(path_val);
        }
        None
    };

    let resolve_baseline_schema = |k: &str| -> Option<Value> {
        let comp = baseline.raw_doc.components.as_ref()?;
        let lookup_key = rev_schemas.get(k).map(String::as_str).unwrap_or(k);
        if let Some(pfx) = public_prefix {
            let schema_prefix = format!("{pfx}_");
            if let Some(prefixed_key) = find_existing_prefixed_schema_key(&comp.schemas, &schema_prefix, lookup_key)
                && let Some(rv) = comp.schemas.get(&prefixed_key)
            {
                let mut v: Value = serde_json::from_str(rv.get()).ok()?;
                unprefix_schema_refs(&mut v, &schema_prefix);
                if pfx.contains('-') {
                    unprefix_schema_refs(&mut v, &format!("{}_", pfx.replace('-', "_")));
                }
                return Some(v);
            }
        }
        if let Some(rv) = comp.schemas.get(lookup_key) {
            return serde_json::from_str(rv.get()).ok();
        }
        None
    };

    // Case 1: Service bundle or partial OpenAPI object (`paths`, `components`, `x-forge-commands`, or `openapi` + `info`)
    if patch_obj.contains_key("paths")
        || patch_obj.contains_key("components")
        || patch_obj.contains_key("x-forge-commands")
        || patch_obj.contains_key("x-forge-delete-paths")
        || patch_obj.contains_key("x-forge-delete-schemas")
        || patch_obj.contains_key("x-forge-delete-commands")
        || patch_obj.contains_key("x-forge-replace-paths")
        || patch_obj.contains_key("x-forge-replace-schemas")
        || (patch_obj.contains_key("info") && (patch_obj.contains_key("openapi") || public_prefix.is_none()))
    {
        let mut base_mirror = Map::new();
        let base_info = baseline
            .raw_doc
            .info
            .as_ref()
            .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok());
        let use_same_doc_meta = base_info.as_ref().is_some_and(|bi| {
            public_prefix.is_none() || bi.get("x-public-prefix").and_then(Value::as_str).map(str::trim) == public_prefix
        });
        for (top_k, top_v) in patch_obj {
            if top_k == "paths"
                && let Some(p_map) = top_v.as_object()
            {
                let mut base_paths = Map::new();
                for p_key in p_map.keys() {
                    if let Some(mut bv) = resolve_baseline_path(p_key) {
                        if let Some(pfx) = public_prefix {
                            unprefix_schema_refs(&mut bv, &format!("{pfx}_"));
                            if pfx.contains('-') {
                                unprefix_schema_refs(&mut bv, &format!("{}_", pfx.replace('-', "_")));
                            }
                        }
                        base_paths.insert(p_key.clone(), bv);
                    }
                }
                base_mirror.insert("paths".to_owned(), Value::Object(base_paths));
            } else if top_k == "components"
                && let Some(c_map) = top_v.as_object()
            {
                let mut base_comp = Map::new();
                for (ck, cv) in c_map {
                    if ck == "schemas"
                        && let Some(s_map) = cv.as_object()
                    {
                        let mut base_schemas = Map::new();
                        for s_key in s_map.keys() {
                            if let Some(bv) = resolve_baseline_schema(s_key) {
                                base_schemas.insert(s_key.clone(), bv);
                            }
                        }
                        base_comp.insert("schemas".to_owned(), Value::Object(base_schemas));
                    } else {
                        base_comp.insert(ck.clone(), cv.clone());
                    }
                }
                base_mirror.insert("components".to_owned(), Value::Object(base_comp));
            } else if top_k == "x-forge-commands"
                && let Some(cmd_map) = top_v.as_object()
            {
                let mut base_cmds = Map::new();
                if let Some(raw_cmds) = &baseline.raw_doc.commands {
                    for (cmd_key, patch_cmd_val) in cmd_map {
                        if let Some(tb) = resolve_command_value(raw_cmds, cmd_key)
                            && let Some(mirrored) = mirror_command_patch(&tb, patch_cmd_val)
                        {
                            base_cmds.insert(cmd_key.clone(), mirrored);
                        }
                    }
                }
                base_mirror.insert("x-forge-commands".to_owned(), Value::Object(base_cmds));
            } else if top_k == "info" {
                base_mirror.insert(
                    "info".to_owned(),
                    if use_same_doc_meta {
                        base_info.clone().unwrap_or_else(|| top_v.clone())
                    } else {
                        top_v.clone()
                    },
                );
            } else if top_k == "openapi" {
                let base_ver = baseline
                    .raw_doc
                    .openapi
                    .as_ref()
                    .and_then(|rv| serde_json::from_str::<Value>(rv.get()).ok())
                    .unwrap_or_else(|| top_v.clone());
                base_mirror.insert("openapi".to_owned(), base_ver);
            } else if !top_k.starts_with("x-forge-") {
                if use_same_doc_meta {
                    let base_extra_rv = match top_k.as_str() {
                        "servers" => baseline.raw_doc.servers.as_ref(),
                        "webhooks" => baseline.raw_doc.webhooks.as_ref(),
                        "security" => baseline.raw_doc.security.as_ref(),
                        "tags" => baseline.raw_doc.tags.as_ref(),
                        "externalDocs" => baseline.raw_doc.external_docs.as_ref(),
                        other => baseline.raw_doc.extra.get(other),
                    };
                    if let Some(rv) = base_extra_rv
                        && let Ok(bv) = serde_json::from_str::<Value>(rv.get())
                    {
                        base_mirror.insert(top_k.clone(), bv);
                    }
                } else {
                    base_mirror.insert(top_k.clone(), top_v.clone());
                }
            }
        }
        if let Some(del_paths) = patch_obj.get("x-forge-delete-paths").and_then(Value::as_array) {
            let base_paths = base_mirror
                .entry("paths".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(bp_map) = base_paths.as_object_mut() {
                for dp in del_paths.iter().filter_map(Value::as_str) {
                    if !bp_map.contains_key(dp)
                        && let Some(mut bv) = resolve_baseline_path(dp)
                    {
                        if let Some(pfx) = public_prefix {
                            unprefix_schema_refs(&mut bv, &format!("{pfx}_"));
                            if pfx.contains('-') {
                                unprefix_schema_refs(&mut bv, &format!("{}_", pfx.replace('-', "_")));
                            }
                        }
                        bp_map.insert(dp.to_owned(), bv);
                    }
                }
            }
        }
        if let Some(del_schemas) = patch_obj.get("x-forge-delete-schemas").and_then(Value::as_array) {
            let base_comp = base_mirror
                .entry("components".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(bc_map) = base_comp.as_object_mut() {
                let base_schemas = bc_map
                    .entry("schemas".to_owned())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(bs_map) = base_schemas.as_object_mut() {
                    for ds in del_schemas.iter().filter_map(Value::as_str) {
                        if !bs_map.contains_key(ds)
                            && let Some(bv) = resolve_baseline_schema(ds)
                        {
                            bs_map.insert(ds.to_owned(), bv);
                        }
                    }
                }
            }
        }
        if let Some(del_cmds) = patch_obj.get("x-forge-delete-commands").and_then(Value::as_array)
            && let Some(raw_cmds) = &baseline.raw_doc.commands
        {
            let base_cmds = base_mirror
                .entry("x-forge-commands".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(bcmd_map) = base_cmds.as_object_mut() {
                for dc in del_cmds.iter().filter_map(Value::as_str) {
                    mirror_deleted_command_path(raw_cmds, bcmd_map, dc);
                }
            }
        }
        return serde_json::to_string_pretty(&Value::Object(base_mirror)).ok();
    }

    // Case 2: Path map (`{ "/accounts/...": { ... } }`)
    if patch_obj.keys().all(|k| k.starts_with('/')) {
        let mut base_paths = Map::new();
        for p_key in patch_obj.keys() {
            if let Some(bv) = resolve_baseline_path(p_key) {
                base_paths.insert(p_key.clone(), bv);
            }
        }
        return serde_json::to_string_pretty(&Value::Object(base_paths)).ok();
    }

    // Case 3: Schema map (`{ "abuse-reports_AbuseReport": { ... } }`)
    let mut base_schemas = Map::new();
    let mut found_any = false;
    for s_key in patch_obj.keys() {
        if let Some(bv) = resolve_baseline_schema(s_key) {
            base_schemas.insert(s_key.clone(), bv);
            found_any = true;
        }
    }
    if found_any {
        return serde_json::to_string_pretty(&Value::Object(base_schemas)).ok();
    }

    // Case 4: Single schema, operation, or path item (explicit `hint_str` or auto-inferred)
    if !hint_str.is_empty() && hint_str != "+" {
        return baseline.extract_node_json(hint_str);
    }
    if patch_obj.keys().any(|k| HTTP_METHODS.contains(&k.as_str()))
        && let Some(path_key) = infer_path_for_path_item(baseline, patch_obj)
        && let Some(raw_path) = baseline.raw_doc.paths.get(&path_key)
        && let Ok(val) = serde_json::from_str::<Value>(raw_path.get())
    {
        return serde_json::to_string_pretty(&val).ok();
    }
    if (patch_obj.contains_key("operationId")
        || patch_obj.contains_key("responses")
        || patch_obj.contains_key("x-forge-method-name")
        || patch_obj.contains_key("x-fern-sdk-method-name"))
        && let Some((path_key, method)) = infer_path_and_method_for_operation(baseline, patch_obj)
        && let Some(raw_path) = baseline.raw_doc.paths.get(&path_key)
        && let Ok(Value::Object(path_map)) = serde_json::from_str::<Value>(raw_path.get())
        && let Some(op_val) = path_map.get(&method)
    {
        return serde_json::to_string_pretty(op_val).ok();
    }
    if (patch_obj.contains_key("type")
        || patch_obj.contains_key("properties")
        || patch_obj.contains_key("allOf")
        || patch_obj.contains_key("oneOf")
        || patch_obj.contains_key("anyOf")
        || patch_obj.contains_key("$ref")
        || patch_obj.contains_key("enum"))
        && let Some(schema_key) = infer_schema_key_for_single_schema(baseline, patch_obj)
        && let Some(comp) = baseline.raw_doc.components.as_ref()
        && let Some(raw_schema) = comp.schemas.get(&schema_key)
        && let Ok(val) = serde_json::from_str::<Value>(raw_schema.get())
    {
        return serde_json::to_string_pretty(&val).ok();
    }
    None
}

fn unprefix_schema_refs(val: &mut Value, prefix_underscore: &str) {
    unprefix_schema_refs_inner(val, prefix_underscore, None);
}

fn unprefix_schema_refs_inner(val: &mut Value, prefix_underscore: &str, parent_key: Option<&str>) {
    match val {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get_mut("$ref")
                && let Some(s_name) = r.strip_prefix("#/components/schemas/")
                && let Some(stripped) = s_name.strip_prefix(prefix_underscore)
            {
                *r = format!("#/components/schemas/{stripped}");
            }
            let mut handled_discriminator = false;
            if !parent_key.is_some_and(is_openapi_map_container_key)
                && let Some(Value::Object(disc)) = map.get_mut("discriminator")
                && disc.get("propertyName").and_then(|v| v.as_str()).is_some()
            {
                handled_discriminator = true;
                if let Some(Value::Object(mapping)) = disc.get_mut("mapping") {
                    for target_val in mapping.values_mut() {
                        if let Some(target) = target_val.as_str()
                            && let Some((s_name, is_ptr)) = parse_discriminator_schema_target(target)
                            && let Some(stripped) = s_name.strip_prefix(prefix_underscore)
                        {
                            *target_val = Value::String(format_discriminator_schema_target(stripped, is_ptr));
                        }
                    }
                }
                if let Some(target_val) = disc.get_mut("defaultMapping")
                    && let Some(target) = target_val.as_str()
                    && let Some((s_name, is_ptr)) = parse_discriminator_schema_target(target)
                    && let Some(stripped) = s_name.strip_prefix(prefix_underscore)
                {
                    *target_val = Value::String(format_discriminator_schema_target(stripped, is_ptr));
                }
            }
            for (k, v) in map.iter_mut() {
                if (handled_discriminator && k == "discriminator") || is_literal_openapi_value_key(k, parent_key) {
                    continue;
                }
                unprefix_schema_refs_inner(v, prefix_underscore, next_parent_key(k, parent_key));
            }
        }
        Value::Array(arr) => {
            if parent_key == Some("examples") {
                return;
            }
            for v in arr {
                unprefix_schema_refs_inner(v, prefix_underscore, None);
            }
        }
        _ => {}
    }
}
