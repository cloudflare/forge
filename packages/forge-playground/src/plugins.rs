//! Built-in plugins, sequential in-memory execution, and Before/After file diffing.

use crate::arena::{ArenaFile, DiffStatus};
use crate::capnweb;
use forge::{EnumValue, Err, File as _, Forge, Group, Location, Scalar, Type};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const PLUGIN_TS: u32 = 0;
pub const PLUGIN_CAPNWEB: u32 = 1;
pub const PLUGIN_INSPECTOR: u32 = 2;
pub const PLUGIN_CUSTOM_JS: u32 = 3;
pub const PLUGIN_CF_CLI: u32 = 4;

/// Local sequential plugin trait for WASM execution (avoiding `rayon` thread
/// spawning and enabling per-group incremental caching).
trait PlaygroundPlugin {
    type File: forge::File;
    fn root_files(&self, forge: &Forge) -> Result<Vec<Self::File>, Err>;
    fn group_files(&self, group: Group<'_>) -> Result<Vec<Self::File>, Err>;
}

impl PlaygroundPlugin for crate::ts::Generator {
    type File = crate::ts::File;
    fn root_files(&self, forge: &Forge) -> Result<Vec<Self::File>, Err> {
        crate::ts::Generator::root_files(self, forge)
    }
    fn group_files(&self, group: Group<'_>) -> Result<Vec<Self::File>, Err> {
        crate::ts::Generator::group_files(self, group)
    }
}

impl PlaygroundPlugin for capnweb::Generator {
    type File = capnweb::PlaygroundFile;
    fn root_files(&self, forge: &Forge) -> Result<Vec<Self::File>, Err> {
        capnweb::Generator::root_files(self, forge)
    }
    fn group_files(&self, group: Group<'_>) -> Result<Vec<Self::File>, Err> {
        capnweb::Generator::group_files(self, group)
    }
}

/// Runs a `PlaygroundPlugin` sequentially and returns a map of `path -> content`.
fn collect_plugin_files<P: PlaygroundPlugin>(forge: &Forge, plugin: &P) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    let root_files = plugin.root_files(forge).map_err(|e| e.to_string())?;
    for f in root_files {
        let path = f.path().to_owned();
        let bytes = f.content().map_err(|e| format!("{path}: {e}"))?;
        if !bytes.is_empty() {
            out.insert(path, String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    for group in forge.groups() {
        let group_files = plugin.group_files(group).map_err(|e| e.to_string())?;
        for f in group_files {
            let path = f.path().to_owned();
            let bytes = f.content().map_err(|e| format!("{path}: {e}"))?;
            if !bytes.is_empty() {
                out.insert(path, String::from_utf8_lossy(&bytes).into_owned());
            }
        }
    }
    Ok(out)
}

/// Runs the selected built-in plugin ID (0 = TypeScript, 1 = Cap'n Web, 2 = Inspector, 4 = cf CLI).
pub fn run_builtin_plugin(forge: &Forge, plugin_id: u32) -> Result<BTreeMap<String, String>, String> {
    match plugin_id {
        PLUGIN_TS => collect_plugin_files(forge, &crate::ts::Generator),
        PLUGIN_CAPNWEB => collect_plugin_files(forge, &capnweb::Generator),
        PLUGIN_INSPECTOR => collect_plugin_files(forge, &InspectorPlugin),
        PLUGIN_CF_CLI => collect_plugin_files(forge, &CfCliPlugin),
        _ => Ok(BTreeMap::new()),
    }
}

pub fn compute_diff_files(
    before: Option<&BTreeMap<String, String>>,
    after: &BTreeMap<String, String>,
) -> Vec<ArenaFile> {
    let mut files = Vec::with_capacity(after.len() + 16);
    match before {
        None => {
            for (path, content) in after {
                let added_lines = content.lines().count() as u32;
                files.push(ArenaFile {
                    path: path.clone(),
                    content: content.clone(),
                    before_content: String::new(),
                    status: DiffStatus::Unchanged,
                    added_lines,
                    removed_lines: 0,
                });
            }
        }
        Some(before_map) => {
            for (path, after_content) in after {
                if let Some(before_content) = before_map.get(path) {
                    if before_content == after_content {
                        files.push(ArenaFile {
                            path: path.clone(),
                            content: after_content.clone(),
                            before_content: String::new(),
                            status: DiffStatus::Unchanged,
                            added_lines: 0,
                            removed_lines: 0,
                        });
                    } else {
                        let (added, removed) = count_line_diff(before_content, after_content);
                        files.push(ArenaFile {
                            path: path.clone(),
                            content: after_content.clone(),
                            before_content: before_content.clone(),
                            status: DiffStatus::Modified,
                            added_lines: added,
                            removed_lines: removed,
                        });
                    }
                } else {
                    let added = after_content.lines().count() as u32;
                    files.push(ArenaFile {
                        path: path.clone(),
                        content: after_content.clone(),
                        before_content: String::new(),
                        status: DiffStatus::Added,
                        added_lines: added,
                        removed_lines: 0,
                    });
                }
            }
            for (path, before_content) in before_map {
                if !after.contains_key(path) {
                    let removed = before_content.lines().count() as u32;
                    files.push(ArenaFile {
                        path: path.clone(),
                        content: String::new(),
                        before_content: before_content.clone(),
                        status: DiffStatus::Deleted,
                        added_lines: 0,
                        removed_lines: removed,
                    });
                }
            }
        }
    }
    files.sort_by(|a, b| compare_paths(&a.path, &b.path));
    files
}

/// Counts added and removed lines between `before` and `after` using anchored prefix/suffix trimming
/// and line-frequency multiset / LCS estimation.
pub fn count_line_diff(before: &str, after: &str) -> (u32, u32) {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }
    let slice_a = &a[start..end_a];
    let slice_b = &b[start..end_b];
    if slice_a.is_empty() {
        return (slice_b.len() as u32, 0);
    }
    if slice_b.is_empty() {
        return (0, slice_a.len() as u32);
    }
    if slice_a.len().saturating_mul(slice_b.len()) <= 250_000 {
        // Exact DP LCS on the changed middle window.
        let mut prev = vec![0u32; slice_b.len() + 1];
        let mut curr = vec![0u32; slice_b.len() + 1];
        for &line_a in slice_a {
            for (j, &line_b) in slice_b.iter().enumerate() {
                curr[j + 1] = if line_a == line_b {
                    prev[j] + 1
                } else {
                    prev[j + 1].max(curr[j])
                };
            }
            std::mem::swap(&mut prev, &mut curr);
            curr.fill(0);
        }
        let lcs = prev[slice_b.len()];
        let added = (slice_b.len() as u32).saturating_sub(lcs);
        let removed = (slice_a.len() as u32).saturating_sub(lcs);
        (added, removed)
    } else {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for &l in slice_a {
            *counts.entry(l).or_insert(0) += 1;
        }
        let mut shared = 0usize;
        for &l in slice_b {
            if let Some(c) = counts.get_mut(l)
                && *c > 0
            {
                *c -= 1;
                shared += 1;
            }
        }
        let added = (slice_b.len() - shared) as u32;
        let removed = (slice_a.len() - shared) as u32;
        (added, removed)
    }
}

/// Orders paths as a file tree lists them: directories before files at each level.
pub fn compare_paths(a: &str, b: &str) -> std::cmp::Ordering {
    let mut a = a.split('/').peekable();
    let mut b = b.split('/').peekable();
    loop {
        match (a.next(), b.next()) {
            (Some(x), Some(y)) => {
                let (x_dir, y_dir) = (a.peek().is_some(), b.peek().is_some());
                let order = y_dir.cmp(&x_dir).then_with(|| x.cmp(y));
                if order.is_ne() {
                    return order;
                }
            }
            (x, y) => return x.is_some().cmp(&y.is_some()),
        }
    }
}

/// Built-in Inspector plugin that renders a structured Markdown & JSON overview of the linked `Forge` AST.
pub struct InspectorPlugin;

impl PlaygroundPlugin for InspectorPlugin {
    type File = capnweb::PlaygroundFile;

    fn root_files(&self, forge: &Forge) -> Result<Vec<Self::File>, Err> {
        let mut md = String::new();
        md.push_str(&format!("# Forge IR Overview (v{})\n\n", forge.version));
        if !forge.base_url.is_empty() {
            md.push_str(&format!("**Base URL:** `{}`\n\n", forge.base_url));
        }
        let group_count = forge.groups().count().saturating_sub(1);
        md.push_str(&format!("**Total groups:** {group_count}\n\n"));

        let root = forge.groups().next().expect("Forge always has a root group");
        let root_methods: Vec<_> = root.methods().collect();
        if !root_methods.is_empty() {
            md.push_str("## Root Methods\n\n| SDK Method | HTTP | Path | Availability |\n|---|---|---|---|\n");
            for m in root_methods {
                let avail = m.availability().map(|a| a.as_str()).unwrap_or("default");
                md.push_str(&format!(
                    "| `{}` | `{}` | `{}` | {} |\n",
                    m.name().camel(),
                    m.http_method().as_str(),
                    m.path(),
                    avail
                ));
            }
            md.push('\n');
        }

        let top_models: Vec<_> = root.models().collect();
        md.push_str(&format!(
            "## Top-Level Shared Models (`models.ts`) ({})\n\n",
            top_models.len()
        ));
        if !top_models.is_empty() {
            md.push_str("| Schema Key | SDK Type Name | Deprecated |\n|---|---|---|\n");
            for m in top_models {
                md.push_str(&format!(
                    "| `{}` | `{}` | {} |\n",
                    m.schema_name(),
                    m.name().pascal(),
                    if m.is_deprecated() { "yes" } else { "no" }
                ));
            }
            md.push('\n');
        }
        Ok(vec![capnweb::PlaygroundFile {
            path: "IR_OVERVIEW.md".to_owned(),
            content: md,
        }])
    }

    fn group_files(&self, group: Group<'_>) -> Result<Vec<Self::File>, Err> {
        if group.parent().is_none() {
            return Ok(Vec::new());
        }
        let dir = group.path().map(|n| n.camel()).collect::<Vec<_>>().join("/");
        let mut md = String::new();
        md.push_str(&format!(
            "# Group `{}`\n\n",
            group.path().map(|n| n.camel()).collect::<Vec<_>>().join(".")
        ));
        if !group.description().is_empty() {
            md.push_str(&format!("{}\n\n", group.description()));
        }
        let methods: Vec<_> = group.methods().collect();
        if !methods.is_empty() {
            md.push_str("## Methods\n\n| SDK Method | HTTP | Path | Availability |\n|---|---|---|---|\n");
            for m in methods {
                let avail = m.availability().map(|a| a.as_str()).unwrap_or("default");
                md.push_str(&format!(
                    "| `{}` | `{}` | `{}` | {} |\n",
                    m.name().camel(),
                    m.http_method().as_str(),
                    m.path(),
                    avail
                ));
            }
            md.push('\n');
        }
        let models: Vec<_> = group.models().collect();
        if !models.is_empty() {
            md.push_str("## Scoped Models\n\n| Schema Key | SDK Type Name |\n|---|---|\n");
            for m in models {
                md.push_str(&format!("| `{}` | `{}` |\n", m.schema_name(), m.name().pascal()));
            }
            md.push('\n');
        }
        Ok(vec![capnweb::PlaygroundFile {
            path: format!("{dir}/group.md"),
            content: md,
        }])
    }
}
/// Built-in `cf` CLI Command Generator (`PLUGIN_CF_CLI = 4`), emitting yargs command modules
/// (`src/<group>/cli.ts`) and `$ cf <group> <command> --help` previews for each service group.
struct CfCliPlugin;

#[derive(Clone)]
struct CliArgSpec {
    kebab_name: String,
    yargs_type: &'static str,
    type_display: String,
    choices: Vec<String>,
    required: bool,
    description: String,
    origin: &'static str,
}

fn cli_first_line(s: &str) -> String {
    s.lines().next().unwrap_or("").trim().replace("*/", "* /")
}

fn describe_cli_type(ty: Type<'_>, depth: usize) -> (&'static str, String, Vec<String>) {
    if depth > 4 {
        return ("string", "string".to_owned(), Vec::new());
    }
    match ty {
        Type::Scalar(s) => match s {
            Scalar::Boolean => ("boolean", "boolean".to_owned(), Vec::new()),
            Scalar::Number(_) => ("number", "number".to_owned(), Vec::new()),
            _ => ("string", "string".to_owned(), Vec::new()),
        },
        Type::Enum(e) => {
            let mut choices = Vec::new();
            for v in e.values() {
                match v {
                    EnumValue::String(s) => choices.push((*s).to_owned()),
                    EnumValue::Number(n) => choices.push(n.to_string()),
                    EnumValue::Boolean(b) => choices.push(b.to_string()),
                }
            }
            let disp = if choices.is_empty() {
                "string".to_owned()
            } else {
                choices
                    .iter()
                    .take(6)
                    .map(|c| format!("\"{c}\""))
                    .collect::<Vec<_>>()
                    .join(" | ")
            };
            ("string", disp, choices)
        }
        Type::Array(arr) => {
            let (_, inner, choices) = describe_cli_type(arr.elem(), depth + 1);
            ("array", format!("({inner})[]"), choices)
        }
        Type::Object(_) => ("string", "json".to_owned(), Vec::new()),
        Type::Intersection(inter) => {
            let mut described: Vec<(&'static str, String, Vec<String>)> = Vec::new();
            for member in inter.members() {
                if !matches!(member, Type::Scalar(Scalar::Null)) {
                    described.push(describe_cli_type(member, depth + 1));
                }
            }
            if described.is_empty() || described.iter().any(|(_, disp, _)| disp == "json") {
                ("string", "json".to_owned(), Vec::new())
            } else if let Some(with_choices) = described.iter().find(|(_, _, ch)| !ch.is_empty()) {
                with_choices.clone()
            } else {
                described
                    .into_iter()
                    .next()
                    .unwrap_or(("string", "string".to_owned(), Vec::new()))
            }
        }
        Type::Model(m) => describe_cli_type(m.ty(), depth + 1),
        Type::Union(u) => {
            let mut described: Vec<(&'static str, String, Vec<String>)> = Vec::new();
            for member in u.members() {
                if !matches!(member, Type::Scalar(Scalar::Null)) {
                    described.push(describe_cli_type(member, depth + 1));
                }
            }
            if described.is_empty() {
                ("string", "string".to_owned(), Vec::new())
            } else if described.len() == 1 {
                described.into_iter().next().unwrap()
            } else if described.iter().all(|(_, _, ch)| !ch.is_empty()) {
                let yargs_type = described[0].0;
                let mut merged_choices: Vec<String> = Vec::new();
                for (_, _, ch) in described {
                    for c in ch {
                        if !merged_choices.contains(&c) {
                            merged_choices.push(c);
                        }
                    }
                }
                let inner_disp = merged_choices
                    .iter()
                    .take(6)
                    .map(|c| format!("\"{c}\""))
                    .collect::<Vec<_>>()
                    .join(" | ");
                let disp = if yargs_type == "array" {
                    format!("({inner_disp})[]")
                } else {
                    inner_disp
                };
                (yargs_type, disp, merged_choices)
            } else if let Some((yt, disp, _)) = described.iter().find(|(_, disp, ch)| disp != "json" && ch.is_empty()) {
                (*yt, disp.clone(), Vec::new())
            } else if let Some((yt, _, _)) = described.iter().find(|(_, disp, _)| disp != "json") {
                let disp = if *yt == "array" {
                    "string[]".to_owned()
                } else {
                    "string".to_owned()
                };
                (*yt, disp, Vec::new())
            } else {
                described.into_iter().next().unwrap()
            }
        }
    }
}

fn escape_js_single_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

fn group_has_visible_methods(group: Group<'_>) -> bool {
    group.methods().any(|m| !m.is_hidden()) || group.children().any(group_has_visible_methods)
}

fn collect_body_cli_flags<'f>(
    ty: Type<'f>,
    depth: usize,
    body_required: bool,
    seen: &mut HashSet<String>,
    out: &mut Vec<CliArgSpec>,
) {
    if depth > 4 {
        return;
    }
    match ty {
        Type::Model(m) => collect_body_cli_flags(m.ty(), depth + 1, body_required, seen, out),
        Type::Object(obj) => {
            for f in obj.fields() {
                if f.is_read_only() {
                    continue;
                }
                let kebab = f.name().kebab();
                if kebab.is_empty() || !seen.insert(kebab.clone()) {
                    continue;
                }
                let (yargs_type, type_display, choices) = describe_cli_type(f.ty(), 0);
                out.push(CliArgSpec {
                    kebab_name: kebab,
                    yargs_type,
                    type_display,
                    choices,
                    required: body_required && f.is_required(),
                    description: cli_first_line(f.description()),
                    origin: "body",
                });
            }
        }
        Type::Intersection(inter) => {
            for member in inter.members() {
                collect_body_cli_flags(member, depth + 1, body_required, seen, out);
            }
        }
        Type::Union(u) => {
            let non_null: Vec<Type<'f>> = u
                .members()
                .filter(|m| !matches!(m, Type::Scalar(Scalar::Null)))
                .collect();
            if non_null.is_empty() {
                return;
            }
            let pre_seen = seen.clone();
            let mut variant_specs: Vec<Vec<CliArgSpec>> = Vec::with_capacity(non_null.len());
            for member in &non_null {
                let mut member_seen: HashSet<String> = HashSet::new();
                let mut member_out: Vec<CliArgSpec> = Vec::new();
                collect_body_cli_flags(*member, depth + 1, true, &mut member_seen, &mut member_out);
                variant_specs.push(member_out);
            }
            let mut common_required: Option<HashSet<String>> = None;
            for specs in &variant_specs {
                let req_set: HashSet<String> = specs
                    .iter()
                    .filter(|s| s.required)
                    .map(|s| s.kebab_name.clone())
                    .collect();
                common_required = Some(match common_required {
                    None => req_set,
                    Some(prev) => prev.intersection(&req_set).cloned().collect(),
                });
            }
            let common_required = common_required.unwrap_or_default();
            let mut emitted_indices: Vec<(String, usize)> = Vec::new();
            for specs in variant_specs {
                for mut spec in specs {
                    if pre_seen.contains(&spec.kebab_name) {
                        continue;
                    }
                    spec.required = body_required && common_required.contains(&spec.kebab_name);
                    if let Some((_, idx)) = emitted_indices.iter().find(|(k, _)| k == &spec.kebab_name) {
                        let existing = &mut out[*idx];
                        if !existing.choices.is_empty() && !spec.choices.is_empty() {
                            for c in spec.choices {
                                if !existing.choices.contains(&c) {
                                    existing.choices.push(c);
                                }
                            }
                            let inner_disp = existing
                                .choices
                                .iter()
                                .take(6)
                                .map(|c| format!("\"{c}\""))
                                .collect::<Vec<_>>()
                                .join(" | ");
                            existing.type_display = if existing.yargs_type == "array" {
                                format!("({inner_disp})[]")
                            } else {
                                inner_disp
                            };
                        } else if !existing.choices.is_empty() || !spec.choices.is_empty() {
                            existing.choices.clear();
                            existing.type_display = if existing.yargs_type == "array" {
                                "string[]".to_owned()
                            } else {
                                "string".to_owned()
                            };
                        } else if existing.type_display == "json" && spec.type_display != "json" {
                            existing.yargs_type = spec.yargs_type;
                            existing.type_display = spec.type_display;
                        }
                    } else {
                        let idx = out.len();
                        seen.insert(spec.kebab_name.clone());
                        emitted_indices.push((spec.kebab_name.clone(), idx));
                        out.push(spec);
                    }
                }
            }
        }
        _ => {}
    }
}

fn collect_response_output_fields<'f>(
    ty: Type<'f>,
    prefix: &str,
    depth: usize,
    visited_models: &mut HashSet<String>,
    out: &mut Vec<(String, String, bool, String)>,
) {
    if depth > 4 || out.len() >= 40 {
        return;
    }
    match ty {
        Type::Model(m) => {
            let sname = m.schema_name().to_owned();
            if !visited_models.insert(format!("{prefix}:{sname}")) {
                return;
            }
            collect_response_output_fields(m.ty(), prefix, depth + 1, visited_models, out);
        }
        Type::Array(arr) => {
            let next_prefix = if prefix.is_empty() {
                "[]".to_owned()
            } else {
                format!("{prefix}[]")
            };
            collect_response_output_fields(arr.elem(), &next_prefix, depth + 1, visited_models, out);
        }
        Type::Object(obj) => {
            for f in obj.fields() {
                let wire = f.wire_name();
                if matches!(wire, "errors" | "messages" | "success" | "result_info") && depth <= 1 {
                    continue;
                }
                let path = if prefix.is_empty() || prefix == "result" {
                    wire.to_owned()
                } else {
                    format!("{prefix}.{wire}")
                };
                let unwrapped = match f.ty() {
                    Type::Model(m) => m.ty(),
                    other => other,
                };
                match unwrapped {
                    Type::Object(_) | Type::Intersection(_) | Type::Array(_) if depth < 3 => {
                        collect_response_output_fields(f.ty(), &path, depth + 1, visited_models, out);
                    }
                    _ => {
                        let (_, disp, _) = describe_cli_type(f.ty(), 0);
                        out.push((path, disp, f.is_required(), cli_first_line(f.description())));
                    }
                }
            }
        }
        Type::Intersection(inter) => {
            for member in inter.members() {
                collect_response_output_fields(member, prefix, depth + 1, visited_models, out);
            }
        }
        Type::Union(u) => {
            for member in u.members() {
                if !matches!(member, Type::Scalar(Scalar::Null)) {
                    collect_response_output_fields(member, prefix, depth + 1, visited_models, out);
                }
            }
        }
        _ => {}
    }
}

impl PlaygroundPlugin for CfCliPlugin {
    type File = capnweb::PlaygroundFile;

    fn root_files(&self, forge: &Forge) -> Result<Vec<Self::File>, Err> {
        let mut out = String::new();
        out.push_str("// Generated by @cloudflare/forge - `cf` CLI root command catalog\n\n");
        out.push_str("export const cfCommands = [\n");
        if let Some(root) = forge.groups().next() {
            for m in root.methods() {
                if m.is_hidden() {
                    continue;
                }
                let cmd = m.name().kebab();
                let raw_desc = if m.summary().is_empty() {
                    m.description()
                } else {
                    m.summary()
                };
                let desc = escape_js_single_quoted(&cli_first_line(raw_desc));
                out.push_str(&format!("  {{ command: '{cmd}', describe: '{desc}' }},\n"));
            }
            for g in root.children() {
                if !group_has_visible_methods(g) {
                    continue;
                }
                let cmd = g.name().kebab();
                let desc = escape_js_single_quoted(&cli_first_line(g.description()));
                out.push_str(&format!("  {{ command: '{cmd}', describe: '{desc}' }},\n"));
            }
        }
        out.push_str("] as const;\n");
        Ok(vec![capnweb::PlaygroundFile {
            path: "src/cli.ts".to_owned(),
            content: out,
        }])
    }

    fn group_files(&self, group: Group<'_>) -> Result<Vec<Self::File>, Err> {
        let methods: Vec<_> = group.methods().filter(|m| !m.is_hidden()).collect();
        if methods.is_empty() {
            return Ok(Vec::new());
        }
        let dir = group.path().map(|n| n.snake()).collect::<Vec<_>>().join("/");
        let group_cmd = group.path().map(|n| n.kebab()).collect::<Vec<_>>().join(" ");
        let mut code = String::new();
        let display_cmd = if group_cmd.is_empty() {
            "cf".to_owned()
        } else {
            format!("cf {group_cmd}")
        };
        code.push_str(&format!(
            "// Generated `{display_cmd}` CLI commands (@cloudflare/forge)\n\n"
        ));
        for m in methods {
            let sub_cmd = m.name().kebab();
            let fn_ident = m.name().camel();
            let summary_raw = if !m.summary().is_empty() {
                m.summary()
            } else {
                m.description()
            };
            let summary = cli_first_line(summary_raw);

            let mut positionals: Vec<CliArgSpec> = Vec::new();
            let mut options: Vec<CliArgSpec> = Vec::new();
            let mut seen_flags: HashSet<String> = HashSet::new();

            let param_obj = match m.request() {
                Some(Type::Object(obj)) => Some(obj),
                Some(Type::Intersection(inter)) => inter.members().find_map(|member| match member {
                    Type::Object(obj) => Some(obj),
                    _ => None,
                }),
                _ => None,
            };
            let first_body_content = m.body().and_then(|b| b.contents().next());
            let is_json_body_media = first_body_content
                .map(|c| {
                    let mt = c
                        .media_type()
                        .split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    mt == "application/json" || mt.ends_with("+json")
                })
                .unwrap_or(true);
            let body_has_structured_fields = first_body_content.is_some_and(|c| {
                let unwrapped = match c.ty() {
                    Type::Model(model) => model.ty(),
                    other => other,
                };
                matches!(unwrapped, Type::Object(_) | Type::Intersection(_) | Type::Union(_))
            });
            let mut deferred_root_body: Option<forge::Field<'_>> = None;

            if let Some(req_obj) = param_obj {
                let has_located_fields = req_obj.fields().any(|rf| m.location(rf).is_some());
                for f in req_obj.fields() {
                    let loc = m.location(f);
                    let origin = match loc {
                        Some(Location::Path) => "path",
                        Some(Location::Query { .. }) => "query",
                        None => {
                            if f.is_read_only() {
                                continue;
                            }
                            "body"
                        }
                    };
                    let is_synthetic_root_body = loc.is_none()
                        && f.wire_name() == "body"
                        && (has_located_fields || !is_json_body_media || !body_has_structured_fields);
                    if is_synthetic_root_body {
                        deferred_root_body = Some(f);
                        continue;
                    }
                    let kebab = f.name().kebab();
                    if kebab.is_empty() || !seen_flags.insert(kebab.clone()) {
                        continue;
                    }
                    let is_path = origin == "path";
                    let is_body_required = m.body().is_none_or(|b| b.is_required());
                    let (yargs_type, type_display, choices) = describe_cli_type(f.ty(), 0);
                    let spec = CliArgSpec {
                        kebab_name: kebab,
                        yargs_type,
                        type_display,
                        choices,
                        required: is_path || (f.is_required() && (origin != "body" || is_body_required)),
                        description: cli_first_line(f.description()),
                        origin,
                    };
                    if is_path {
                        positionals.push(spec);
                    } else {
                        options.push(spec);
                    }
                }
            }

            if let Some(hdr_obj) = m.headers() {
                for f in hdr_obj.fields() {
                    let kebab = f.name().kebab();
                    if kebab.is_empty() || !seen_flags.insert(kebab.clone()) {
                        continue;
                    }
                    let (yargs_type, type_display, choices) = describe_cli_type(f.ty(), 0);
                    options.push(CliArgSpec {
                        kebab_name: kebab,
                        yargs_type,
                        type_display,
                        choices,
                        required: f.is_required(),
                        description: cli_first_line(f.description()),
                        origin: "header",
                    });
                }
            }

            let body_opts_before = options.len();
            if let Some(body) = m.body()
                && let Some(content) = first_body_content
            {
                collect_body_cli_flags(content.ty(), 0, body.is_required(), &mut seen_flags, &mut options);
            }
            let has_named_body_flags = options.len() > body_opts_before;
            if let Some(f) = deferred_root_body
                && !has_named_body_flags
            {
                let kebab = f.name().kebab();
                if !kebab.is_empty() && seen_flags.insert(kebab.clone()) {
                    let is_body_required = m.body().is_none_or(|b| b.is_required());
                    let (yargs_type, type_display, choices) = describe_cli_type(f.ty(), 0);
                    options.push(CliArgSpec {
                        kebab_name: kebab,
                        yargs_type,
                        type_display,
                        choices,
                        required: f.is_required() && is_body_required,
                        description: cli_first_line(f.description()),
                        origin: "body",
                    });
                }
            }
            let mut output_fields: Vec<(String, String, bool, String)> = Vec::new();
            let mut visited_models: HashSet<String> = HashSet::new();
            for resp in m.responses() {
                if let Some(content) = resp.contents().next() {
                    collect_response_output_fields(content.ty(), "", 0, &mut visited_models, &mut output_fields);
                }
                if !output_fields.is_empty() {
                    break;
                }
            }

            let pos_usage = positionals
                .iter()
                .map(|p| format!("<{}>", p.kebab_name))
                .collect::<Vec<_>>()
                .join(" ");
            let cmd_pattern = if pos_usage.is_empty() {
                sub_cmd.clone()
            } else {
                format!("{sub_cmd} {pos_usage}")
            };

            // Emit `$ cf ... --help` preview header
            code.push_str("/**\n");
            code.push_str(&format!(" * $ {display_cmd} {cmd_pattern} [options]\n"));
            if !summary.is_empty() {
                code.push_str(" *\n");
                code.push_str(&format!(" * {summary}\n"));
            }
            code.push_str(" *\n");
            code.push_str(&format!(" * Endpoint: {} {}\n", m.http_method().as_str(), m.path()));
            if !positionals.is_empty() {
                code.push_str(" *\n * Positionals:\n");
                for p in &positionals {
                    let desc = if p.description.is_empty() {
                        String::new()
                    } else {
                        format!(" -- {}", p.description)
                    };
                    code.push_str(&format!(
                        " *   <{}>  [{}] [required]{desc}\n",
                        p.kebab_name, p.type_display
                    ));
                }
            }
            let has_raw_body_flag = m.body().is_some() && !seen_flags.contains("body");
            if !options.is_empty() || m.confirmation().is_some() || has_raw_body_flag {
                code.push_str(" *\n * Options:\n");
                for opt in &options {
                    let req = if opt.required { " [required]" } else { "" };
                    let desc = if opt.description.is_empty() {
                        String::new()
                    } else {
                        format!(" -- {}", opt.description)
                    };
                    code.push_str(&format!(
                        " *   --{}  [{}]{req}{desc}\n",
                        opt.kebab_name, opt.type_display
                    ));
                }
                if m.confirmation().is_some() {
                    code.push_str(" *   --force  [boolean] -- Bypass interactive confirmation prompt\n");
                }
                if has_raw_body_flag {
                    let body_is_json = m
                        .body()
                        .and_then(|b| b.contents().next())
                        .map(|c| {
                            let mt = c.media_type().to_ascii_lowercase();
                            mt == "application/json" || mt.ends_with("+json")
                        })
                        .unwrap_or(true);
                    if body_is_json {
                        code.push_str(" *   --body  [json] -- Raw JSON request body payload\n");
                    } else {
                        code.push_str(" *   --body  [string] -- Raw request body payload\n");
                    }
                }
            }
            if !output_fields.is_empty() {
                code.push_str(" *\n * Output Fields (--json / --jq):\n");
                for (fpath, ftype, freq, fdesc) in &output_fields {
                    let req = if *freq { " [required]" } else { "" };
                    let desc = if fdesc.is_empty() {
                        String::new()
                    } else {
                        format!(" -- {fdesc}")
                    };
                    code.push_str(&format!(" *   {fpath}  [{ftype}]{req}{desc}\n"));
                }
            }
            code.push_str(" */\n");

            let escaped_summary = escape_js_single_quoted(&summary);
            code.push_str(&format!("export const {fn_ident}Command = {{\n"));
            code.push_str(&format!("  command: '{cmd_pattern}',\n"));
            code.push_str(&format!("  describe: '{escaped_summary}',\n"));
            code.push_str("  builder(yargs: any) {\n");
            code.push_str("    return yargs");
            for p in &positionals {
                let desc = escape_js_single_quoted(&p.description);
                let choices_part = if p.choices.is_empty() {
                    String::new()
                } else {
                    let list = p
                        .choices
                        .iter()
                        .map(|c| format!("'{}'", escape_js_single_quoted(c)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(", choices: [{list}] as const")
                };
                code.push_str(&format!(
                    "\n      .positional('{}', {{ type: '{}'{choices_part}, demandOption: true, describe: '{}' }})",
                    p.kebab_name, p.yargs_type, desc
                ));
            }
            for opt in &options {
                let desc = escape_js_single_quoted(&opt.description);
                let choices_part = if opt.choices.is_empty() {
                    String::new()
                } else {
                    let list = opt
                        .choices
                        .iter()
                        .map(|c| format!("'{}'", escape_js_single_quoted(c)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(", choices: [{list}] as const")
                };
                let req_part = if opt.required { ", demandOption: true" } else { "" };
                code.push_str(&format!(
                    "\n      .option('{}', {{ type: '{}'{choices_part}{req_part}, describe: '{}' }})",
                    opt.kebab_name, opt.yargs_type, desc
                ));
            }
            if m.confirmation().is_some() {
                code.push_str(
                    "\n      .option('force', { type: 'boolean', default: false, describe: 'Bypass confirmation prompt' })",
                );
            }
            code.push_str(";\n  },\n");
            code.push_str("  async handler(argv: Record<string, unknown>, client: any) {\n");
            if let Some(conf) = m.confirmation() {
                let escaped_conf = escape_js_single_quoted(conf);
                code.push_str(&format!(
                    "    if (!argv['force']) await client.confirm('{escaped_conf}');\n"
                ));
            }
            let _ = options.iter().any(|o| o.origin == "body");
            code.push_str(&format!(
                "    return client.request({{ method: '{}', path: '{}', argv }});\n",
                m.http_method().as_str(),
                escape_js_single_quoted(m.path())
            ));
            code.push_str("  },\n};\n\n");
        }
        let file_path = if dir.is_empty() {
            "src/root/cli.ts".to_owned()
        } else {
            format!("src/{dir}/cli.ts")
        };
        Ok(vec![capnweb::PlaygroundFile {
            path: file_path,
            content: code,
        }])
    }
}
