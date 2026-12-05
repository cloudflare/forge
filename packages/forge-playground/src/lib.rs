//! Forge Web Playground WASM Core (`wasm32-unknown-unknown`, zero `wasm-bindgen`).
//!
//! Exports raw C-ABI functions operating directly on `wasm.memory` using a flat
//! Cap'n-Proto-style binary arena (`arena.rs`).
#![allow(clippy::missing_safety_doc)]
pub mod arena;
pub mod capnweb;
pub mod normalize;
pub mod patch;
pub mod plugins;
pub mod ts;
use crate::arena::{
    AlignedArena, ArenaBuildInput, ArenaDiagnostic, ArenaFile, DiagnosticSeverity, FLAG_BASELINE_LOADED, FLAG_OK_FORGE,
    FLAG_PATCHED_INTO_BASELINE, FLAG_PLUGIN_OK, build_flat_arena, build_nodes_arena,
};
use forge::Forge;
use patch::{
    BaselineState, NODE_KIND_FULL_SPEC, NODE_KIND_NONE, apply_replacement_patch, collect_standalone_diagnostics,
    detect_model_scope_shifts, extract_baseline_counterpart_json,
};
use plugins::{PLUGIN_CF_CLI, PLUGIN_CUSTOM_JS, compute_diff_files, run_builtin_plugin};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

#[inline]
fn plugin_needs_forge_tables(plugin_id: u32) -> bool {
    plugin_id == PLUGIN_CUSTOM_JS || plugin_id == PLUGIN_CF_CLI
}

struct SavedBaseline {
    raw_len: u32,
    state: Option<BaselineState>,
    forge: Option<Forge>,
    diagnostics: Vec<ArenaDiagnostic>,
    files_cache: HashMap<u32, Result<BTreeMap<String, String>, Vec<ArenaDiagnostic>>>,
    arena_cache: HashMap<u32, AlignedArena>,
    nodes_arena: AlignedArena,
}

struct PlaygroundEngine {
    baseline_raw_len: u32,
    baseline_state: Option<BaselineState>,
    baseline_forge: Option<Forge>,
    baseline_diagnostics: Vec<ArenaDiagnostic>,
    baseline_files_cache: HashMap<u32, Result<BTreeMap<String, String>, Vec<ArenaDiagnostic>>>,
    baseline_arena_cache: HashMap<u32, AlignedArena>,
    is_cloudflare_active: bool,
    parked_cloudflare: Option<SavedBaseline>,
    last_patch_key: Option<(String, String)>,
    cached_patched_forge: Option<Forge>,
    cached_patch_diags: Vec<ArenaDiagnostic>,
    cached_patch_kind: u32,
    cached_patch_summary: String,
    cached_patch_source_len: u32,
    patched_arena_cache: HashMap<u32, AlignedArena>,
    result_arena: AlignedArena,
    nodes_arena: AlignedArena,
    text_buf: Vec<u8>,
}

impl PlaygroundEngine {
    fn new() -> Self {
        Self {
            baseline_raw_len: 0,
            baseline_state: None,
            baseline_forge: None,
            baseline_diagnostics: Vec::new(),
            baseline_files_cache: HashMap::new(),
            baseline_arena_cache: HashMap::new(),
            is_cloudflare_active: false,
            parked_cloudflare: None,
            last_patch_key: None,
            cached_patched_forge: None,
            cached_patch_diags: Vec::new(),
            cached_patch_kind: NODE_KIND_NONE,
            cached_patch_summary: String::new(),
            cached_patch_source_len: 0,
            patched_arena_cache: HashMap::new(),
            result_arena: AlignedArena::default(),
            nodes_arena: AlignedArena::default(),
            text_buf: Vec::new(),
        }
    }
}

static ENGINE: Mutex<Option<PlaygroundEngine>> = Mutex::new(None);

fn with_engine<R>(f: impl FnOnce(&mut PlaygroundEngine) -> R) -> R {
    let mut guard = ENGINE.lock().unwrap_or_else(|e| e.into_inner());
    let engine = guard.get_or_insert_with(PlaygroundEngine::new);
    f(engine)
}

/// Allocates `len` bytes in `wasm.memory` for the JS host to write UTF-8 strings into.
///
/// Uses `std::alloc::Layout` directly so `forge_alloc` and `forge_dealloc` pass the
/// exact same `(size, align)` pair to the global allocator (`Vec::with_capacity` is
/// permitted to over-allocate, which would violate `Vec::from_raw_parts` on free).
#[unsafe(no_mangle)]
pub extern "C" fn forge_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = std::alloc::Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `len > 0` so `layout` has non-zero size.
    unsafe { std::alloc::alloc(layout) }
}

/// Frees a buffer previously allocated with `forge_alloc(len)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forge_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null()
        && len > 0
        && let Ok(layout) = std::alloc::Layout::from_size_align(len, 1)
    {
        unsafe {
            std::alloc::dealloc(ptr, layout);
        }
    }
}

/// Pointer to the latest flat `RESULT_ARENA` in `wasm.memory`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_result_ptr() -> *const u8 {
    with_engine(|e| e.result_arena.as_ptr())
}

/// Byte length of the latest flat `RESULT_ARENA`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_result_len() -> usize {
    with_engine(|e| e.result_arena.byte_len())
}

/// Pointer to the latest flat `NODES_ARENA` (baseline node index) in `wasm.memory`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_nodes_ptr() -> *const u8 {
    with_engine(|e| e.nodes_arena.as_ptr())
}

/// Byte length of the latest flat `NODES_ARENA`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_nodes_len() -> usize {
    with_engine(|e| e.nodes_arena.byte_len())
}

/// Pointer to the latest extracted UTF-8 text buffer (`TEXT_BUF`) in `wasm.memory`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_text_ptr() -> *const u8 {
    with_engine(|e| e.text_buf.as_ptr())
}

/// Byte length of `TEXT_BUF`.
#[unsafe(no_mangle)]
pub extern "C" fn forge_text_len() -> usize {
    with_engine(|e| e.text_buf.len())
}

unsafe fn slice_to_str<'a>(ptr: *const u8, len: usize) -> &'a str {
    if ptr.is_null() || len == 0 {
        return "";
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).unwrap_or("")
}

/// Appends structured `FORGE_LINK_ERROR` diagnostics from a `forge::Err`.
fn push_forge_err_diagnostics(err: &forge::Err, diagnostics: &mut Vec<ArenaDiagnostic>) {
    let text = err.to_string();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let code = if trimmed.contains("is also") && trimmed.contains("in the same group") {
            "SDK_METHOD_CONFLICT"
        } else if trimmed.contains("schemas") && trimmed.contains("have the same name") {
            "SCHEMA_NAME_CONFLICT"
        } else if trimmed.contains("fields") && trimmed.contains("have equal names") {
            "PROPERTY_NAME_CONFLICT"
        } else if trimmed.contains("parameters") && trimmed.contains("have equal names") {
            "PARAMETER_NAME_CONFLICT"
        } else if trimmed.contains("points to nothing") {
            "UNRESOLVED_REF"
        } else {
            "FORGE_LINK_ERROR"
        };
        let ptr = extract_pointer_from_forge_err(trimmed);
        // Skip raw linker lines when `check_patch_diagnostics` or `check_unresolved_refs`
        // already emitted a structured diagnostic (with `related_pointer` and twin-pair
        // classification) for the same path or schema.
        let already_reported = diagnostics.iter().any(|d| {
            d.message == trimmed
                || (code != "FORGE_LINK_ERROR"
                    && (d.code == code || (code == "UNRESOLVED_REF" && d.code == "UNRESOLVED_SCHEMA_REF"))
                    && !ptr.is_empty()
                    && (pointer_matches(&d.json_pointer, &ptr) || pointer_matches(&d.related_pointer, &ptr)))
        });
        if !already_reported {
            diagnostics.push(ArenaDiagnostic {
                severity: DiagnosticSeverity::Error,
                code: code.to_owned(),
                message: trimmed.to_owned(),
                json_pointer: ptr,
                related_pointer: String::new(),
            });
        }
    }
}

fn pointer_matches(full: &str, prefix: &str) -> bool {
    !prefix.is_empty() && (full == prefix || full.strip_prefix(prefix).is_some_and(|rest| rest.starts_with('/')))
}

fn extract_pointer_from_forge_err(msg: &str) -> String {
    if let Some(rest) = msg.strip_prefix("schema \"")
        && let Some((name, _)) = rest.split_once('"')
    {
        return format!("/components/schemas/{}", name.replace('~', "~0").replace('/', "~1"));
    }
    if let Some(rest) = msg.strip_prefix("schema ")
        && let Some((name, _)) = rest.split_once(": ")
    {
        return format!("/components/schemas/{}", name.replace('~', "~0").replace('/', "~1"));
    }
    if let Some((_, rest)) = msg.split_once(": schemas \"")
        && let Some((name, _)) = rest.split_once('"')
    {
        return format!("/components/schemas/{}", name.replace('~', "~0").replace('/', "~1"));
    }
    for token in msg.split_whitespace() {
        if token.starts_with('/') {
            let clean = token.trim_end_matches([':', ',', '.', ')']);
            return format!("/paths/{}", clean.replace('~', "~0").replace('/', "~1"));
        }
    }
    String::new()
}

/// Loads a full baseline OpenAPI spec (e.g., Cloudflare `api-schemas` `openapi.json`),
/// builds the fast node/conflict index, runs `plugin_id`, and writes both `NODES_ARENA`
/// and `RESULT_ARENA`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forge_load_baseline(
    spec_ptr: *const u8,
    spec_len: usize,
    plugin_id: u32,
    parse_ms: u32,
) -> u32 {
    let raw_input = unsafe { slice_to_str(spec_ptr, spec_len) };
    with_engine(|engine| {
        if engine.is_cloudflare_active && engine.baseline_state.is_some() {
            engine.parked_cloudflare = Some(SavedBaseline {
                raw_len: engine.baseline_raw_len,
                state: engine.baseline_state.take(),
                forge: engine.baseline_forge.take(),
                diagnostics: std::mem::take(&mut engine.baseline_diagnostics),
                files_cache: std::mem::take(&mut engine.baseline_files_cache),
                arena_cache: std::mem::take(&mut engine.baseline_arena_cache),
                nodes_arena: std::mem::take(&mut engine.nodes_arena),
            });
        }
        engine.is_cloudflare_active = false;
        engine.baseline_files_cache.clear();
        engine.baseline_arena_cache.clear();
        engine.baseline_diagnostics.clear();
        engine.last_patch_key = None;
        engine.cached_patched_forge = None;
        engine.patched_arena_cache.clear();
        if raw_input.trim().is_empty() {
            engine.baseline_raw_len = 0;
            engine.baseline_state = None;
            engine.baseline_forge = None;
            engine.nodes_arena = build_nodes_arena(&[], 0, 0, 0);
            engine.result_arena = build_flat_arena(ArenaBuildInput {
                forge: None,
                include_forge_tables: false,
                files: &[],
                diagnostics: &[],
                flags: 0,
                detected_node_kind: NODE_KIND_NONE,
                target_summary: "Standalone Mode (No Baseline)",
                parse_ms: 0,
                generate_ms: 0,
                source_bytes_len: 0,
            });
            return 1;
        }

        let mut diags = Vec::new();
        let mut state = match BaselineState::from_json_str(raw_input, parse_ms) {
            Ok(s) => s,
            Err(e) => {
                engine.baseline_raw_len = 0;
                engine.baseline_state = None;
                engine.baseline_forge = None;
                diags.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Error,
                    code: "BASELINE_JSON_ERROR".to_owned(),
                    message: e,
                    json_pointer: String::new(),
                    related_pointer: String::new(),
                });
                engine.result_arena = build_flat_arena(ArenaBuildInput {
                    forge: None,
                    include_forge_tables: false,
                    files: &[],
                    diagnostics: &diags,
                    flags: 0,
                    detected_node_kind: NODE_KIND_NONE,
                    target_summary: "Invalid Baseline JSON",
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: spec_len as u32,
                });
                return 0;
            }
        };

        let mut forge_res = if state.has_legacy_ext {
            match state.serialize_normalized() {
                Ok(norm_json) => normalize::parse_forge_json_pre_normalized(&norm_json),
                Err(_) => normalize::parse_forge_json(raw_input),
            }
        } else {
            normalize::parse_forge_json_pre_normalized(raw_input)
        };
        let mut initial_plugin_res = match (&forge_res, plugin_id == PLUGIN_CUSTOM_JS) {
            (Ok(forge), false) => Some(run_builtin_plugin(forge, plugin_id)),
            _ => None,
        };
        let has_schema_collisions = state.schemas_by_norm.values().any(|ks| ks.len() > 1);
        let needs_collision_isolation =
            has_schema_collisions || forge_res.is_err() || matches!(initial_plugin_res, Some(Err(_)));
        if needs_collision_isolation {
            let isolated = state.sanitize_upstream_schema_collisions();
            if !isolated.is_empty()
                && let Ok(norm_json) = state.serialize_normalized()
                && let Ok(sanitized_forge) = normalize::parse_forge_json_pre_normalized(&norm_json)
            {
                let pairs: Vec<String> = isolated
                    .iter()
                    .take(5)
                    .map(|(a, b)| format!("`{a}` <-> `{b}`"))
                    .collect();
                let more = if isolated.len() > 5 {
                    format!(" (+{} more)", isolated.len() - 5)
                } else {
                    String::new()
                };
                diags.push(ArenaDiagnostic {
                    severity: DiagnosticSeverity::Warning,
                    code: "UPSTREAM_BASELINE_CONFLICT".to_owned(),
                    message: format!(
                        "Isolated {} pre-existing upstream baseline schema collision(s) ({}{}) so patches still compile and diff cleanly. Your patch is still checked for new conflicts.",
                        isolated.len(),
                        pairs.join(", "),
                        more,
                    ),
                    json_pointer: format!("/components/schemas/{}", isolated[0].1),
                    related_pointer: format!("/components/schemas/{}", isolated[0].0),
                });
                initial_plugin_res = if plugin_id == PLUGIN_CUSTOM_JS {
                    None
                } else {
                    Some(run_builtin_plugin(&sanitized_forge, plugin_id))
                };
                forge_res = Ok(sanitized_forge);
            }
        }
        if let Ok(forge) = &forge_res {
            state.populate_model_groups(forge);
        }
        let paths_count = state.raw_doc.paths.len() as u32;
        let schemas_count = state
            .raw_doc
            .components
            .as_ref()
            .map(|c| c.schemas.len() as u32)
            .unwrap_or(0);
        let groups_count = state.nodes.iter().filter(|n| n.kind == 0).count() as u32;
        engine.nodes_arena = build_nodes_arena(&state.nodes, paths_count, schemas_count, groups_count);
        engine.baseline_raw_len = raw_input.len() as u32;
        engine.baseline_state = Some(state);

        match forge_res {
            Ok(forge) => {
                // Cache plugin-agnostic baseline diagnostics before running a specific plugin
                // so plugin-specific errors (e.g. Cap'n Web reserved names) never leak across tabs.
                engine.baseline_diagnostics = diags.clone();
                let mut flags = FLAG_BASELINE_LOADED | FLAG_OK_FORGE;
                let mut arena_files = Vec::new();
                if plugin_id == PLUGIN_CUSTOM_JS {
                    flags |= FLAG_PLUGIN_OK;
                } else {
                    let plugin_res = initial_plugin_res.unwrap_or_else(|| run_builtin_plugin(&forge, plugin_id));
                    match plugin_res {
                        Ok(files_map) => {
                            flags |= FLAG_PLUGIN_OK;
                            arena_files = compute_diff_files(None, &files_map);
                            engine.baseline_files_cache.insert(plugin_id, Ok(files_map));
                        }
                        Err(p_err) => {
                            let mut err_diags = Vec::new();
                            push_forge_err_diagnostics(&p_err.into(), &mut err_diags);
                            diags.extend(err_diags.iter().cloned());
                            engine.baseline_files_cache.insert(plugin_id, Err(err_diags));
                        }
                    }
                }
                let arena = build_flat_arena(ArenaBuildInput {
                    forge: Some(&forge),
                    include_forge_tables: plugin_needs_forge_tables(plugin_id),
                    files: &arena_files,
                    diagnostics: &diags,
                    flags,
                    detected_node_kind: NODE_KIND_FULL_SPEC,
                    target_summary: "Full Baseline Loaded (Cloudflare api-schemas)",
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: spec_len as u32,
                });
                engine.baseline_arena_cache.insert(plugin_id, arena.clone());
                engine.result_arena = arena;
                engine.baseline_forge = Some(forge);
                1
            }
            Err(f_err) => {
                push_forge_err_diagnostics(&f_err, &mut diags);
                engine.baseline_diagnostics = diags.clone();
                engine.result_arena = build_flat_arena(ArenaBuildInput {
                    forge: None,
                    include_forge_tables: false,
                    files: &[],
                    diagnostics: &diags,
                    flags: FLAG_BASELINE_LOADED,
                    detected_node_kind: NODE_KIND_FULL_SPEC,
                    target_summary: "Baseline Loaded (with upstream schema conflicts)",
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: spec_len as u32,
                });
                engine.baseline_forge = None;
                0
            }
        }
    })
}

/// Marks the currently loaded baseline as the canonical Cloudflare `api-schemas` baseline
/// so switching to Standalone/Custom baseline parks it instead of dropping the 28.7 MB index.
#[unsafe(no_mangle)]
pub extern "C" fn forge_mark_cloudflare_baseline() {
    with_engine(|engine| {
        if engine.baseline_state.is_some() {
            engine.is_cloudflare_active = true;
            engine.parked_cloudflare = None;
        }
    });
}

/// Restores a previously loaded Cloudflare `api-schemas` baseline in O(1) without re-parsing.
/// Returns `1` (ok Forge), `0` (upstream conflicts), or `-1` if not yet loaded.
#[unsafe(no_mangle)]
pub extern "C" fn forge_restore_cloudflare_baseline(plugin_id: u32) -> i32 {
    let has_cf = with_engine(|engine| {
        if engine.is_cloudflare_active && engine.baseline_state.is_some() {
            engine.last_patch_key = None;
            engine.cached_patched_forge = None;
            engine.patched_arena_cache.clear();
            return true;
        }
        if let Some(saved) = engine.parked_cloudflare.take() {
            engine.baseline_raw_len = saved.raw_len;
            engine.baseline_state = saved.state;
            engine.baseline_forge = saved.forge;
            engine.baseline_diagnostics = saved.diagnostics;
            engine.baseline_files_cache = saved.files_cache;
            engine.baseline_arena_cache = saved.arena_cache;
            engine.nodes_arena = saved.nodes_arena;
            engine.is_cloudflare_active = true;
            engine.last_patch_key = None;
            engine.cached_patched_forge = None;
            engine.patched_arena_cache.clear();
            return true;
        }
        false
    });
    if !has_cf {
        return -1;
    }
    (unsafe { forge_run_with_patch(std::ptr::null(), 0, std::ptr::null(), 0, plugin_id, 0) }) as i32
}

/// Extracts the pretty-printed JSON of a node (`group:<name>`, `/path/...`, or `<schema_name>`)
/// from the loaded baseline into `TEXT_BUF`. Returns 1 if found, 0 otherwise.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forge_extract_node(key_ptr: *const u8, key_len: usize) -> u32 {
    let key = unsafe { slice_to_str(key_ptr, key_len) };
    with_engine(|engine| {
        let Some(state) = &engine.baseline_state else {
            engine.text_buf.clear();
            return 0;
        };
        match state.extract_node_json(key) {
            Some(json) => {
                engine.text_buf = json.into_bytes();
                1
            }
            None => {
                engine.text_buf.clear();
                0
            }
        }
    })
}

/// Extracts a pretty-printed JSON counterpart from the loaded baseline matching the
/// structure and keys of `patch_str` into `TEXT_BUF`. Returns 1 if found, 0 otherwise.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forge_extract_baseline_for_patch(
    patch_ptr: *const u8,
    patch_len: usize,
    hint_ptr: *const u8,
    hint_len: usize,
) -> u32 {
    let patch_str = unsafe { slice_to_str(patch_ptr, patch_len) }.trim();
    let hint_str = unsafe { slice_to_str(hint_ptr, hint_len) }.trim();
    with_engine(|engine| {
        let Some(state) = &engine.baseline_state else {
            engine.text_buf.clear();
            return 0;
        };
        match extract_baseline_counterpart_json(state, patch_str, hint_str) {
            Some(json) => {
                engine.text_buf = json.into_bytes();
                1
            }
            None => {
                engine.text_buf.clear();
                0
            }
        }
    })
}

/// Runs Forge + the selected plugin (`plugin_id`), optionally patching `patch_str`
/// into the loaded baseline as a replacement node and computing full-picture conflict
/// diagnostics + `Before`/`After` file diffs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forge_run_with_patch(
    patch_ptr: *const u8,
    patch_len: usize,
    hint_ptr: *const u8,
    hint_len: usize,
    plugin_id: u32,
    parse_ms: u32,
) -> u32 {
    let patch_str = unsafe { slice_to_str(patch_ptr, patch_len) }.trim();
    let hint_str = unsafe { slice_to_str(hint_ptr, hint_len) }.trim();

    with_engine(|engine| {
        // Case 1: Empty patch -> render the loaded baseline directly
        if patch_str.is_empty() {
            let Some(_state) = &engine.baseline_state else {
                engine.result_arena = build_flat_arena(ArenaBuildInput {
                    forge: None,
                    include_forge_tables: false,
                    files: &[],
                    diagnostics: &[],
                    flags: 0,
                    detected_node_kind: NODE_KIND_NONE,
                    target_summary: "No baseline or input loaded",
                    parse_ms: 0,
                    generate_ms: 0,
                    source_bytes_len: 0,
                });
                return 0;
            };
            if let Some(forge) = &engine.baseline_forge {
                if let Some(cached_arena) = engine.baseline_arena_cache.get(&plugin_id) {
                    engine.result_arena.clone_from(cached_arena);
                    return 1;
                }
                let mut diags = engine.baseline_diagnostics.clone();
                let mut flags = FLAG_BASELINE_LOADED | FLAG_OK_FORGE;
                let mut arena_files: Vec<ArenaFile> = Vec::new();
                if plugin_id == PLUGIN_CUSTOM_JS {
                    flags |= FLAG_PLUGIN_OK;
                } else {
                    if !engine.baseline_files_cache.contains_key(&plugin_id) {
                        match run_builtin_plugin(forge, plugin_id) {
                            Ok(m) => {
                                engine.baseline_files_cache.insert(plugin_id, Ok(m));
                            }
                            Err(e) => {
                                let mut err_diags = Vec::new();
                                push_forge_err_diagnostics(&e.into(), &mut err_diags);
                                engine.baseline_files_cache.insert(plugin_id, Err(err_diags));
                            }
                        }
                    }
                    match engine.baseline_files_cache.get(&plugin_id) {
                        Some(Ok(files_map)) => {
                            flags |= FLAG_PLUGIN_OK;
                            arena_files = compute_diff_files(None, files_map);
                        }
                        Some(Err(err_diags)) => {
                            diags.extend(err_diags.iter().cloned());
                        }
                        None => {}
                    }
                }
                let arena = build_flat_arena(ArenaBuildInput {
                    forge: Some(forge),
                    include_forge_tables: plugin_needs_forge_tables(plugin_id),
                    files: &arena_files,
                    diagnostics: &diags,
                    flags,
                    detected_node_kind: NODE_KIND_FULL_SPEC,
                    target_summary: "Baseline (Unmodified)",
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: engine.baseline_raw_len,
                });
                engine.baseline_arena_cache.insert(plugin_id, arena.clone());
                engine.result_arena = arena;
                return 1;
            } else {
                engine.result_arena = build_flat_arena(ArenaBuildInput {
                    forge: None,
                    include_forge_tables: false,
                    files: &[],
                    diagnostics: &engine.baseline_diagnostics,
                    flags: FLAG_BASELINE_LOADED,
                    detected_node_kind: NODE_KIND_FULL_SPEC,
                    target_summary: "Baseline (Has Upstream Conflicts)",
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: engine.baseline_raw_len,
                });
                return 0;
            }
        }

        // Case 2: Baseline is loaded and replacement node is non-empty -> detect & patch into baseline
        if engine.baseline_state.is_some() {
            let same_patch = engine
                .last_patch_key
                .as_ref()
                .is_some_and(|(p, h)| p == patch_str && h == hint_str);

            if same_patch
                && plugin_id != PLUGIN_CUSTOM_JS
                && let Some(cached_arena) = engine.patched_arena_cache.get(&plugin_id)
            {
                engine.result_arena.clone_from(cached_arena);
                return if engine.cached_patched_forge.is_some() { 1 } else { 0 };
            }

            // Ensure baseline cache for `plugin_id` is warm if baseline is valid
            if plugin_id != PLUGIN_CUSTOM_JS
                && !engine.baseline_files_cache.contains_key(&plugin_id)
                && let Some(base_forge) = &engine.baseline_forge
            {
                match run_builtin_plugin(base_forge, plugin_id) {
                    Ok(base_files) => {
                        engine.baseline_files_cache.insert(plugin_id, Ok(base_files));
                    }
                    Err(e) => {
                        let mut err_diags = Vec::new();
                        push_forge_err_diagnostics(&e.into(), &mut err_diags);
                        engine.baseline_files_cache.insert(plugin_id, Err(err_diags));
                    }
                }
            }

            if same_patch && let Some(patched_forge) = &engine.cached_patched_forge {
                let mut diags = engine.cached_patch_diags.clone();
                let mut flags = FLAG_BASELINE_LOADED | FLAG_PATCHED_INTO_BASELINE | FLAG_OK_FORGE;
                let mut arena_files = Vec::new();
                if plugin_id == PLUGIN_CUSTOM_JS {
                    flags |= FLAG_PLUGIN_OK;
                } else {
                    match run_builtin_plugin(patched_forge, plugin_id) {
                        Ok(after_files) => {
                            flags |= FLAG_PLUGIN_OK;
                            let before_ref = engine
                                .baseline_files_cache
                                .get(&plugin_id)
                                .and_then(|r| r.as_ref().ok());
                            arena_files = compute_diff_files(before_ref, &after_files);
                        }
                        Err(p_err) => {
                            push_forge_err_diagnostics(&p_err.into(), &mut diags);
                        }
                    }
                }
                let arena = build_flat_arena(ArenaBuildInput {
                    forge: Some(patched_forge),
                    include_forge_tables: plugin_needs_forge_tables(plugin_id),
                    files: &arena_files,
                    diagnostics: &diags,
                    flags,
                    detected_node_kind: engine.cached_patch_kind,
                    target_summary: &engine.cached_patch_summary,
                    parse_ms,
                    generate_ms: 0,
                    source_bytes_len: engine.cached_patch_source_len,
                });
                if plugin_id != PLUGIN_CUSTOM_JS {
                    engine.patched_arena_cache.insert(plugin_id, arena.clone());
                }
                engine.result_arena = arena;
                return 1;
            }

            engine.patched_arena_cache.clear();
            engine.cached_patched_forge = None;
            engine.last_patch_key = Some((patch_str.to_owned(), hint_str.to_owned()));

            let Some(state) = &engine.baseline_state else {
                return 0;
            };
            let outcome = match apply_replacement_patch(state, patch_str, hint_str) {
                Ok(o) => o,
                Err(err_msg) => {
                    let diags = vec![ArenaDiagnostic {
                        severity: DiagnosticSeverity::Error,
                        code: "REPLACEMENT_PARSE_ERROR".to_owned(),
                        message: err_msg,
                        json_pointer: String::new(),
                        related_pointer: String::new(),
                    }];
                    engine.result_arena = build_flat_arena(ArenaBuildInput {
                        forge: None,
                        include_forge_tables: false,
                        files: &[],
                        diagnostics: &diags,
                        flags: FLAG_BASELINE_LOADED | FLAG_PATCHED_INTO_BASELINE,
                        detected_node_kind: NODE_KIND_NONE,
                        target_summary: "Invalid Replacement JSON",
                        parse_ms,
                        generate_ms: 0,
                        source_bytes_len: patch_len as u32,
                    });
                    return 0;
                }
            };

            let mut diags = outcome.diagnostics;
            let detected_kind = outcome.detected_kind;
            let summary = outcome.target_summary;
            let source_bytes_len = outcome.patched_json.len() as u32;
            let parse_res = if outcome.pre_normalized {
                normalize::parse_forge_json_pre_normalized(&outcome.patched_json)
            } else {
                normalize::parse_forge_json(&outcome.patched_json)
            };

            match parse_res {
                Ok(patched_forge) => {
                    if let Some(state) = &engine.baseline_state {
                        detect_model_scope_shifts(state, &patched_forge, &mut diags);
                    }
                    // Cache plugin-agnostic patch diagnostics before running a specific plugin
                    // so plugin-specific errors (e.g. Cap'n Web reserved names) never leak across tabs.
                    let base_patch_diags = diags.clone();
                    let mut flags = FLAG_BASELINE_LOADED | FLAG_PATCHED_INTO_BASELINE | FLAG_OK_FORGE;
                    let mut arena_files = Vec::new();

                    if plugin_id == PLUGIN_CUSTOM_JS {
                        flags |= FLAG_PLUGIN_OK;
                    } else {
                        match run_builtin_plugin(&patched_forge, plugin_id) {
                            Ok(after_files) => {
                                flags |= FLAG_PLUGIN_OK;
                                let before_ref = engine
                                    .baseline_files_cache
                                    .get(&plugin_id)
                                    .and_then(|r| r.as_ref().ok());
                                arena_files = compute_diff_files(before_ref, &after_files);
                                if before_ref.is_some()
                                    && arena_files
                                        .iter()
                                        .all(|f| matches!(f.status, arena::DiffStatus::Unchanged))
                                    && patch::spec_has_paths_without_sdk_extensions(patch_str)
                                {
                                    diags.push(ArenaDiagnostic {
                                        severity: DiagnosticSeverity::Info,
                                        code: "NO_SDK_EXTENSIONS".to_owned(),
                                        message: "No SDK or CLI files changed for this patch because its operations have no Forge/Stainless/Fern routing extensions (`x-forge-group-name`, `x-forge-method-name`, or `x-forge-commands`). Add those extensions to generate SDK/CLI methods.".to_owned(),
                                        json_pointer: "/paths".to_owned(),
                                        related_pointer: String::new(),
                                    });
                                }
                            }
                            Err(p_err) => {
                                push_forge_err_diagnostics(&p_err.into(), &mut diags);
                            }
                        }
                    }

                    let arena = build_flat_arena(ArenaBuildInput {
                        forge: Some(&patched_forge),
                        include_forge_tables: plugin_needs_forge_tables(plugin_id),
                        files: &arena_files,
                        diagnostics: &diags,
                        flags,
                        detected_node_kind: detected_kind,
                        target_summary: &summary,
                        parse_ms,
                        generate_ms: 0,
                        source_bytes_len,
                    });
                    engine.cached_patch_diags = base_patch_diags;
                    engine.cached_patch_kind = detected_kind;
                    engine.cached_patch_summary = summary;
                    engine.cached_patch_source_len = source_bytes_len;
                    engine.cached_patched_forge = Some(patched_forge);
                    if plugin_id != PLUGIN_CUSTOM_JS {
                        engine.patched_arena_cache.insert(plugin_id, arena.clone());
                    }
                    engine.result_arena = arena;
                    1
                }
                Err(f_err) => {
                    // Layer 2 safety net: if the upstream baseline itself could not compile even
                    // after schema-collision isolation and the patch itself has no patch-level
                    // conflict errors, fall back to compiling a full OpenAPI document standalone.
                    let has_patch_errors = diags.iter().any(|d| d.severity == DiagnosticSeverity::Error);
                    if engine.baseline_forge.is_none()
                        && !has_patch_errors
                        && detected_kind == NODE_KIND_FULL_SPEC
                        && let Ok(standalone_forge) = normalize::parse_forge_json(patch_str)
                    {
                        diags.push(ArenaDiagnostic {
                            severity: DiagnosticSeverity::Warning,
                            code: "UPSTREAM_BASELINE_FALLBACK".to_owned(),
                            message: format!(
                                "Compiled this bundle standalone because the upstream baseline has an unrelated compile error: {f_err}"
                            ),
                            json_pointer: String::new(),
                            related_pointer: String::new(),
                        });
                        if standalone_forge.groups().all(|g| g.methods().len() == 0)
                            && patch::spec_has_paths_without_sdk_extensions(patch_str)
                        {
                            diags.push(ArenaDiagnostic {
                                severity: DiagnosticSeverity::Info,
                                code: "NO_SDK_EXTENSIONS".to_owned(),
                                message: "No SDK groups or CLI methods were generated (0 groups, 0 methods). Forge only generates SDK/CLI code for operations annotated with `x-forge-group-name` / `x-forge-method-name` (or `x-forge-commands`, or Stainless/Fern extensions).".to_owned(),
                                json_pointer: "/paths".to_owned(),
                                related_pointer: String::new(),
                            });
                        }
                        let base_patch_diags = diags.clone();
                        let mut flags = FLAG_BASELINE_LOADED | FLAG_PATCHED_INTO_BASELINE | FLAG_OK_FORGE;
                        let mut arena_files = Vec::new();
                        if plugin_id == PLUGIN_CUSTOM_JS {
                            flags |= FLAG_PLUGIN_OK;
                        } else {
                            match run_builtin_plugin(&standalone_forge, plugin_id) {
                                Ok(after_files) => {
                                    flags |= FLAG_PLUGIN_OK;
                                    arena_files = compute_diff_files(None, &after_files);
                                }
                                Err(p_err) => push_forge_err_diagnostics(&p_err.into(), &mut diags),
                            }
                        }
                        let arena = build_flat_arena(ArenaBuildInput {
                            forge: Some(&standalone_forge),
                            include_forge_tables: plugin_needs_forge_tables(plugin_id),
                            files: &arena_files,
                            diagnostics: &diags,
                            flags,
                            detected_node_kind: detected_kind,
                            target_summary: "Standalone Fallback (Upstream Baseline Had Conflicts)",
                            parse_ms,
                            generate_ms: 0,
                            source_bytes_len: patch_len as u32,
                        });
                        engine.cached_patch_diags = base_patch_diags;
                        engine.cached_patch_kind = detected_kind;
                        engine.cached_patch_summary =
                            "Standalone Fallback (Upstream Baseline Had Conflicts)".to_owned();
                        engine.cached_patch_source_len = patch_len as u32;
                        engine.cached_patched_forge = Some(standalone_forge);
                        if plugin_id != PLUGIN_CUSTOM_JS {
                            engine.patched_arena_cache.insert(plugin_id, arena.clone());
                        }
                        engine.result_arena = arena;
                        return 1;
                    }
                    push_forge_err_diagnostics(&f_err, &mut diags);
                    let arena = build_flat_arena(ArenaBuildInput {
                        forge: None,
                        include_forge_tables: false,
                        files: &[],
                        diagnostics: &diags,
                        flags: FLAG_BASELINE_LOADED | FLAG_PATCHED_INTO_BASELINE,
                        detected_node_kind: detected_kind,
                        target_summary: &summary,
                        parse_ms,
                        generate_ms: 0,
                        source_bytes_len,
                    });
                    engine.cached_patch_kind = detected_kind;
                    engine.cached_patch_summary = summary;
                    engine.cached_patch_source_len = source_bytes_len;
                    if plugin_id != PLUGIN_CUSTOM_JS {
                        engine.patched_arena_cache.insert(plugin_id, arena.clone());
                    }
                    engine.result_arena = arena;
                    0
                }
            }
        } else {
            // Case 3: No baseline loaded -> run directly on `patch_str` as a standalone OpenAPI doc
            let mut diags = Vec::new();
            collect_standalone_diagnostics(patch_str, &mut diags);
            match normalize::parse_forge_json(patch_str) {
                Ok(forge) => {
                    let mut flags = FLAG_OK_FORGE;
                    let mut arena_files = Vec::new();
                    if forge.groups().all(|g| g.methods().len() == 0)
                        && patch::spec_has_paths_without_sdk_extensions(patch_str)
                    {
                        diags.push(ArenaDiagnostic {
                            severity: DiagnosticSeverity::Info,
                            code: "NO_SDK_EXTENSIONS".to_owned(),
                            message: "No SDK groups or CLI methods were generated (0 groups, 0 methods). Forge only generates SDK/CLI code for operations annotated with `x-forge-group-name` / `x-forge-method-name` (or `x-forge-commands`, or Stainless/Fern extensions).".to_owned(),
                            json_pointer: "/paths".to_owned(),
                            related_pointer: String::new(),
                        });
                    }
                    if plugin_id == PLUGIN_CUSTOM_JS {
                        flags |= FLAG_PLUGIN_OK;
                    } else {
                        match run_builtin_plugin(&forge, plugin_id) {
                            Ok(files) => {
                                flags |= FLAG_PLUGIN_OK;
                                arena_files = compute_diff_files(None, &files);
                            }
                            Err(e) => push_forge_err_diagnostics(&e.into(), &mut diags),
                        }
                    }
                    engine.result_arena = build_flat_arena(ArenaBuildInput {
                        forge: Some(&forge),
                        include_forge_tables: plugin_needs_forge_tables(plugin_id),
                        files: &arena_files,
                        diagnostics: &diags,
                        flags,
                        detected_node_kind: NODE_KIND_FULL_SPEC,
                        target_summary: "Standalone OpenAPI Document",
                        parse_ms,
                        generate_ms: 0,
                        source_bytes_len: patch_len as u32,
                    });
                    1
                }
                Err(e) => {
                    push_forge_err_diagnostics(&e, &mut diags);
                    engine.result_arena = build_flat_arena(ArenaBuildInput {
                        forge: None,
                        include_forge_tables: false,
                        files: &[],
                        diagnostics: &diags,
                        flags: 0,
                        detected_node_kind: NODE_KIND_FULL_SPEC,
                        target_summary: "Standalone OpenAPI Document (Invalid)",
                        parse_ms,
                        generate_ms: 0,
                        source_bytes_len: patch_len as u32,
                    });
                    0
                }
            }
        }
    })
}
