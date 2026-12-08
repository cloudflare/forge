//! Built-in plugins, sequential in-memory execution, and Before/After file diffing.

use crate::arena::{ArenaFile, DiffStatus};
use crate::capnweb;
use forge::{Err, File as _, Forge, Group};
use std::collections::{BTreeMap, HashMap};

pub const PLUGIN_TS: u32 = 0;
pub const PLUGIN_CAPNWEB: u32 = 1;
pub const PLUGIN_INSPECTOR: u32 = 2;
pub const PLUGIN_CUSTOM_JS: u32 = 3;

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

/// Runs the selected built-in plugin ID (0 = TypeScript, 1 = Cap'n Web, 2 = Inspector).
pub fn run_builtin_plugin(forge: &Forge, plugin_id: u32) -> Result<BTreeMap<String, String>, String> {
    match plugin_id {
        PLUGIN_TS => collect_plugin_files(forge, &crate::ts::Generator),
        PLUGIN_CAPNWEB => collect_plugin_files(forge, &capnweb::Generator),
        PLUGIN_INSPECTOR => collect_plugin_files(forge, &InspectorPlugin),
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
