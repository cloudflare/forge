//! Cap'n-Proto-style zero-copy flat binary arena in `wasm.memory`.
//!
//! Instead of `wasm-bindgen` glue or per-object serialization across the WASM boundary,
//! the Rust core packs the entire `Forge` model, generated files (with Before/After diffs),
//! and full-picture diagnostics into a single 8-byte-aligned contiguous `[u8]` buffer
//! in WASM linear memory.
//!
//! JavaScript reads directly from `new DataView(wasm.memory.buffer, ptr, len)` and
//! `new Uint32Array(wasm.memory.buffer, ptr, wordLen)` with O(1) table indexing.

use forge::{
    Availability, Body, Content, Discriminator, EnumValue, Forge, Group, HttpMethod, Json, Location, Method, Model,
    Number, Object, Response, Scalar, Type,
};
use std::collections::HashMap;

pub const ARENA_MAGIC: u32 = 0x4652_4731; // "FRG1"
pub const ARENA_VERSION: u32 = 3;
pub const HEADER_WORDS: usize = 54;

pub const NODES_MAGIC: u32 = 0x4E4F_4431; // "NOD1"
pub const NODES_HEADER_WORDS: usize = 8;
pub const NODE_ROW_STRIDE: usize = 8;

// Arena header flag bits.
pub const FLAG_OK_FORGE: u32 = 1 << 0;
pub const FLAG_PLUGIN_OK: u32 = 1 << 1;
pub const FLAG_BASELINE_LOADED: u32 = 1 << 2;
pub const FLAG_PATCHED_INTO_BASELINE: u32 = 1 << 3;

// Table strides (in u32 words).
pub const GROUP_STRIDE: usize = 13;
pub const METHOD_STRIDE: usize = 23;
pub const MODEL_STRIDE: usize = 11;
pub const TYPE_STRIDE: usize = 6;
pub const FIELD_STRIDE: usize = 12;
pub const BODY_STRIDE: usize = 8;
pub const RESPONSE_STRIDE: usize = 9;
pub const CONTENT_STRIDE: usize = 7;
pub const DISCRIMINATOR_STRIDE: usize = 7;
pub const ENUM_VALUE_STRIDE: usize = 3;
pub const KV_STRIDE: usize = 5;
pub const FILE_STRIDE: usize = 9;
pub const DIAGNOSTIC_STRIDE: usize = 9;

pub const NONE_U32: u32 = u32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum DiffStatus {
    Unchanged = 0,
    Modified = 1,
    Added = 2,
    Deleted = 3,
}

#[derive(Clone, Debug)]
pub struct ArenaFile {
    pub path: String,
    pub content: String,
    pub before_content: String,
    pub status: DiffStatus,
    pub added_lines: u32,
    pub removed_lines: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum DiagnosticSeverity {
    Error = 0,
    Warning = 1,
    Info = 2,
}

#[derive(Clone, Debug)]
pub struct ArenaDiagnostic {
    pub severity: DiagnosticSeverity,
    pub code: String,
    pub message: String,
    pub json_pointer: String,
    pub related_pointer: String,
}

#[derive(Clone, Debug)]
pub struct BaselineNodeEntry {
    pub kind: u32, // 0 = ServiceGroup, 1 = Path, 2 = Operation, 3 = Schema
    pub key: String,
    pub label: String,
    pub group: String,
    pub sub_count: u32,
}

/// String interner backed by a contiguous UTF-8 byte pool.
struct BytePool {
    bytes: Vec<u8>,
    interned: HashMap<String, (u32, u32)>,
}

impl BytePool {
    fn with_capacity(cap: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(cap),
            interned: HashMap::with_capacity(4096),
        }
    }

    /// Interns a short/reused string, deduplicating identical strings.
    fn intern(&mut self, s: &str) -> (u32, u32) {
        if s.is_empty() {
            return (0, 0);
        }
        if let Some(&span) = self.interned.get(s) {
            return span;
        }
        let off = self.bytes.len() as u32;
        let len = s.len() as u32;
        self.bytes.extend_from_slice(s.as_bytes());
        let span = (off, len);
        if s.len() <= 256 {
            self.interned.insert(s.to_owned(), span);
        }
        span
    }

    /// Appends raw bytes (such as generated file content) without hash-map interning overhead.
    fn push_raw(&mut self, s: &str) -> (u32, u32) {
        if s.is_empty() {
            return (0, 0);
        }
        let off = self.bytes.len() as u32;
        let len = s.len() as u32;
        self.bytes.extend_from_slice(s.as_bytes());
        (off, len)
    }
}

/// An 8-byte-aligned arena buffer in WASM linear memory.
///
/// Backing the buffer with `Vec<u64>` rather than `Vec<u8>` guarantees 8-byte
/// alignment under Rust's allocator contract, which JS requires when
/// constructing `new Uint32Array(wasm.memory.buffer, ptr, wordLen)` directly.
#[derive(Clone, Default)]
pub struct AlignedArena(Vec<u64>);

impl AlignedArena {
    pub fn as_ptr(&self) -> *const u8 {
        self.0.as_ptr().cast::<u8>()
    }

    pub fn byte_len(&self) -> usize {
        self.0.len() * 8
    }
}

/// Builds the flat `NodesArena` buffer for the baseline node selector.
pub fn build_nodes_arena(
    entries: &[BaselineNodeEntry],
    paths_count: u32,
    schemas_count: u32,
    groups_count: u32,
) -> AlignedArena {
    let mut pool = BytePool::with_capacity(entries.len() * 64);
    let mut words = Vec::with_capacity(NODES_HEADER_WORDS + entries.len() * NODE_ROW_STRIDE);
    words.resize(NODES_HEADER_WORDS, 0);

    for entry in entries {
        let (key_off, key_len) = pool.intern(&entry.key);
        let (label_off, label_len) = pool.intern(&entry.label);
        let (group_off, group_len) = pool.intern(&entry.group);
        words.push(entry.kind);
        words.push(key_off);
        words.push(key_len);
        words.push(label_off);
        words.push(label_len);
        words.push(group_off);
        words.push(group_len);
        words.push(entry.sub_count);
    }

    let utf8_byte_offset = (words.len() * 4) as u32;
    words[0] = NODES_MAGIC;
    words[1] = entries.len() as u32;
    words[2] = utf8_byte_offset;
    words[3] = paths_count;
    words[4] = schemas_count;
    words[5] = groups_count;
    words[6] = pool.bytes.len() as u32;
    words[7] = 0;

    pack_words_and_bytes(&words, &pool.bytes)
}

pub struct ArenaBuildInput<'a> {
    pub forge: Option<&'a Forge>,
    pub include_forge_tables: bool,
    pub files: &'a [ArenaFile],
    pub diagnostics: &'a [ArenaDiagnostic],
    pub flags: u32,
    pub detected_node_kind: u32,
    pub target_summary: &'a str,
    pub parse_ms: u32,
    pub generate_ms: u32,
    pub source_bytes_len: u32,
}

/// Packs the complete `Forge` AST, generated `ArenaFile`s, and `ArenaDiagnostic`s
/// into a single flat Cap'n-Proto-style binary arena.
pub fn build_flat_arena(input: ArenaBuildInput<'_>) -> AlignedArena {
    let mut pool = BytePool::with_capacity(1024 * 512);
    let mut u32_list: Vec<u32> = Vec::with_capacity(16384);

    let mut groups_words: Vec<u32> = Vec::new();
    let mut methods_words: Vec<u32> = Vec::new();
    let mut models_words: Vec<u32> = Vec::new();
    let mut types_words: Vec<u32> = Vec::new();
    let mut fields_words: Vec<u32> = Vec::new();
    let mut bodies_words: Vec<u32> = Vec::new();
    let mut responses_words: Vec<u32> = Vec::new();
    let mut contents_words: Vec<u32> = Vec::new();
    let mut discriminators_words: Vec<u32> = Vec::new();
    let mut enum_values_words: Vec<u32> = Vec::new();
    let mut kv_words: Vec<u32> = Vec::new();
    let mut files_words: Vec<u32> = Vec::with_capacity(input.files.len() * FILE_STRIDE);
    let mut diag_words: Vec<u32> = Vec::with_capacity(input.diagnostics.len() * DIAGNOSTIC_STRIDE);

    let mut version_span = (0u32, 0u32);
    let mut desc_span = (0u32, 0u32);
    let mut base_url_span = (0u32, 0u32);
    let mut top_groups_span = (0u32, 0u32);
    let mut top_models_span = (0u32, 0u32);
    let mut forge_ext_span = (0u32, 0u32);
    let mut summary_groups_count = 0u32;
    let mut summary_methods_count = 0u32;
    let mut summary_models_count = 0u32;
    let mut summary_types_count = 0u32;

    if let Some(forge) = input.forge {
        version_span = pool.intern(&forge.version);
        desc_span = pool.intern(&forge.description);
        base_url_span = pool.intern(&forge.base_url);

        if input.include_forge_tables {
            let mut builder = ForgeTableBuilder {
                forge,
                pool: &mut pool,
                u32_list: &mut u32_list,
                groups_words: &mut groups_words,
                methods_words: &mut methods_words,
                models_words: &mut models_words,
                types_words: &mut types_words,
                fields_words: &mut fields_words,
                bodies_words: &mut bodies_words,
                responses_words: &mut responses_words,
                contents_words: &mut contents_words,
                discriminators_words: &mut discriminators_words,
                enum_values_words: &mut enum_values_words,
                kv_words: &mut kv_words,
                group_map: HashMap::new(),
                method_map: HashMap::new(),
                model_map: HashMap::new(),
            };
            forge_ext_span = builder.encode_extensions(forge.extensions());
            builder.populate(&mut top_groups_span, &mut top_models_span);
            summary_groups_count = (groups_words.len() / GROUP_STRIDE) as u32;
            summary_methods_count = (methods_words.len() / METHOD_STRIDE) as u32;
            summary_models_count = (models_words.len() / MODEL_STRIDE) as u32;
            summary_types_count = (types_words.len() / TYPE_STRIDE) as u32;
        } else {
            for g in forge.groups() {
                summary_groups_count += 1;
                summary_methods_count += g.methods().len() as u32;
                summary_models_count += g.models().len() as u32;
            }
        }
    }
    // Populate FILES_TABLE (Table 11).
    for file in input.files {
        let (path_off, path_len) = pool.intern(&file.path);
        let (content_off, content_len) = pool.push_raw(&file.content);
        let (before_off, before_len) = if file.status == DiffStatus::Modified || file.status == DiffStatus::Deleted {
            pool.push_raw(&file.before_content)
        } else {
            (0, 0)
        };
        files_words.push(path_off);
        files_words.push(path_len);
        files_words.push(content_off);
        files_words.push(content_len);
        files_words.push(file.status as u32);
        files_words.push(before_off);
        files_words.push(before_len);
        files_words.push(file.added_lines);
        files_words.push(file.removed_lines);
    }

    // Populate DIAGNOSTICS_TABLE (Table 12).
    for diag in input.diagnostics {
        let (code_off, code_len) = pool.intern(&diag.code);
        let (msg_off, msg_len) = pool.intern(&diag.message);
        let (ptr_off, ptr_len) = pool.intern(&diag.json_pointer);
        let (rel_off, rel_len) = pool.intern(&diag.related_pointer);
        diag_words.push(diag.severity as u32);
        diag_words.push(code_off);
        diag_words.push(code_len);
        diag_words.push(msg_off);
        diag_words.push(msg_len);
        diag_words.push(ptr_off);
        diag_words.push(ptr_len);
        diag_words.push(rel_off);
        diag_words.push(rel_len);
    }

    let (summary_off, summary_len) = pool.intern(input.target_summary);

    let tables: [(&[u32], usize); 13] = [
        (&groups_words, GROUP_STRIDE),
        (&methods_words, METHOD_STRIDE),
        (&models_words, MODEL_STRIDE),
        (&types_words, TYPE_STRIDE),
        (&fields_words, FIELD_STRIDE),
        (&bodies_words, BODY_STRIDE),
        (&responses_words, RESPONSE_STRIDE),
        (&contents_words, CONTENT_STRIDE),
        (&discriminators_words, DISCRIMINATOR_STRIDE),
        (&enum_values_words, ENUM_VALUE_STRIDE),
        (&kv_words, KV_STRIDE),
        (&files_words, FILE_STRIDE),
        (&diag_words, DIAGNOSTIC_STRIDE),
    ];

    let total_table_words: usize = tables.iter().map(|(w, _)| w.len()).sum();
    let total_words = HEADER_WORDS + total_table_words + u32_list.len();
    let mut words = Vec::with_capacity(total_words);
    words.resize(HEADER_WORDS, 0);

    words[0] = ARENA_MAGIC;
    words[1] = ARENA_VERSION;
    words[2] = (input.flags & 0xFF) | ((input.detected_node_kind & 0xFF) << 8);
    words[3] = version_span.0;
    words[4] = version_span.1;
    words[5] = desc_span.0;
    words[6] = desc_span.1;
    words[7] = base_url_span.0;
    words[8] = base_url_span.1;
    words[9] = top_groups_span.0;
    words[10] = top_groups_span.1;
    words[11] = top_models_span.0;
    words[12] = top_models_span.1;
    words[13] = input.parse_ms;
    words[14] = input.generate_ms;
    words[15] = input.source_bytes_len;

    for (idx, (table_words, stride)) in tables.iter().enumerate() {
        let word_off = words.len() as u32;
        let row_count = (table_words.len() / stride) as u32;
        words[16 + idx * 2] = word_off;
        words[16 + idx * 2 + 1] = row_count;
        words.extend_from_slice(table_words);
    }

    let u32_list_word_off = words.len() as u32;
    let u32_list_len = u32_list.len() as u32;
    words.extend_from_slice(&u32_list);

    let utf8_byte_offset = (words.len() * 4) as u32;
    let utf8_byte_len = pool.bytes.len() as u32;

    words[42] = u32_list_word_off;
    words[43] = u32_list_len;
    words[44] = utf8_byte_offset;
    words[45] = utf8_byte_len;
    words[46] = summary_off;
    words[47] = summary_len;
    words[48] = forge_ext_span.0;
    words[49] = forge_ext_span.1;
    words[50] = summary_groups_count;
    words[51] = summary_methods_count;
    words[52] = summary_models_count;
    words[53] = summary_types_count;

    pack_words_and_bytes(&words, &pool.bytes)
}

fn pack_words_and_bytes(words: &[u32], bytes: &[u8]) -> AlignedArena {
    let words_byte_len = words.len() * 4;
    let u64_len = (words_byte_len + bytes.len()).div_ceil(8);
    let mut buf = vec![0u64; u64_len];
    // SAFETY: `buf` owns `u64_len * 8 >= words_byte_len + bytes.len()` initialized bytes.
    let dst = unsafe { std::slice::from_raw_parts_mut(buf.as_mut_ptr().cast::<u8>(), u64_len * 8) };
    for (i, &w) in words.iter().enumerate() {
        dst[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
    dst[words_byte_len..words_byte_len + bytes.len()].copy_from_slice(bytes);
    AlignedArena(buf)
}

struct ForgeTableBuilder<'a, 'f> {
    forge: &'f Forge,
    pool: &'a mut BytePool,
    u32_list: &'a mut Vec<u32>,
    groups_words: &'a mut Vec<u32>,
    methods_words: &'a mut Vec<u32>,
    models_words: &'a mut Vec<u32>,
    types_words: &'a mut Vec<u32>,
    fields_words: &'a mut Vec<u32>,
    bodies_words: &'a mut Vec<u32>,
    responses_words: &'a mut Vec<u32>,
    contents_words: &'a mut Vec<u32>,
    discriminators_words: &'a mut Vec<u32>,
    enum_values_words: &'a mut Vec<u32>,
    kv_words: &'a mut Vec<u32>,
    group_map: HashMap<Group<'f>, u32>,
    method_map: HashMap<Method<'f>, u32>,
    model_map: HashMap<Model<'f>, u32>,
}

impl<'a, 'f> ForgeTableBuilder<'a, 'f> {
    fn populate(&mut self, top_groups_span: &mut (u32, u32), top_models_span: &mut (u32, u32)) {
        // 1. Pre-register all groups in depth-first order.
        let all_groups: Vec<Group<'f>> = self.forge.groups().collect();
        for (idx, &g) in all_groups.iter().enumerate() {
            self.group_map.insert(g, idx as u32);
        }
        self.groups_words.resize(all_groups.len() * GROUP_STRIDE, 0);

        // 2. Pre-register all methods across all groups.
        let mut all_methods: Vec<Method<'f>> = Vec::new();
        for &g in &all_groups {
            for m in g.methods() {
                let idx = all_methods.len() as u32;
                self.method_map.insert(m, idx);
                all_methods.push(m);
            }
        }
        self.methods_words.resize(all_methods.len() * METHOD_STRIDE, 0);

        // 3. Pre-register all models (root + group-scoped).
        let root = self.forge.groups().next().expect("Forge always has a root group");
        let mut all_models: Vec<Model<'f>> = Vec::new();
        for m in root.models() {
            let idx = all_models.len() as u32;
            self.model_map.insert(m, idx);
            all_models.push(m);
        }
        for &g in &all_groups {
            for m in g.models() {
                if let std::collections::hash_map::Entry::Vacant(e) = self.model_map.entry(m) {
                    let idx = all_models.len() as u32;
                    e.insert(idx);
                    all_models.push(m);
                }
            }
        }

        // Top groups (direct children of root).
        let top_group_ids: Vec<u32> = root.children().map(|g| self.group_map[&g]).collect();
        *top_groups_span = self.push_u32_slice(&top_group_ids);
        let top_model_ids: Vec<u32> = root.models().map(|m| self.model_map[&m]).collect();
        *top_models_span = self.push_u32_slice(&top_model_ids);

        // 4. Encode groups (index 0 is always root, with empty path and parent NONE_U32).
        for (idx, &g) in all_groups.iter().enumerate() {
            let name_str = g.name().words().join(" ");
            let (name_off, name_len) = self.pool.intern(&name_str);
            let (desc_off, desc_len) = self.pool.intern(g.description());
            let mut path_ids = Vec::new();
            let mut curr = Some(g);
            while let Some(cg) = curr {
                if cg.parent().is_none() {
                    break;
                }
                path_ids.push(self.group_map[&cg]);
                curr = cg.parent();
            }
            path_ids.reverse();
            let (path_off, path_len) = self.push_u32_slice(&path_ids);
            let child_ids: Vec<u32> = g.children().map(|c| self.group_map[&c]).collect();
            let (children_start, children_len) = self.push_u32_slice(&child_ids);
            let method_ids: Vec<u32> = g.methods().map(|m| self.method_map[&m]).collect();
            let (methods_start, methods_len) = self.push_u32_slice(&method_ids);
            let model_ids: Vec<u32> = g.models().map(|m| self.model_map[&m]).collect();
            let (models_start, models_len) = self.push_u32_slice(&model_ids);
            let parent_id = g.parent().map(|p| self.group_map[&p]).unwrap_or(NONE_U32);
            let base = idx * GROUP_STRIDE;
            self.groups_words[base] = name_off;
            self.groups_words[base + 1] = name_len;
            self.groups_words[base + 2] = desc_off;
            self.groups_words[base + 3] = desc_len;
            self.groups_words[base + 4] = path_off;
            self.groups_words[base + 5] = path_len;
            self.groups_words[base + 6] = children_start;
            self.groups_words[base + 7] = children_len;
            self.groups_words[base + 8] = methods_start;
            self.groups_words[base + 9] = methods_len;
            self.groups_words[base + 10] = models_start;
            self.groups_words[base + 11] = models_len;
            self.groups_words[base + 12] = parent_id;
        }

        // 5. Encode models (note: encoding types inside models may discover nested Model references).
        let mut model_idx = 0;
        while model_idx < all_models.len() {
            let m = all_models[model_idx];
            let (schema_off, schema_len) = self.pool.intern(m.schema_name());
            let name_str = m.name().words().join(" ");
            let (name_off, name_len) = self.pool.intern(&name_str);
            let (desc_off, desc_len) = self.pool.intern(m.description());
            let group_id = self.group_map[&m.group()];
            let ty_id = self.encode_type(m.ty(), None, None, &mut all_models);
            let flags = if m.is_deprecated() { 1u32 } else { 0u32 };
            let (ext_start, ext_len) = self.encode_extensions(m.extensions());
            let base = model_idx * MODEL_STRIDE;
            if self.models_words.len() < (model_idx + 1) * MODEL_STRIDE {
                self.models_words.resize((model_idx + 1) * MODEL_STRIDE, 0);
            }
            self.models_words[base] = schema_off;
            self.models_words[base + 1] = schema_len;
            self.models_words[base + 2] = name_off;
            self.models_words[base + 3] = name_len;
            self.models_words[base + 4] = group_id;
            self.models_words[base + 5] = desc_off;
            self.models_words[base + 6] = desc_len;
            self.models_words[base + 7] = ty_id;
            self.models_words[base + 8] = flags;
            self.models_words[base + 9] = ext_start;
            self.models_words[base + 10] = ext_len;
            model_idx += 1;
        }

        // 6. Encode methods.
        for (idx, &m) in all_methods.iter().enumerate() {
            let name_str = m.name().words().join(" ");
            let (name_off, name_len) = self.pool.intern(&name_str);
            let group_id = self.group_map[&m.group()];
            let verb_tag = match m.http_method() {
                HttpMethod::Get => 0,
                HttpMethod::Put => 1,
                HttpMethod::Post => 2,
                HttpMethod::Delete => 3,
                HttpMethod::Options => 4,
                HttpMethod::Head => 5,
                HttpMethod::Patch => 6,
                HttpMethod::Trace => 7,
                HttpMethod::Query => 8,
                HttpMethod::Connect => 9,
                HttpMethod::Other(_) => 10,
            };
            let (verb_off, verb_len) = self.pool.intern(m.http_method().as_str());
            let (path_off, path_len) = self.pool.intern(m.path());
            let (sum_off, sum_len) = self.pool.intern(m.summary());
            let (desc_off, desc_len) = self.pool.intern(m.description());
            let (conf_off, conf_len) = match m.confirmation() {
                Some(c) => self.pool.intern(c),
                None => (NONE_U32, 0),
            };
            let avail_bits: u32 = match m.availability() {
                None => 0,
                Some(Availability::Alpha) => 1,
                Some(Availability::Beta) => 2,
                Some(Availability::Preview) => 3,
                Some(Availability::GenerallyAvailable) => 4,
                Some(Availability::Deprecated) => 5,
            };
            let mut flags = avail_bits;
            if m.is_deprecated() {
                flags |= 1 << 3;
            }
            if m.is_hidden() {
                flags |= 1 << 4;
            }
            if m.confirmation().is_some() {
                flags |= 1 << 5;
            }

            let mut params_ty_id = NONE_U32;
            let req_ty_id = m
                .request()
                .map(|t| self.encode_type(t, Some(m), Some(&mut params_ty_id), &mut all_models))
                .unwrap_or(NONE_U32);
            let headers_ty_id = m
                .headers()
                .map(|obj| self.encode_object_as_type(obj, None, None, &mut all_models))
                .unwrap_or(NONE_U32);
            let body_id = m
                .body()
                .map(|b| self.encode_body(b, &mut all_models))
                .unwrap_or(NONE_U32);

            let resp_start = (self.responses_words.len() / RESPONSE_STRIDE) as u32;
            let mut resp_len = 0u32;
            for r in m.responses() {
                self.encode_response(r, &mut all_models);
                resp_len += 1;
            }

            let err_start = (self.responses_words.len() / RESPONSE_STRIDE) as u32;
            let mut err_len = 0u32;
            for r in m.errors() {
                self.encode_response(r, &mut all_models);
                err_len += 1;
            }

            let (ext_start, ext_len) = self.encode_extensions(m.extensions());

            let base = idx * METHOD_STRIDE;
            self.methods_words[base] = name_off;
            self.methods_words[base + 1] = name_len;
            self.methods_words[base + 2] = group_id;
            self.methods_words[base + 3] = verb_tag | (flags << 8);
            self.methods_words[base + 4] = verb_off;
            self.methods_words[base + 5] = verb_len;
            self.methods_words[base + 6] = path_off;
            self.methods_words[base + 7] = path_len;
            self.methods_words[base + 8] = sum_off;
            self.methods_words[base + 9] = sum_len;
            self.methods_words[base + 10] = desc_off;
            self.methods_words[base + 11] = desc_len;
            self.methods_words[base + 12] = conf_off;
            self.methods_words[base + 13] = conf_len;
            self.methods_words[base + 14] = req_ty_id;
            self.methods_words[base + 15] = headers_ty_id;
            self.methods_words[base + 16] = body_id;
            self.methods_words[base + 17] = resp_start;
            self.methods_words[base + 18] = (resp_len & 0xFFFF) | ((err_len & 0xFFFF) << 16);
            self.methods_words[base + 19] = err_start;
            self.methods_words[base + 20] = ext_start;
            self.methods_words[base + 21] = ext_len;
            self.methods_words[base + 22] = params_ty_id;
        }
    }

    fn encode_extensions<'e>(&mut self, iter: impl Iterator<Item = (&'e str, &'e Json)>) -> (u32, u32) {
        let start = (self.kv_words.len() / KV_STRIDE) as u32;
        let mut len = 0u32;
        for (k, v) in iter {
            let (k_off, k_len) = self.pool.intern(k);
            let json_str = json_to_string(v);
            let (v_off, v_len) = self.pool.intern(&json_str);
            self.kv_words.push(k_off);
            self.kv_words.push(k_len);
            self.kv_words.push(v_off);
            self.kv_words.push(v_len);
            self.kv_words.push(0);
            len += 1;
        }
        if len == 0 { (0, 0) } else { (start, len) }
    }

    fn push_u32_slice(&mut self, slice: &[u32]) -> (u32, u32) {
        if slice.is_empty() {
            return (0, 0);
        }
        let start = self.u32_list.len() as u32;
        let len = slice.len() as u32;
        self.u32_list.extend_from_slice(slice);
        (start, len)
    }

    fn encode_object_as_type(
        &mut self,
        obj: Object<'f>,
        method: Option<Method<'f>>,
        params_ty_out: Option<&mut u32>,
        all_models: &mut Vec<Model<'f>>,
    ) -> u32 {
        let mut field_rows: Vec<[u32; FIELD_STRIDE]> = Vec::new();
        let mut has_param_loc = false;
        for f in obj.fields() {
            let (wire_off, wire_len) = self.pool.intern(f.wire_name());
            let name_str = f.name().words().join(" ");
            let (name_off, name_len) = self.pool.intern(&name_str);
            let ty_id = self.encode_type(f.ty(), None, None, all_models);
            let mut flags = 0u32;
            if f.is_required() {
                flags |= 1 << 0;
            }
            if f.is_deprecated() {
                flags |= 1 << 1;
            }
            if f.is_read_only() {
                flags |= 1 << 2;
            }
            if f.is_sensitive() {
                flags |= 1 << 3;
            }
            let loc_bits: u32 = match method.and_then(|m| m.location(f)) {
                None => 0,
                Some(Location::Path) => 1,
                Some(Location::Query { exploded: false }) => 2,
                Some(Location::Query { exploded: true }) => 3,
            };
            if loc_bits != 0 {
                has_param_loc = true;
            }
            flags |= loc_bits << 4;
            let (desc_off, desc_len) = self.pool.intern(f.description());
            let (def_off, def_len) = match f.default() {
                Some(d) => {
                    let s = json_to_string(d);
                    self.pool.intern(&s)
                }
                None => (NONE_U32, 0),
            };
            let (ext_start, ext_len) = self.encode_extensions(f.extensions());
            field_rows.push([
                wire_off, wire_len, name_off, name_len, ty_id, flags, desc_off, desc_len, def_off, def_len, ext_start,
                ext_len,
            ]);
        }
        let fields_start = (self.fields_words.len() / FIELD_STRIDE) as u32;
        let fields_len = field_rows.len() as u32;
        for row in field_rows {
            self.fields_words.extend_from_slice(&row);
        }
        let extra_ty_id = obj
            .extra()
            .map(|t| self.encode_type(t, None, None, all_models))
            .unwrap_or(NONE_U32);
        let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
        self.types_words
            .extend_from_slice(&[3, 0, fields_start, fields_len, extra_ty_id, 0]);
        if has_param_loc
            && let Some(slot) = params_ty_out
            && *slot == NONE_U32
        {
            *slot = ty_idx;
        }
        ty_idx
    }

    fn encode_type(
        &mut self,
        ty: Type<'f>,
        method: Option<Method<'f>>,
        mut params_ty_out: Option<&mut u32>,
        all_models: &mut Vec<Model<'f>>,
    ) -> u32 {
        match ty {
            Type::Scalar(s) => {
                let (scalar_tag, num_tag) = match s {
                    Scalar::Unknown => (0, 0),
                    Scalar::Null => (1, 0),
                    Scalar::Boolean => (2, 0),
                    Scalar::String => (3, 0),
                    Scalar::Uuid => (4, 0),
                    Scalar::DateTime => (5, 0),
                    Scalar::Date => (6, 0),
                    Scalar::Bytes => (7, 0),
                    Scalar::Binary => (8, 0),
                    Scalar::Number(n) => {
                        let nt = match n {
                            Number::Int => 1,
                            Number::Int8 => 2,
                            Number::Int16 => 3,
                            Number::Int32 => 4,
                            Number::Int64 => 5,
                            Number::Uint8 => 6,
                            Number::Uint16 => 7,
                            Number::Uint32 => 8,
                            Number::Uint64 => 9,
                            Number::Float => 10,
                            Number::Double => 11,
                        };
                        (9, nt)
                    }
                };
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words
                    .extend_from_slice(&[0, scalar_tag | (num_tag << 8), 0, 0, 0, 0]);
                ty_idx
            }
            Type::Enum(e) => {
                let start = (self.enum_values_words.len() / ENUM_VALUE_STRIDE) as u32;
                let mut len = 0u32;
                for v in e.values() {
                    let (tag, s) = match v {
                        EnumValue::String(s) => (0u32, s.to_owned()),
                        EnumValue::Number(n) => (1u32, n.to_string()),
                        EnumValue::Boolean(b) => (2u32, if b { "true" } else { "false" }.to_owned()),
                    };
                    let (off, slen) = self.pool.intern(&s);
                    self.enum_values_words.extend_from_slice(&[tag, off, slen]);
                    len += 1;
                }
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words.extend_from_slice(&[1, 0, start, len, 0, 0]);
                ty_idx
            }
            Type::Array(a) => {
                let elem_id = self.encode_type(a.elem(), None, None, all_models);
                let min_items = a.min_items().map(|v| v as u32).unwrap_or(NONE_U32);
                let max_items = a.max_items().map(|v| v as u32).unwrap_or(NONE_U32);
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words
                    .extend_from_slice(&[2, elem_id, min_items, max_items, 0, 0]);
                ty_idx
            }
            Type::Object(o) => self.encode_object_as_type(o, method, params_ty_out, all_models),
            Type::Union(u) => {
                let member_ids: Vec<u32> = u
                    .members()
                    .map(|m| self.encode_type(m, None, None, all_models))
                    .collect();
                let (m_start, m_len) = self.push_u32_slice(&member_ids);
                let disc_id = u
                    .discriminator()
                    .map(|d| self.encode_discriminator(d, all_models))
                    .unwrap_or(NONE_U32);
                let flags = if u.is_exclusive() { 1u32 } else { 0u32 };
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words
                    .extend_from_slice(&[4, flags, m_start, m_len, disc_id, 0]);
                ty_idx
            }
            Type::Intersection(i) => {
                let member_ids: Vec<u32> = i
                    .members()
                    .map(|m| self.encode_type(m, method, params_ty_out.as_deref_mut(), all_models))
                    .collect();
                let (m_start, m_len) = self.push_u32_slice(&member_ids);
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words.extend_from_slice(&[5, m_start, m_len, 0, 0, 0]);
                ty_idx
            }
            Type::Model(m) => {
                let model_id = if let Some(&id) = self.model_map.get(&m) {
                    id
                } else {
                    let id = all_models.len() as u32;
                    self.model_map.insert(m, id);
                    all_models.push(m);
                    id
                };
                let ty_idx = (self.types_words.len() / TYPE_STRIDE) as u32;
                self.types_words.extend_from_slice(&[6, 0, model_id, 0, 0, 0]);
                ty_idx
            }
        }
    }

    fn encode_discriminator(&mut self, d: Discriminator<'f>, all_models: &mut Vec<Model<'f>>) -> u32 {
        let (wire_off, wire_len) = self.pool.intern(d.wire_name());
        let name_str = d.name().words().join(" ");
        let (name_off, name_len) = self.pool.intern(&name_str);
        let mut case_entries: Vec<(u32, u32, u32)> = Vec::new();
        for (val, ty) in d.cases() {
            let (v_off, v_len) = self.pool.intern(val);
            let ty_id = self.encode_type(ty, None, None, all_models);
            case_entries.push((v_off, v_len, ty_id));
        }
        let cases_start = (self.kv_words.len() / KV_STRIDE) as u32;
        let cases_len = case_entries.len() as u32;
        for (v_off, v_len, ty_id) in case_entries {
            self.kv_words.extend_from_slice(&[v_off, v_len, 0, 0, ty_id]);
        }
        let default_model_id = d
            .default()
            .and_then(|m| self.model_map.get(&m).copied())
            .unwrap_or(NONE_U32);
        let disc_idx = (self.discriminators_words.len() / DISCRIMINATOR_STRIDE) as u32;
        self.discriminators_words.extend_from_slice(&[
            wire_off,
            wire_len,
            name_off,
            name_len,
            cases_start,
            cases_len,
            default_model_id,
        ]);
        disc_idx
    }

    fn encode_body(&mut self, b: Body<'f>, all_models: &mut Vec<Model<'f>>) -> u32 {
        let mut content_rows: Vec<[u32; CONTENT_STRIDE]> = Vec::new();
        let json_content = b.json();
        let mut json_idx = NONE_U32;
        for (idx, c) in b.contents().enumerate() {
            if let Some(jc) = json_content
                && jc.media_type() == c.media_type()
            {
                json_idx = idx as u32;
            }
            content_rows.push(self.build_content_row(c, all_models));
        }
        let c_start = (self.contents_words.len() / CONTENT_STRIDE) as u32;
        let c_len = content_rows.len() as u32;
        for row in content_rows {
            self.contents_words.extend_from_slice(&row);
        }
        let (desc_off, desc_len) = self.pool.intern(b.description());
        let flags = if b.is_required() { 1u32 } else { 0u32 };
        let (ext_start, ext_len) = self.encode_extensions(b.extensions());
        let body_idx = (self.bodies_words.len() / BODY_STRIDE) as u32;
        self.bodies_words
            .extend_from_slice(&[flags, desc_off, desc_len, c_start, c_len, json_idx, ext_start, ext_len]);
        body_idx
    }

    fn encode_response(&mut self, r: Response<'f>, all_models: &mut Vec<Model<'f>>) -> u32 {
        let mut content_rows: Vec<[u32; CONTENT_STRIDE]> = Vec::new();
        let json_content = r.json();
        let mut json_idx = NONE_U32;
        for (idx, c) in r.contents().enumerate() {
            if let Some(jc) = json_content
                && jc.media_type() == c.media_type()
            {
                json_idx = idx as u32;
            }
            content_rows.push(self.build_content_row(c, all_models));
        }
        let c_start = (self.contents_words.len() / CONTENT_STRIDE) as u32;
        let c_len = content_rows.len() as u32;
        for row in content_rows {
            self.contents_words.extend_from_slice(&row);
        }
        let (st_off, st_len) = self.pool.intern(r.status());
        let (desc_off, desc_len) = self.pool.intern(r.description());
        let (ext_start, ext_len) = self.encode_extensions(r.extensions());
        let resp_idx = (self.responses_words.len() / RESPONSE_STRIDE) as u32;
        self.responses_words.extend_from_slice(&[
            st_off, st_len, desc_off, desc_len, c_start, c_len, json_idx, ext_start, ext_len,
        ]);
        resp_idx
    }

    fn build_content_row(&mut self, c: Content<'f>, all_models: &mut Vec<Model<'f>>) -> [u32; CONTENT_STRIDE] {
        let (mt_off, mt_len) = self.pool.intern(c.media_type());
        let ty_id = self.encode_type(c.ty(), None, None, all_models);
        let (desc_off, desc_len) = self.pool.intern(c.description());
        let (ext_start, ext_len) = self.encode_extensions(c.extensions());
        [mt_off, mt_len, ty_id, desc_off, desc_len, ext_start, ext_len]
    }
}

pub fn json_to_string(value: &Json) -> String {
    fn write_json(out: &mut String, value: &Json) {
        match value {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Number(n) => {
                use std::fmt::Write;
                let _ = write!(out, "{n}");
            }
            Json::String(s) => write_json_str(out, s),
            Json::Array(elements) => {
                out.push('[');
                for (i, element) in elements.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_json(out, element);
                }
                out.push(']');
            }
            Json::Object(members) => {
                out.push('{');
                for (i, (key, value)) in members.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_json_str(out, key);
                    out.push(':');
                    write_json(out, value);
                }
                out.push('}');
            }
        }
    }
    fn write_json_str(out: &mut String, s: &str) {
        out.push('"');
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    use std::fmt::Write;
                    let _ = write!(out, "\\u{:04x}", c as u32);
                }
                c => out.push(c),
            }
        }
        out.push('"');
    }
    let mut out = String::new();
    write_json(&mut out, value);
    out
}
