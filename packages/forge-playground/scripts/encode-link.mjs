#!/usr/bin/env node
// Generates a shareable `#s=<deflate-raw+base64url>` Forge Playground URL (with optional
// `?url=` / `?before=&after=` fallback for large specs) or a self-contained static preview
// directory (`--embed-out <dir>`) for any OpenAPI 3.x specification or diff:
//   node packages/forge-playground/scripts/encode-link.mjs --spec <openapi.yaml|json>
//   node packages/forge-playground/scripts/encode-link.mjs --before <v1.yaml|json> --after <v2.yaml|json>
//   node packages/forge-playground/scripts/encode-link.mjs --patch <patch.yaml|json> [--baseline <cloudflare|none|https://...>]
//   node packages/forge-playground/scripts/encode-link.mjs --spec <openapi.yaml|json> --embed-out ./preview-dist
//
// Can also be imported programmatically by CI pipelines (e.g. GitHub Actions or GitLab CI)
// to post 1-click "Open in Forge Playground" links on pull/merge requests.

// Default to the local dev server; override with --base-url or FORGE_PLAYGROUND_URL
// when targeting a deployed Playground instance.
export const DEFAULT_PLAYGROUND_URL = 'http://127.0.0.1:8787/';
export const DEFAULT_MAX_URL_LENGTH = 48_000;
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

function collectDiscriminatorTarget(target, outSet) {
  if (typeof target !== 'string' || !target) {
    return;
  }
  if (target.startsWith('#/components/schemas/')) {
    const rawName = target.slice('#/components/schemas/'.length);
    outSet.add(rawName.replace(/~1/g, '/').replace(/~0/g, '~'));
  } else if (!target.includes('#') && !target.includes('/')) {
    outSet.add(target);
  }
}

const OPENAPI_MAP_CONTAINER_KEYS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
  'schemas',
  'parameters',
  'responses',
  'requestBodies',
  'headers',
  'pathItems',
  'paths',
  'content',
  'encoding',
  'examples',
]);

function isLiteralOpenApiValueKey(key, parentKey) {
  if (parentKey !== undefined && OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) {
    return false;
  }
  if (parentKey === 'examples_item') {
    return key === 'value';
  }
  return key === 'const' || key === 'enum' || key === 'example' || key === 'default';
}

function nextParentKey(key, parentKey) {
  if (parentKey === 'examples') {
    return 'examples_item';
  }
  if ((parentKey !== undefined && OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) || parentKey === 'examples_item') {
    return undefined;
  }
  if (OPENAPI_MAP_CONTAINER_KEYS.has(key)) {
    return key;
  }
  return undefined;
}

function collectRefs(node, outSet = new Set(), parentKey = undefined) {
  if (!node || typeof node !== 'object') {
    return outSet;
  }
  if (Array.isArray(node)) {
    if (parentKey === 'examples') {
      return outSet;
    }
    for (const item of node) {
      collectRefs(item, outSet, undefined);
    }
    return outSet;
  }
  const ref = Object.hasOwn(node, '$ref') ? node.$ref : undefined;
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    const rawName = ref.slice('#/components/schemas/'.length);
    outSet.add(rawName.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  const disc =
    (parentKey === undefined || !OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) && Object.hasOwn(node, 'discriminator')
      ? node.discriminator
      : undefined;
  const isDiscriminatorObj =
    Boolean(disc) && typeof disc === 'object' && !Array.isArray(disc) && typeof disc.propertyName === 'string';
  if (isDiscriminatorObj) {
    if (disc.mapping && typeof disc.mapping === 'object' && !Array.isArray(disc.mapping)) {
      for (const target of Object.values(disc.mapping)) {
        collectDiscriminatorTarget(target, outSet);
      }
    }
    collectDiscriminatorTarget(disc.defaultMapping, outSet);
  }
  for (const [key, val] of Object.entries(node)) {
    if ((isDiscriminatorObj && key === 'discriminator') || isLiteralOpenApiValueKey(key, parentKey)) {
      continue;
    }
    collectRefs(val, outSet, nextParentKey(key, parentKey));
  }
  return outSet;
}

function flattenCommandTree(cmds) {
  const flat = new Map();
  if (!cmds || typeof cmds !== 'object' || Array.isArray(cmds)) {
    return flat;
  }
  const visit = (prefix, val) => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      flat.set(prefix, val);
      return;
    }
    const own = {};
    let hasOwn = false;
    for (const [k, v] of Object.entries(val)) {
      if (k === 'groups') {
        continue;
      }
      setOwnProp(own, k, v);
      hasOwn = true;
    }
    const groups = val.groups;
    const hasGroups = Boolean(
      groups && typeof groups === 'object' && !Array.isArray(groups) && Object.keys(groups).length > 0,
    );
    if (hasOwn || !hasGroups) {
      const prev = flat.get(prefix);
      if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
        flat.set(prefix, { ...prev, ...own });
      } else {
        flat.set(prefix, own);
      }
    }
    if (hasGroups) {
      for (const [gk, gv] of Object.entries(groups)) {
        const sub = gk
          .split('.')
          .map((s) => s.trim())
          .filter(Boolean)
          .join('.');
        if (!sub) {
          continue;
        }
        visit(prefix ? `${prefix}.${sub}` : sub, gv);
      }
    }
  };
  for (const [k, v] of Object.entries(cmds)) {
    const root = k
      .split('.')
      .map((s) => s.trim())
      .filter(Boolean)
      .join('.');
    if (!root) {
      continue;
    }
    visit(root, v);
  }
  return flat;
}

function diffCommandTrees(beforeCmds, afterCmds) {
  const beforeFlat = flattenCommandTree(beforeCmds);
  const afterFlat = flattenCommandTree(afterCmds);
  const changed = {};
  for (const [path, val] of afterFlat.entries()) {
    if (
      !beforeFlat.has(path) ||
      JSON.stringify(canonicalizeJson(beforeFlat.get(path))) !== JSON.stringify(canonicalizeJson(val))
    ) {
      setOwnProp(changed, path, val);
    }
  }
  const deleted = [];
  for (const path of beforeFlat.keys()) {
    if (!afterFlat.has(path)) {
      deleted.push(path);
    }
  }
  deleted.sort((a, b) => {
    const da = a.split('.').length;
    const db = b.split('.').length;
    return db !== da ? db - da : a.localeCompare(b);
  });
  return { changed, deleted };
}

const MAX_LCS_LINES = 256;
const MAX_RENAME_PAIR_COMPARISONS = 256;
const MAX_INLINE_EXPANSION_NODES = 50_000;

function supportsRefSiblingMetadata(openapiVer) {
  return typeof openapiVer === 'string' && /^3\.(?:[1-9]\d|[1-9])(?:\.|$)/.test(openapiVer.trim());
}

function setOwnProp(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function pathSignature(pathItem) {
  if (!pathItem || typeof pathItem !== 'object' || Array.isArray(pathItem)) {
    return '';
  }
  for (const m of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace', 'query', 'connect']) {
    const op = Object.hasOwn(pathItem, m) ? pathItem[m] : undefined;
    if (op && typeof op === 'object' && !Array.isArray(op)) {
      if (typeof op.operationId === 'string' && op.operationId) {
        return `id:${op.operationId}`;
      }
      const rawGroup = op['x-forge-group-name'] ?? op['x-fern-sdk-group-name'];
      const g = Array.isArray(rawGroup) ? rawGroup.join('.') : typeof rawGroup === 'string' ? rawGroup : '';
      const mn = op['x-forge-method-name'] ?? op['x-fern-sdk-method-name'];
      if (g && typeof mn === 'string' && mn) {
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
      setOwnProp(out, k, canonicalizeJson(val[k]));
    }
    return out;
  }
  return val;
}

/**
 * Counts changed lines (removed + added) between two pre-split canonical JSON arrays,
 * guarded by `MAX_LCS_LINES` so large schemas never stall URL encoding.
 */
function countReplacedLinesFromLines(a, b) {
  const n = a.length;
  const m = b.length;
  if (n > MAX_LCS_LINES || m > MAX_LCS_LINES) {
    return { replaceDiff: n + m, separateDiff: n + m };
  }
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
 * Pairs deleted keys and added keys by exact signature match in O(D + A), followed by
 * bounded fuzzy line-LCS pairing (`replaceDiff * 2 <= separateDiff`).
 */
function pairByMinimumDiff(deletedKeys, addedKeys, beforeMap, afterMap, signatureFn = null) {
  const replaceMap = {};
  if (deletedKeys.length === 0 || addedKeys.length === 0) {
    return { replaceMap, remainingDeleted: deletedKeys };
  }
  const usedOld = new Set();
  const usedNew = new Set();
  if (signatureFn) {
    const addedBySig = new Map();
    for (const newK of addedKeys) {
      const sig = signatureFn(Object.hasOwn(afterMap, newK) ? afterMap[newK] : undefined);
      if (!sig) {
        continue;
      }
      const bucket = addedBySig.get(sig);
      if (bucket) {
        bucket.push(newK);
      } else {
        addedBySig.set(sig, [newK]);
      }
    }
    for (const oldK of deletedKeys) {
      const sig = signatureFn(Object.hasOwn(beforeMap, oldK) ? beforeMap[oldK] : undefined);
      if (!sig) {
        continue;
      }
      const newK = addedBySig.get(sig)?.shift();
      if (newK !== undefined) {
        setOwnProp(replaceMap, oldK, newK);
        usedOld.add(oldK);
        usedNew.add(newK);
      }
    }
  }
  const remDeleted = deletedKeys.filter((k) => !usedOld.has(k));
  const remAdded = addedKeys.filter((k) => !usedNew.has(k));
  if (
    remDeleted.length > 0 &&
    remAdded.length > 0 &&
    remDeleted.length * remAdded.length <= MAX_RENAME_PAIR_COMPARISONS
  ) {
    const beforeLines = new Map();
    for (const oldK of remDeleted) {
      const lines = JSON.stringify(canonicalizeJson(beforeMap[oldK]), null, 2).split('\n');
      if (lines.length <= MAX_LCS_LINES) {
        beforeLines.set(oldK, lines);
      }
    }
    const afterLines = new Map();
    for (const newK of remAdded) {
      const lines = JSON.stringify(canonicalizeJson(afterMap[newK]), null, 2).split('\n');
      if (lines.length <= MAX_LCS_LINES) {
        afterLines.set(newK, lines);
      }
    }
    const candidates = [];
    for (const [oldK, aLines] of beforeLines) {
      for (const [newK, bLines] of afterLines) {
        const separateDiff = aLines.length + bLines.length;
        if (4 * Math.min(aLines.length, bLines.length) < separateDiff) {
          continue;
        }
        const { replaceDiff } = countReplacedLinesFromLines(aLines, bLines);
        if (replaceDiff * 2 <= separateDiff) {
          candidates.push({
            oldK,
            newK,
            score: replaceDiff / Math.max(1, separateDiff),
            replaceDiff,
          });
        }
      }
    }
    candidates.sort((x, y) => x.score - y.score || x.replaceDiff - y.replaceDiff);
    for (const c of candidates) {
      if (!usedOld.has(c.oldK) && !usedNew.has(c.newK)) {
        usedOld.add(c.oldK);
        usedNew.add(c.newK);
        setOwnProp(replaceMap, c.oldK, c.newK);
      }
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
      setOwnProp(changed, k, v);
      addedKeys.push(k);
    } else if (JSON.stringify(canonicalizeJson(beforeMap[k])) !== JSON.stringify(canonicalizeJson(v))) {
      setOwnProp(changed, k, v);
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

function extractTwinSubpath(pathKey) {
  if (typeof pathKey !== 'string') {
    return null;
  }
  const m = /^\/(?:accounts|zones)\/\{[^/{}]+\}\/(.+)$/.exec(pathKey);
  return m ? m[1] : null;
}

function attachServiceBundleDeleteDirectives(beforeDoc, afterDoc) {
  const aInfo = afterDoc?.info && typeof afterDoc.info === 'object' ? afterDoc.info : {};
  const bInfo = beforeDoc?.info && typeof beforeDoc.info === 'object' ? beforeDoc.info : {};
  const hasPrefix =
    (typeof aInfo['x-public-prefix'] === 'string' && aInfo['x-public-prefix'].length > 0) ||
    (typeof bInfo['x-public-prefix'] === 'string' && bInfo['x-public-prefix'].length > 0) ||
    (typeof afterDoc?.['x-public-prefix'] === 'string' && afterDoc['x-public-prefix'].length > 0) ||
    (typeof beforeDoc?.['x-public-prefix'] === 'string' && beforeDoc['x-public-prefix'].length > 0);
  if (!hasPrefix) {
    return afterDoc;
  }
  const bPaths = beforeDoc?.paths && typeof beforeDoc.paths === 'object' ? beforeDoc.paths : {};
  const aPaths = afterDoc?.paths && typeof afterDoc.paths === 'object' ? afterDoc.paths : {};
  const bSchemas =
    beforeDoc?.components?.schemas && typeof beforeDoc.components.schemas === 'object'
      ? beforeDoc.components.schemas
      : {};
  const aSchemas =
    afterDoc?.components?.schemas && typeof afterDoc.components.schemas === 'object' ? afterDoc.components.schemas : {};
  const bCmds =
    beforeDoc?.['x-forge-commands'] && typeof beforeDoc['x-forge-commands'] === 'object'
      ? beforeDoc['x-forge-commands']
      : {};
  const aCmds =
    afterDoc?.['x-forge-commands'] && typeof afterDoc['x-forge-commands'] === 'object'
      ? afterDoc['x-forge-commands']
      : {};
  const delPaths = Object.keys(bPaths).filter((k) => !Object.hasOwn(aPaths, k));
  const delSchemas = Object.keys(bSchemas).filter((k) => !Object.hasOwn(aSchemas, k));
  const { deleted: delCmds } = diffCommandTrees(bCmds, aCmds);
  if (delPaths.length === 0 && delSchemas.length === 0 && delCmds.length === 0) {
    return afterDoc;
  }
  const merged = { ...afterDoc };
  if (delPaths.length > 0) {
    merged['x-forge-delete-paths'] = delPaths;
  }
  if (delSchemas.length > 0) {
    merged['x-forge-delete-schemas'] = delSchemas;
  }
  if (delCmds.length > 0) {
    merged['x-forge-delete-commands'] = delCmds;
  }
  return merged;
}

function hasUnsupportedPatchSections(beforeDoc, afterDoc, hasExtractedDelta = true) {
  const supportedTop = new Set(['openapi', 'info', 'paths', 'components', 'x-public-prefix', 'x-forge-commands']);
  const ignoredTop = new Set(['security', 'tags', 'externalDocs', 'webhooks']);
  for (const k of new Set([...Object.keys(beforeDoc ?? {}), ...Object.keys(afterDoc ?? {})])) {
    if (supportedTop.has(k) || ignoredTop.has(k)) {
      continue;
    }
    if (JSON.stringify(canonicalizeJson(beforeDoc?.[k])) !== JSON.stringify(canonicalizeJson(afterDoc?.[k]))) {
      return true;
    }
  }
  const bInfo =
    beforeDoc?.info && typeof beforeDoc.info === 'object' && !Array.isArray(beforeDoc.info) ? beforeDoc.info : {};
  const aInfo =
    afterDoc?.info && typeof afterDoc.info === 'object' && !Array.isArray(afterDoc.info) ? afterDoc.info : {};
  const bRawPrefix = bInfo['x-public-prefix'] ?? beforeDoc?.['x-public-prefix'];
  const aRawPrefix = aInfo['x-public-prefix'] ?? afterDoc?.['x-public-prefix'];
  const bPrefix = typeof bRawPrefix === 'string' ? bRawPrefix.trim() : bRawPrefix;
  const aPrefix = typeof aRawPrefix === 'string' ? aRawPrefix.trim() : aRawPrefix;
  if (JSON.stringify(canonicalizeJson(bPrefix)) !== JSON.stringify(canonicalizeJson(aPrefix))) {
    return true;
  }
  const copiedInfo = new Set(['title', 'version', 'summary', 'description']);
  const ignoredInfo = new Set([
    'contact',
    'license',
    'termsOfService',
    'x-buildDate',
    'x-ciJobUrl',
    'x-gitUrl',
    'x-revision',
  ]);
  for (const k of new Set([...Object.keys(bInfo), ...Object.keys(aInfo)])) {
    if (ignoredInfo.has(k) || k === 'x-public-prefix') {
      continue;
    }
    if (copiedInfo.has(k) && hasExtractedDelta) {
      if (bInfo[k] !== undefined && typeof aInfo[k] !== 'string') {
        return true;
      }
      if (typeof aInfo[k] === 'string') {
        continue;
      }
    }
    if (JSON.stringify(canonicalizeJson(bInfo[k])) !== JSON.stringify(canonicalizeJson(aInfo[k]))) {
      return true;
    }
  }
  const bComp =
    beforeDoc?.components && typeof beforeDoc.components === 'object' && !Array.isArray(beforeDoc.components)
      ? beforeDoc.components
      : {};
  const aComp =
    afterDoc?.components && typeof afterDoc.components === 'object' && !Array.isArray(afterDoc.components)
      ? afterDoc.components
      : {};
  const supportedComp = new Set(['schemas', 'parameters', 'responses', 'requestBodies', 'headers', 'pathItems']);
  const ignoredComp = new Set(['securitySchemes', 'examples', 'links', 'callbacks']);
  for (const k of new Set([...Object.keys(bComp), ...Object.keys(aComp)])) {
    if (supportedComp.has(k) || ignoredComp.has(k)) {
      continue;
    }
    if (JSON.stringify(canonicalizeJson(bComp[k])) !== JSON.stringify(canonicalizeJson(aComp[k]))) {
      return true;
    }
  }
  if (!hasExtractedDelta) {
    for (const k of ['parameters', 'responses', 'requestBodies', 'headers', 'pathItems']) {
      if (JSON.stringify(canonicalizeJson(bComp[k])) !== JSON.stringify(canonicalizeJson(aComp[k]))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Computes the minimal OpenAPI delta patch between `beforeDoc` and `afterDoc`
 * (including `x-forge-replace-paths`, `x-forge-replace-schemas`, `x-forge-delete-paths`,
 * and `x-forge-delete-schemas`) so even multi-megabyte service bundles produce a compact `#s=...` link.
 */
function inlineNonSchemaComponentRefs(val, components, budget, seen = new Set(), parentKey = undefined) {
  if (!val || typeof val !== 'object') {
    return val;
  }
  if (budget.exceeded) {
    return val;
  }
  if (seen.size > 0) {
    budget.nodes += 1;
    if (budget.nodes > budget.maxNodes) {
      budget.exceeded = true;
      return val;
    }
  }
  if (Array.isArray(val)) {
    if (parentKey === 'examples') {
      return val;
    }
    const out = [];
    for (const item of val) {
      if (budget.exceeded) {
        return val;
      }
      out.push(inlineNonSchemaComponentRefs(item, components, budget, seen, undefined));
    }
    return out;
  }
  const ref = Object.hasOwn(val, '$ref') ? val.$ref : undefined;
  if (typeof ref === 'string') {
    const m = /^#\/components\/(parameters|responses|requestBodies|headers|pathItems)\/(.+)$/.exec(ref);
    if (m) {
      const [, section, rawName] = m;
      const name = rawName.replace(/~1/g, '/').replace(/~0/g, '~');
      const secObj = components && Object.hasOwn(components, section) ? components[section] : undefined;
      const target = secObj && Object.hasOwn(secObj, name) ? secObj[name] : undefined;
      if (target !== undefined && !seen.has(ref)) {
        const nextSeen = new Set(seen);
        nextSeen.add(ref);
        const expanded = inlineNonSchemaComponentRefs(target, components, budget, nextSeen, undefined);
        if (budget.exceeded) {
          return val;
        }
        if (expanded && typeof expanded === 'object' && !Array.isArray(expanded)) {
          const merged = {};
          for (const [k, v] of Object.entries(expanded)) {
            setOwnProp(merged, k, v);
          }
          if (budget.allowRefSiblingMeta) {
            for (const k of ['summary', 'description']) {
              const siblingVal = Object.hasOwn(val, k) ? val[k] : undefined;
              if (typeof siblingVal === 'string') {
                setOwnProp(merged, k, siblingVal);
              }
            }
          }
          return merged;
        }
        return expanded;
      }
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (budget.exceeded) {
      return val;
    }
    if (isLiteralOpenApiValueKey(k, parentKey)) {
      setOwnProp(out, k, v);
      continue;
    }
    setOwnProp(out, k, inlineNonSchemaComponentRefs(v, components, budget, seen, nextParentKey(k, parentKey)));
  }
  return out;
}

export function computeMinimalPatchWithBudget(beforeDoc, afterDoc, maxInlineNodes = MAX_INLINE_EXPANSION_NODES) {
  const budget = {
    nodes: 0,
    maxNodes: maxInlineNodes,
    exceeded: false,
    allowRefSiblingMeta: supportsRefSiblingMetadata(beforeDoc?.openapi),
  };
  const beforePaths = inlineNonSchemaComponentRefs(
    beforeDoc?.paths ?? {},
    beforeDoc?.components,
    budget,
    new Set(),
    'paths',
  );
  budget.allowRefSiblingMeta = supportsRefSiblingMetadata(afterDoc?.openapi);
  const afterPaths = inlineNonSchemaComponentRefs(
    afterDoc?.paths ?? {},
    afterDoc?.components,
    budget,
    new Set(),
    'paths',
  );
  budget.allowRefSiblingMeta = supportsRefSiblingMetadata(beforeDoc?.openapi);
  const beforeSchemas = inlineNonSchemaComponentRefs(
    beforeDoc?.components?.schemas ?? {},
    beforeDoc?.components,
    budget,
    new Set(),
    'schemas',
  );
  budget.allowRefSiblingMeta = supportsRefSiblingMetadata(afterDoc?.openapi);
  const afterSchemas = inlineNonSchemaComponentRefs(
    afterDoc?.components?.schemas ?? {},
    afterDoc?.components,
    budget,
    new Set(),
    'schemas',
  );
  if (budget.exceeded) {
    return { patch: {}, budgetExceeded: true, infoFieldRemoved: false, unsupportedSectionChanged: false };
  }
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
  const { changed: changedCmds, deleted: deletedCmds } = diffCommandTrees(beforeCmds, afterCmds);

  const touchedTwinSubpaths = new Set();
  for (const p of [
    ...Object.keys(changedPaths),
    ...deletedPaths,
    ...Object.keys(replacePaths),
    ...Object.values(replacePaths),
  ]) {
    const sub = extractTwinSubpath(p);
    if (sub) {
      touchedTwinSubpaths.add(sub);
    }
  }
  if (touchedTwinSubpaths.size > 0) {
    for (const [p, pv] of Object.entries(afterPaths)) {
      const sub = extractTwinSubpath(p);
      if (
        sub &&
        touchedTwinSubpaths.has(sub) &&
        !Object.hasOwn(afterPaths, `/{account_or_zone}/{account_or_zone_id}/${sub}`) &&
        !Object.hasOwn(changedPaths, p)
      ) {
        setOwnProp(changedPaths, p, pv);
      }
    }
  }

  // Also include any unprefixed schemas in `afterSchemas` transitively referenced by `changedPaths` or `changedSchemas`
  const queue = [
    ...collectRefs(changedPaths, new Set(), 'paths'),
    ...collectRefs(changedSchemas, new Set(), 'schemas'),
  ];
  const seen = new Set(Object.keys(changedSchemas));
  while (queue.length > 0) {
    const sName = queue.pop();
    if (!sName || seen.has(sName)) {
      continue;
    }
    seen.add(sName);
    if (Object.hasOwn(afterSchemas, sName)) {
      setOwnProp(changedSchemas, sName, afterSchemas[sName]);
      for (const nested of collectRefs(afterSchemas[sName])) {
        if (!seen.has(nested)) {
          queue.push(nested);
        }
      }
    }
  }
  const patch = {};
  const afterInfo = afterDoc?.info ?? {};
  const beforeInfo = beforeDoc?.info ?? {};
  const rawPublicPrefix =
    afterInfo?.['x-public-prefix'] ??
    afterDoc?.['x-public-prefix'] ??
    beforeInfo?.['x-public-prefix'] ??
    beforeDoc?.['x-public-prefix'];
  const publicPrefix = typeof rawPublicPrefix === 'string' ? rawPublicPrefix.trim() : undefined;
  const hasBodyChanges =
    Object.keys(changedPaths).length > 0 ||
    Object.keys(changedSchemas).length > 0 ||
    Object.keys(changedCmds).length > 0 ||
    Object.keys(replacePaths).length > 0 ||
    Object.keys(replaceSchemas).length > 0 ||
    deletedPaths.length > 0 ||
    deletedSchemas.length > 0 ||
    deletedCmds.length > 0;
  const infoChanged = ['title', 'version', 'summary', 'description'].some(
    (k) => JSON.stringify(canonicalizeJson(beforeInfo?.[k])) !== JSON.stringify(canonicalizeJson(afterInfo?.[k])),
  );
  const infoFieldRemoved = ['title', 'version', 'summary', 'description'].some(
    (k) => beforeInfo?.[k] !== undefined && typeof afterInfo?.[k] !== 'string',
  );
  const unsupportedSectionChanged = hasUnsupportedPatchSections(beforeDoc, afterDoc, hasBodyChanges || infoChanged);
  if (typeof publicPrefix === 'string' && publicPrefix !== '') {
    if (hasBodyChanges || infoChanged) {
      patch.openapi = typeof afterDoc?.openapi === 'string' ? afterDoc.openapi : '3.0.3';
      const patchInfo = {
        title: typeof afterInfo?.title === 'string' ? afterInfo.title : 'Service Bundle Patch',
        version: typeof afterInfo?.version === 'string' ? afterInfo.version : '1.0.0',
        'x-public-prefix': publicPrefix,
      };
      if (typeof afterInfo?.summary === 'string') {
        patchInfo.summary = afterInfo.summary;
      }
      if (typeof afterInfo?.description === 'string') {
        patchInfo.description = afterInfo.description;
      }
      patch.info = patchInfo;
    }
  } else if (infoChanged) {
    const patchInfo = {};
    for (const k of ['title', 'version', 'summary', 'description']) {
      if (typeof afterInfo?.[k] === 'string') {
        patchInfo[k] = afterInfo[k];
      }
    }
    if (Object.keys(patchInfo).length > 0) {
      patch.info = patchInfo;
    }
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
  if (deletedCmds.length > 0) {
    patch['x-forge-delete-commands'] = deletedCmds;
  }
  return { patch, budgetExceeded: false, infoFieldRemoved, unsupportedSectionChanged };
}

export function computeMinimalPatch(beforeDoc, afterDoc) {
  return computeMinimalPatchWithBudget(beforeDoc, afterDoc).patch;
}

export function hasPatchDelta(patch) {
  if (!patch || typeof patch !== 'object') {
    return false;
  }
  const infoObj = patch.info && typeof patch.info === 'object' && !Array.isArray(patch.info) ? patch.info : undefined;
  return Boolean(
    Object.hasOwn(patch, 'paths') ||
    Object.hasOwn(patch, 'components') ||
    Object.hasOwn(patch, 'x-forge-commands') ||
    Object.hasOwn(patch, 'x-forge-delete-commands') ||
    Object.hasOwn(patch, 'x-forge-replace-paths') ||
    Object.hasOwn(patch, 'x-forge-delete-paths') ||
    Object.hasOwn(patch, 'x-forge-replace-schemas') ||
    Object.hasOwn(patch, 'x-forge-delete-schemas') ||
    (infoObj !== undefined && Object.keys(infoObj).some((k) => k !== 'x-public-prefix')),
  );
}

export function isStandaloneOpenApiSpec(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return false;
  }
  const hasOpenApi = typeof doc.openapi === 'string' && doc.openapi.length > 0;
  const hasPaths = Boolean(doc.paths && typeof doc.paths === 'object' && !Array.isArray(doc.paths));
  const hasPublicPrefix =
    typeof doc.info?.['x-public-prefix'] === 'string' || typeof doc['x-public-prefix'] === 'string';
  return hasOpenApi && hasPaths && !hasPublicPrefix;
}

export function buildPlaygroundInitialState(
  patchObj,
  { pluginId, hint = '', view, changedOnly, baselineMode, customBaselineJson, selectedFile, cmd } = {},
) {
  const resolvedBaselineMode =
    baselineMode !== undefined ? baselineMode : isStandaloneOpenApiSpec(patchObj) ? 'none' : undefined;
  const isStandaloneNoDiff = resolvedBaselineMode === 'none';
  const resolvedView = view !== undefined ? view : isStandaloneNoDiff ? 'after' : 'unified';
  const resolvedChangedOnly = changedOnly !== undefined ? changedOnly : !isStandaloneNoDiff;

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
  const hasCmds =
    patchObj &&
    typeof patchObj === 'object' &&
    (Object.hasOwn(patchObj, 'x-forge-commands') || Object.hasOwn(patchObj, 'x-forge-delete-commands'));
  const hasPaths =
    patchObj &&
    typeof patchObj === 'object' &&
    (Object.hasOwn(patchObj, 'paths') ||
      Object.hasOwn(patchObj, 'x-forge-replace-paths') ||
      Object.hasOwn(patchObj, 'x-forge-delete-paths'));
  const hasSchemas =
    patchObj &&
    typeof patchObj === 'object' &&
    (Object.hasOwn(patchObj, 'components') ||
      Object.hasOwn(patchObj, 'x-forge-replace-schemas') ||
      Object.hasOwn(patchObj, 'x-forge-delete-schemas'));
  const resolvedPluginId =
    pluginId !== undefined
      ? pluginId
      : view === 'try-ts'
        ? 0
        : view === 'try-cli'
          ? 4
          : hasCmds && !hasPaths && !hasSchemas
            ? 4
            : !hasPaths && !hasCmds && hasSchemas
              ? 2
              : 0;
  const patchJson = typeof patchObj === 'string' ? patchObj : JSON.stringify(patchObj, null, 2);
  return {
    patchJson,
    hint: effectiveHint,
    p: resolvedPluginId,
    v: resolvedView,
    d: resolvedChangedOnly,
    ...(resolvedBaselineMode && resolvedBaselineMode !== 'cloudflare' ? { b: resolvedBaselineMode } : {}),
    ...(customBaselineJson ? { bj: customBaselineJson } : {}),
    ...(selectedFile ? { f: selectedFile } : {}),
    ...(cmd ? { cmd } : {}),
  };
}

export function encodePlaygroundUrl(
  patchObj,
  {
    baseUrl = process.env.FORGE_PLAYGROUND_URL || DEFAULT_PLAYGROUND_URL,
    pluginId,
    hint = '',
    view,
    changedOnly,
    baselineMode,
    customBaselineJson,
    selectedFile,
    cmd,
    beforeUrl,
    afterUrl,
    specUrl,
    maxUrlLength = DEFAULT_MAX_URL_LENGTH,
    forceUrlFallback = false,
  } = {},
) {
  const fullState = buildPlaygroundInitialState(patchObj, {
    pluginId,
    hint,
    view,
    changedOnly,
    baselineMode,
    customBaselineJson,
    selectedFile,
    cmd,
  });
  const state = {
    p: fullState.p,
    ...(fullState.b ? { b: fullState.b } : {}),
    ...(fullState.bj ? { bj: fullState.bj } : {}),
    ...(fullState.patchJson ? { j: fullState.patchJson } : {}),
    ...(fullState.hint ? { h: fullState.hint } : {}),
    ...(fullState.f ? { f: fullState.f } : {}),
    v: fullState.v,
    d: fullState.d,
    ...(fullState.cmd ? { cmd: fullState.cmd } : {}),
  };
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(state), 'utf8'), { level: 9 });
  const b64url = compressed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const cleanBase = baseUrl.replace(/[?#].*$/, '');
  const hashUrl = `${cleanBase}#s=${b64url}`;
  if (forceUrlFallback || (maxUrlLength > 0 && hashUrl.length > maxUrlLength)) {
    const uiOnlyState = {
      ...(pluginId !== undefined ? { p: fullState.p } : {}),
      ...(fullState.f ? { f: fullState.f } : {}),
      ...(view !== undefined ? { v: fullState.v } : {}),
      ...(changedOnly !== undefined ? { d: fullState.d } : {}),
      ...(fullState.cmd ? { cmd: fullState.cmd } : {}),
    };
    let uiSuffix = '';
    if (Object.keys(uiOnlyState).length > 0) {
      const uiCompressed = deflateRawSync(Buffer.from(JSON.stringify(uiOnlyState), 'utf8'), { level: 9 });
      const uiB64 = uiCompressed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      uiSuffix = `#s=${uiB64}`;
    }
    if (beforeUrl && afterUrl) {
      const params = new URLSearchParams({ before: beforeUrl, after: afterUrl });
      if (baselineMode && baselineMode !== 'inline' && baselineMode !== 'cloudflare') {
        params.set('baseline', baselineMode);
      }
      return `${cleanBase}?${params.toString()}${uiSuffix}`;
    }
    if (specUrl) {
      const params = new URLSearchParams({ url: specUrl });
      if (baselineMode && baselineMode !== 'none' && baselineMode !== 'cloudflare') {
        params.set('baseline', baselineMode);
      }
      return `${cleanBase}?${params.toString()}${uiSuffix}`;
    }
  }
  return hashUrl;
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

  if (
    !existsSync(join(distDir, 'forge_web_wasm.wasm')) ||
    !existsSync(join(distDir, 'app.js')) ||
    !existsSync(join(distDir, 'wasm-worker.js'))
  ) {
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
    'wasm-worker.js',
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

const PLUGIN_ALIASES = Object.freeze({
  0: 0,
  ts: 0,
  typescript: 0,
  1: 1,
  capnweb: 1,
  'capn-web': 1,
  capn_web: 1,
  2: 2,
  ir: 2,
  inspector: 2,
  3: 3,
  custom: 3,
  'custom-ts': 3,
  js: 3,
  4: 4,
  cli: 4,
  cf: 4,
  'cf-cli': 4,
});

export function parsePluginArg(raw) {
  const key = String(raw).trim().toLowerCase();
  if (Object.hasOwn(PLUGIN_ALIASES, key)) {
    return PLUGIN_ALIASES[key];
  }
  throw new Error(`Invalid --plugin value "${raw}". Expected 0|ts, 1|capnweb, 2|ir, 3|custom, or 4|cli.`);
}

export function parseViewArg(raw) {
  const key = String(raw).trim().toLowerCase();
  const allowed = new Set(['unified', 'split', 'after', 'before', 'try-cli', 'try-ts']);
  if (allowed.has(key)) {
    return key;
  }
  throw new Error(`Invalid --view value "${raw}". Expected unified, split, after, before, try-cli, or try-ts.`);
}

function printCliUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage:',
      '  node packages/forge-playground/scripts/encode-link.mjs --spec <openapi.yaml|json> [options]',
      '  node packages/forge-playground/scripts/encode-link.mjs --before <v1.yaml|json> --after <v2.yaml|json> [options]',
      '  node packages/forge-playground/scripts/encode-link.mjs --patch <patch.yaml|json> [options]',
      '',
      'Options:',
      `  --base-url <url>        Playground base URL (default: $FORGE_PLAYGROUND_URL or ${DEFAULT_PLAYGROUND_URL})`,
      '  --baseline <mode|url>   Baseline mode: none, cloudflare, inline, or custom spec URL (auto-detected by default)',
      '  --plugin <id|name>      Target tab: 4|cli (cf CLI), 0|ts (TS SDK), 1|capnweb, 2|ir, 3|custom',
      '  --view <mode>           Initial view: unified, split, after, before, try-cli, try-ts',
      '  --file <path>           Initial generated file path to select',
      '  --cmd <command>         Initial cf command when --view try-cli is used',
      '  --spec-url <url>        Public raw URL fallback (?url=...) when #s= exceeds --max-url-length',
      '  --before-url <url>      Public raw before URL fallback (?before=...&after=...) when #s= exceeds --max-url-length',
      '  --after-url <url>       Public raw after URL fallback (?before=...&after=...) when #s= exceeds --max-url-length',
      `  --max-url-length <n>    Max #s= URL length before falling back to query URLs (default: ${DEFAULT_MAX_URL_LENGTH})`,
      '  --embed-out <dir>       Write a self-contained static preview directory (no URL length limit)',
      '  -h, --help              Show this help message',
      '',
    ].join('\n'),
  );
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printCliUsage(process.stdout);
    process.exit(0);
  }

  let beforeFile = '';
  let afterFile = '';
  let patchFile = '';
  let specFile = '';
  let embedOutDir = '';
  let baselineMode;
  let view;
  let selectedFile = '';
  let cmd = '';
  let specUrl = '';
  let beforeUrl = '';
  let afterUrl = '';
  let maxUrlLength = DEFAULT_MAX_URL_LENGTH;
  let pluginId;
  let baseUrl = process.env.FORGE_PLAYGROUND_URL || DEFAULT_PLAYGROUND_URL;

  const requireArgValue = (flag, idx) => {
    const val = args[idx + 1];
    if (val === undefined || val === '') {
      process.stderr.write(`Missing value for ${flag}.\n`);
      printCliUsage(process.stderr);
      process.exit(2);
    }
    return val;
  };

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--before') {
      beforeFile = requireArgValue(flag, i++);
    } else if (flag === '--after') {
      afterFile = requireArgValue(flag, i++);
    } else if (flag === '--patch') {
      patchFile = requireArgValue(flag, i++);
    } else if (flag === '--spec') {
      specFile = requireArgValue(flag, i++);
    } else if (flag === '--embed-out') {
      embedOutDir = requireArgValue(flag, i++);
    } else if (flag === '--baseline') {
      baselineMode = requireArgValue(flag, i++);
    } else if (flag === '--view') {
      const rawView = requireArgValue(flag, i++);
      try {
        view = parseViewArg(rawView);
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(2);
      }
    } else if (flag === '--file') {
      selectedFile = requireArgValue(flag, i++);
    } else if (flag === '--cmd') {
      cmd = requireArgValue(flag, i++);
    } else if (flag === '--spec-url') {
      specUrl = requireArgValue(flag, i++);
    } else if (flag === '--before-url') {
      beforeUrl = requireArgValue(flag, i++);
    } else if (flag === '--after-url') {
      afterUrl = requireArgValue(flag, i++);
    } else if (flag === '--max-url-length') {
      const rawLen = requireArgValue(flag, i++);
      const parsedLen = Number(rawLen);
      if (!Number.isFinite(parsedLen) || parsedLen < 0) {
        process.stderr.write(`Invalid --max-url-length value "${rawLen}". Expected a non-negative integer.\n`);
        process.exit(2);
      }
      maxUrlLength = parsedLen;
    } else if (flag === '--plugin') {
      const rawPlugin = requireArgValue(flag, i++);
      try {
        pluginId = parsePluginArg(rawPlugin);
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(2);
      }
    } else if (flag === '--base-url') {
      baseUrl = requireArgValue(flag, i++);
    } else {
      process.stderr.write(`Unknown argument "${flag}".\n`);
      printCliUsage(process.stderr);
      process.exit(2);
    }
  }
  const targetAfterFile = afterFile || (beforeFile && specFile ? specFile : '');
  const singleFile = patchFile || specFile || afterFile;

  let targetPatch = null;
  let customBaselineJson;
  let resolvedBaselineMode = baselineMode;
  let forceUrlFallback = false;

  if (beforeFile && targetAfterFile) {
    const beforeDoc = parseSpecText(readFileSync(beforeFile, 'utf8'));
    const afterDoc = parseSpecText(readFileSync(targetAfterFile, 'utf8'));
    const {
      patch: delta,
      budgetExceeded,
      infoFieldRemoved,
      unsupportedSectionChanged,
    } = computeMinimalPatchWithBudget(beforeDoc, afterDoc);
    const needsFullBaseline = budgetExceeded || infoFieldRemoved || unsupportedSectionChanged;
    if (needsFullBaseline && !embedOutDir && beforeUrl && (afterUrl || specUrl)) {
      forceUrlFallback = true;
      targetPatch = attachServiceBundleDeleteDirectives(beforeDoc, afterDoc);
    } else {
      if (
        resolvedBaselineMode === undefined &&
        ((isStandaloneOpenApiSpec(beforeDoc) && isStandaloneOpenApiSpec(afterDoc)) || needsFullBaseline)
      ) {
        resolvedBaselineMode = 'inline';
        customBaselineJson = JSON.stringify(beforeDoc);
      }
      const fullFallback = attachServiceBundleDeleteDirectives(beforeDoc, afterDoc);
      targetPatch = needsFullBaseline ? fullFallback : hasPatchDelta(delta) ? delta : {};
    }
  } else if (singleFile) {
    const doc = parseSpecText(readFileSync(singleFile, 'utf8'));
    targetPatch = doc;
    if (resolvedBaselineMode === undefined && !patchFile && isStandaloneOpenApiSpec(doc)) {
      resolvedBaselineMode = 'none';
    }
  } else {
    printCliUsage(process.stderr);
    process.exit(1);
  }

  const sharedOpts = {
    pluginId,
    view,
    baselineMode: resolvedBaselineMode,
    customBaselineJson,
    selectedFile: selectedFile || undefined,
    cmd: cmd || undefined,
  };

  if (embedOutDir) {
    const { outDir } = writeEmbeddedPreview(targetPatch, embedOutDir, sharedOpts);
    console.log(outDir);
  } else {
    const url = encodePlaygroundUrl(targetPatch, {
      ...sharedOpts,
      baseUrl,
      beforeUrl: beforeUrl || undefined,
      afterUrl: afterUrl || specUrl || undefined,
      specUrl: specUrl || undefined,
      maxUrlLength,
      forceUrlFallback,
    });
    if (maxUrlLength > 0 && url.includes('#s=') && !url.includes('?') && url.length > maxUrlLength) {
      console.warn(
        `[forge-playground] Warning: generated #s= URL is ${url.length.toLocaleString()} chars (> ${maxUrlLength.toLocaleString()}). Pass --spec-url / --before-url + --after-url for a short query link, or --embed-out <dir> for a static bundle.`,
      );
    }
    console.log(url);
  }
}
