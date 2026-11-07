#!/usr/bin/env node
// Generates a compressed `#s=<deflate-raw+base64url>` Forge Playground URL or a static
// Cloudflare Worker preview directory (`--embed-out <dir>`) from:
//   node packages/forge-playground/scripts/encode-link.mjs --before <before.yaml|json> --after <after.yaml|json> [--base-url https://...] [--embed-out <dir>]
// or:
//   node packages/forge-playground/scripts/encode-link.mjs --spec <spec.yaml|json> [--embed-out <dir>] [--base-url https://...]
// or:
//   node packages/forge-playground/scripts/encode-link.mjs --patch <patch.yaml|json> [--embed-out <dir>] [--base-url https://...]
//
// Can also be imported by `ci-forge` (`mr-comment.ts`) to embed a 1-click
// "Open in Forge Playground" link on upstream service MRs.

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const yaml = req('yaml');

export function parseSpecText(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  return yaml.parse(trimmed);
}

function collectRefs(node, outSet = new Set()) {
  if (!node || typeof node !== 'object') {
    return outSet;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRefs(item, outSet);
    }
    return outSet;
  }
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/schemas/')) {
    outSet.add(node.$ref.slice('#/components/schemas/'.length));
  }
  for (const val of Object.values(node)) {
    collectRefs(val, outSet);
  }
  return outSet;
}

function pathSignature(pathItem) {
  if (!pathItem || typeof pathItem !== 'object') {
    return '';
  }
  for (const m of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head']) {
    const op = pathItem[m];
    if (op && typeof op === 'object') {
      if (typeof op.operationId === 'string' && op.operationId) {
        return `id:${op.operationId}`;
      }
      const rawGroup = op['x-forge-group-name'] ?? op['x-fern-sdk-group-name'];
      const g = Array.isArray(rawGroup) ? rawGroup.join('.') : rawGroup;
      const mn = op['x-forge-method-name'] ?? op['x-fern-sdk-method-name'];
      if (g && mn) {
        return `gm:${m}:${g}.${mn}`;
      }
    }
  }
  return '';
}

function canonicalizeJson(val) {
  if (Array.isArray(val)) {
    return val.map(canonicalizeJson);
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = canonicalizeJson(val[k]);
    }
    return out;
  }
  return val;
}

/**
 * Counts changed lines (removed + added) between two JSON values when pretty-printed,
 * so we can compare `Diff(Replace old -> new)` against `Diff(Delete old + Add new)`.
 */
function countReplacedLines(beforeVal, afterVal) {
  const a = JSON.stringify(canonicalizeJson(beforeVal), null, 2).split('\n');
  const b = JSON.stringify(canonicalizeJson(afterVal), null, 2).split('\n');
  const n = a.length;
  const m = b.length;
  let prev = new Uint32Array(m + 1);
  let curr = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    const ai = a[i - 1];
    for (let j = 1; j <= m; j++) {
      curr[j] = ai === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    [prev, curr] = [curr, prev];
    curr.fill(0);
  }
  const lcs = prev[m];
  return {
    replaceDiff: n - lcs + (m - lcs),
    separateDiff: n + m,
  };
}

/**
 * Pairs deleted keys and added keys by choosing the replacements that produce the smallest diff
 * compared to keeping them as separate deletions + additions (`replaceDiff * 2 <= separateDiff`).
 */
function pairByMinimumDiff(deletedKeys, addedKeys, beforeMap, afterMap, signatureFn = null) {
  const replaceMap = {};
  if (deletedKeys.length === 0 || addedKeys.length === 0) {
    return { replaceMap, remainingDeleted: deletedKeys };
  }
  const candidates = [];
  for (const oldK of deletedKeys) {
    const oldSig = signatureFn ? signatureFn(beforeMap[oldK]) : '';
    for (const newK of addedKeys) {
      const newSig = signatureFn ? signatureFn(afterMap[newK]) : '';
      const { replaceDiff, separateDiff } = countReplacedLines(beforeMap[oldK], afterMap[newK]);
      const sigMatch = Boolean(oldSig && oldSig === newSig);
      if (sigMatch || replaceDiff * 2 <= separateDiff) {
        candidates.push({
          oldK,
          newK,
          score: sigMatch ? -1 : replaceDiff / Math.max(1, separateDiff),
          replaceDiff,
        });
      }
    }
  }
  candidates.sort((x, y) => x.score - y.score || x.replaceDiff - y.replaceDiff);
  const usedOld = new Set();
  const usedNew = new Set();
  for (const c of candidates) {
    if (!usedOld.has(c.oldK) && !usedNew.has(c.newK)) {
      usedOld.add(c.oldK);
      usedNew.add(c.newK);
      replaceMap[c.oldK] = c.newK;
    }
  }
  const remainingDeleted = deletedKeys.filter((k) => !usedOld.has(k));
  return { replaceMap, remainingDeleted };
}

function diffObjectMap(beforeMap, afterMap, signatureFn = null) {
  const changed = {};
  const addedKeys = [];
  const deletedKeys = [];
  for (const [k, v] of Object.entries(afterMap)) {
    if (!Object.hasOwn(beforeMap, k)) {
      changed[k] = v;
      addedKeys.push(k);
    } else if (JSON.stringify(canonicalizeJson(beforeMap[k])) !== JSON.stringify(canonicalizeJson(v))) {
      changed[k] = v;
    }
  }
  for (const k of Object.keys(beforeMap)) {
    if (!Object.hasOwn(afterMap, k)) {
      deletedKeys.push(k);
    }
  }
  const { replaceMap, remainingDeleted } = pairByMinimumDiff(deletedKeys, addedKeys, beforeMap, afterMap, signatureFn);
  return { changed, replaceMap, deleted: remainingDeleted };
}

/**
 * Computes the minimal OpenAPI delta patch between `beforeDoc` and `afterDoc`
 * (including `x-forge-replace-paths`, `x-forge-replace-schemas`, `x-forge-delete-paths`,
 * and `x-forge-delete-schemas`) so even multi-megabyte service bundles produce a compact `#s=...` link.
 */
function inlineNonSchemaComponentRefs(val, components, seen = new Set()) {
  if (!val || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => inlineNonSchemaComponentRefs(item, components, seen));
  }
  if (typeof val.$ref === 'string') {
    const m = /^#\/components\/(parameters|responses|requestBodies|headers)\/(.+)$/.exec(val.$ref);
    if (m) {
      const [, section, rawName] = m;
      const name = rawName.replace(/~1/g, '/').replace(/~0/g, '~');
      const target = components?.[section]?.[name];
      if (target && !seen.has(val.$ref)) {
        const nextSeen = new Set(seen);
        nextSeen.add(val.$ref);
        return inlineNonSchemaComponentRefs(structuredClone(target), components, nextSeen);
      }
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = inlineNonSchemaComponentRefs(v, components, seen);
  }
  return out;
}

export function computeMinimalPatch(beforeDoc, afterDoc) {
  // Inline `components.{parameters,responses,requestBodies,headers}` before diffing so
  // edits to shared parameters/responses mark their referencing paths dirty and transitive
  // `#/components/schemas/<Name>` refs nested inside responses/requestBodies are collected.
  const beforePaths = inlineNonSchemaComponentRefs(beforeDoc?.paths ?? {}, beforeDoc?.components);
  const afterPaths = inlineNonSchemaComponentRefs(afterDoc?.paths ?? {}, afterDoc?.components);
  const beforeSchemas = inlineNonSchemaComponentRefs(beforeDoc?.components?.schemas ?? {}, beforeDoc?.components);
  const afterSchemas = inlineNonSchemaComponentRefs(afterDoc?.components?.schemas ?? {}, afterDoc?.components);
  const beforeCmds = beforeDoc?.['x-forge-commands'] ?? {};
  const afterCmds = afterDoc?.['x-forge-commands'] ?? {};
  const {
    changed: changedPaths,
    replaceMap: replacePaths,
    deleted: deletedPaths,
  } = diffObjectMap(beforePaths, afterPaths, pathSignature);
  const {
    changed: changedSchemas,
    replaceMap: replaceSchemas,
    deleted: deletedSchemas,
  } = diffObjectMap(beforeSchemas, afterSchemas);
  const { changed: changedCmds } = diffObjectMap(beforeCmds, afterCmds);
  // Also include any unprefixed schemas in `afterSchemas` transitively referenced by `changedPaths` or `changedSchemas`
  const queue = [...collectRefs(changedPaths), ...collectRefs(changedSchemas)];
  const seen = new Set(Object.keys(changedSchemas));
  while (queue.length > 0) {
    const sName = queue.pop();
    if (!sName || seen.has(sName)) {
      continue;
    }
    seen.add(sName);
    if (Object.hasOwn(afterSchemas, sName)) {
      changedSchemas[sName] = afterSchemas[sName];
      for (const nested of collectRefs(afterSchemas[sName])) {
        if (!seen.has(nested)) {
          queue.push(nested);
        }
      }
    }
  }
  const patch = {};
  const publicPrefix =
    afterDoc?.info?.['x-public-prefix'] ?? afterDoc?.['x-public-prefix'] ?? beforeDoc?.info?.['x-public-prefix'];
  if (publicPrefix) {
    patch.openapi = afterDoc?.openapi ?? '3.0.3';
    patch.info = {
      title: afterDoc?.info?.title ?? 'Service Bundle Patch',
      version: afterDoc?.info?.version ?? '1.0.0',
      'x-public-prefix': publicPrefix,
    };
  }
  if (Object.keys(changedPaths).length > 0) {
    patch.paths = changedPaths;
  }
  if (Object.keys(changedSchemas).length > 0) {
    patch.components = { schemas: changedSchemas };
  }
  if (Object.keys(changedCmds).length > 0) {
    patch['x-forge-commands'] = changedCmds;
  }
  if (Object.keys(replacePaths).length > 0) {
    patch['x-forge-replace-paths'] = replacePaths;
  }
  if (Object.keys(replaceSchemas).length > 0) {
    patch['x-forge-replace-schemas'] = replaceSchemas;
  }
  if (deletedPaths.length > 0) {
    patch['x-forge-delete-paths'] = deletedPaths;
  }
  if (deletedSchemas.length > 0) {
    patch['x-forge-delete-schemas'] = deletedSchemas;
  }
  return patch;
}

export function hasPatchDelta(patch) {
  return Boolean(
    patch &&
    typeof patch === 'object' &&
    ('paths' in patch ||
      'components' in patch ||
      'x-forge-commands' in patch ||
      'x-forge-replace-paths' in patch ||
      'x-forge-delete-paths' in patch ||
      'x-forge-replace-schemas' in patch ||
      'x-forge-delete-schemas' in patch),
  );
}
export function buildPlaygroundInitialState(
  patchObj,
  { pluginId, hint = '', view = 'unified', changedOnly = true, baselineMode } = {},
) {
  let effectiveHint = hint;
  if (!effectiveHint && patchObj && typeof patchObj === 'object') {
    const parts = [];
    const pfx = patchObj.info?.['x-public-prefix'];
    for (const [o, n] of Object.entries(patchObj['x-forge-replace-schemas'] ?? {})) {
      const oldKey = pfx && !o.startsWith(`${pfx}_`) ? `${pfx}_${o}` : o;
      const newKey = pfx && !String(n).startsWith(`${pfx}_`) ? `${pfx}_${n}` : String(n);
      parts.push(`${oldKey}->${newKey}`);
    }
    for (const [o, n] of Object.entries(patchObj['x-forge-replace-paths'] ?? {})) {
      parts.push(`${o}->${n}`);
    }
    effectiveHint = parts.join('|');
  }
  const resolvedPluginId =
    pluginId !== undefined
      ? pluginId
      : patchObj &&
          typeof patchObj === 'object' &&
          !('paths' in patchObj) &&
          !('x-forge-commands' in patchObj) &&
          !('x-forge-replace-paths' in patchObj) &&
          !('x-forge-delete-paths' in patchObj) &&
          ('components' in patchObj || 'x-forge-replace-schemas' in patchObj || 'x-forge-delete-schemas' in patchObj)
        ? 0
        : 4;
  const patchJson = typeof patchObj === 'string' ? patchObj : JSON.stringify(patchObj, null, 2);
  return {
    patchJson,
    hint: effectiveHint,
    p: resolvedPluginId,
    v: view,
    d: changedOnly,
    ...(baselineMode ? { b: baselineMode } : {}),
  };
}

export function encodePlaygroundUrl(
  patchObj,
  {
    baseUrl = process.env.FORGE_PLAYGROUND_URL || 'https://forge-playground.workers.dev/',
    pluginId,
    hint = '',
    changedOnly = true,
  } = {},
) {
  const fullState = buildPlaygroundInitialState(patchObj, { pluginId, hint, changedOnly });
  const state = {
    p: fullState.p,
    j: fullState.patchJson,
    ...(fullState.hint ? { h: fullState.hint } : {}),
    v: fullState.v,
    d: fullState.d,
  };
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(state), 'utf8'), { level: 9 });
  const b64url = compressed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const cleanBase = baseUrl.replace(/#.*$/, '');
  return `${cleanBase}#s=${b64url}`;
}

function escapeJsonForHtmlScript(json) {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function writeEmbeddedPreview(patchObj, embedOutDir, options = {}) {
  const webDir = resolve(scriptDir, '..');
  const distDir = options.distDir ? resolve(options.distDir) : join(webDir, 'dist');
  const outDir = resolve(embedOutDir);

  if (!existsSync(join(distDir, 'forge_web_wasm.wasm')) || !existsSync(join(distDir, 'app.js'))) {
    if (options.autoBuild !== false) {
      execFileSync('node', [join(scriptDir, 'build.mjs')], { stdio: 'inherit' });
    } else {
      throw new Error(`Built Playground assets not found in ${distDir}. Run 'node scripts/build.mjs' first.`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const isSameAsDist = existsSync(distDir) && realpathSync(outDir) === realpathSync(distDir);

  const staticAssets = [
    'index.html',
    'app.js',
    'ts-compiler.js',
    'style.css',
    'forge_web_wasm.wasm',
    'openapi.baseline.json.gz',
  ];
  if (!isSameAsDist) {
    for (const asset of staticAssets) {
      const src = join(distDir, asset);
      if (existsSync(src)) {
        copyFileSync(src, join(outDir, asset));
      }
    }
  }

  const embeddedState = buildPlaygroundInitialState(patchObj, options);
  const embeddedStatePath = join(outDir, 'embedded-state.json');
  writeFileSync(embeddedStatePath, `${JSON.stringify(embeddedState, null, 2)}\n`, 'utf8');
  const templateHtmlPath = existsSync(join(webDir, 'ui', 'index.html'))
    ? join(webDir, 'ui', 'index.html')
    : join(distDir, 'index.html');
  const rawHtml = readFileSync(templateHtmlPath, 'utf8')
    .replace(/<meta name="forge-embedded-state"[^>]*>\s*/g, '')
    .replace(/<script id="forge-initial-state">[\s\S]*?<\/script>\s*/g, '');
  const safeJson = escapeJsonForHtmlScript(JSON.stringify(embeddedState));
  const scriptBlock = `<meta name="forge-embedded-state" content="embedded-state.json">\n    <script id="forge-initial-state">window.__FORGE_INITIAL_STATE__ = ${safeJson};</script>`;
  const injectedHtml = rawHtml.includes('<script src="app.js"')
    ? rawHtml.replace('<script src="app.js"', () => `${scriptBlock}\n    <script src="app.js"`)
    : `${rawHtml}\n${scriptBlock}\n`;
  const indexHtmlPath = join(outDir, 'index.html');
  writeFileSync(indexHtmlPath, injectedHtml, 'utf8');

  const outWranglerPath = join(outDir, 'wrangler.jsonc');
  if (!isSameAsDist && !existsSync(outWranglerPath)) {
    writeFileSync(
      outWranglerPath,
      `${JSON.stringify(
        {
          name: 'forge-playground',
          compatibility_date: '2026-10-06',
          preview_urls: true,
          assets: {
            directory: '.',
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  if (isSameAsDist) {
    const cfOutputAssets = join(webDir, '.cloudflare', 'output', 'v0', 'workers', 'default', 'assets');
    if (existsSync(cfOutputAssets)) {
      copyFileSync(indexHtmlPath, join(cfOutputAssets, 'index.html'));
      copyFileSync(embeddedStatePath, join(cfOutputAssets, 'embedded-state.json'));
    }
  }

  return { outDir, embeddedStatePath, indexHtmlPath, state: embeddedState };
}

function isMainModule() {
  try {
    return Boolean(
      process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)),
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  let beforeFile = '';
  let afterFile = '';
  let patchFile = '';
  let specFile = '';
  let embedOutDir = '';
  let pluginId;
  let baseUrl = process.env.FORGE_PLAYGROUND_URL || 'http://127.0.0.1:8787/';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--before' && args[i + 1]) {
      beforeFile = args[++i];
    } else if (args[i] === '--after' && args[i + 1]) {
      afterFile = args[++i];
    } else if (args[i] === '--patch' && args[i + 1]) {
      patchFile = args[++i];
    } else if (args[i] === '--spec' && args[i + 1]) {
      specFile = args[++i];
    } else if (args[i] === '--embed-out' && args[i + 1]) {
      embedOutDir = args[++i];
    } else if (args[i] === '--plugin' && args[i + 1]) {
      pluginId = Number(args[++i]);
    } else if (args[i] === '--base-url' && args[i + 1]) {
      baseUrl = args[++i];
    }
  }

  const targetAfterFile = afterFile || (beforeFile && specFile ? specFile : '');
  const singleFile = patchFile || specFile || afterFile;

  let targetPatch = null;
  if (beforeFile && targetAfterFile) {
    const beforeDoc = parseSpecText(readFileSync(beforeFile, 'utf8'));
    const afterDoc = parseSpecText(readFileSync(targetAfterFile, 'utf8'));
    const delta = computeMinimalPatch(beforeDoc, afterDoc);
    targetPatch = hasPatchDelta(delta) ? delta : afterDoc;
  } else if (singleFile) {
    targetPatch = parseSpecText(readFileSync(singleFile, 'utf8'));
  } else {
    console.error(
      'Usage: node packages/forge-playground/scripts/encode-link.mjs (--before <before.yaml|json> --after <after.yaml|json> | --spec <spec.yaml|json> | --patch <patch.yaml|json>) [--embed-out <dir>] [--base-url <url>]',
    );
    process.exit(1);
  }

  if (embedOutDir) {
    const { outDir } = writeEmbeddedPreview(targetPatch, embedOutDir, { pluginId });
    console.log(outDir);
  } else {
    console.log(encodePlaygroundUrl(targetPatch, { baseUrl, pluginId }));
  }
}
