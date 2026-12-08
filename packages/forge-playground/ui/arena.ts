// High-level readers for `NODES_ARENA` and `RESULT_ARENA` in `wasm.memory`,
// plus in-browser execution of custom TypeScript/JavaScript plugins (`@cloudflare/forge/plugin`,
// `@cloudflare/forge/ts`) backed directly by the flat binary arena (`forge:plugin/forge@0.6.0`).

import * as forgePlugin from '../../forge/src/plugin.ts';
import * as forgeTs from '../../forge/src/ts.ts';
import {
  createArenaView,
  DIAGNOSTIC_STRIDE,
  FILE_STRIDE,
  FLAG_BASELINE_LOADED,
  FLAG_OK_FORGE,
  FLAG_PATCHED_INTO_BASELINE,
  FLAG_PLUGIN_OK,
  NODE_KIND_LABELS,
  NODES_MAGIC,
  ZeroCopyArenaView,
} from './arena_host.ts';
import { type PlaygroundSandboxConfig, parseSandboxConfig } from './sandbox.ts';
export type { ZeroCopyArenaView };
const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

export type DiffStatus = 'unchanged' | 'modified' | 'added' | 'deleted';

export interface PlaygroundFileEntry {
  readonly path: string;
  readonly status: DiffStatus;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly contentByteLen: number;
  readonly beforeByteLen: number;
  getContent(): string;
  getBeforeContent(): string;
}

export interface PlaygroundDiagnostic {
  readonly severity: 'error' | 'warning' | 'info';
  readonly code: string;
  readonly message: string;
  readonly jsonPointer: string;
  readonly relatedPointer: string;
}

export interface PlaygroundResult {
  readonly pluginId: number;
  readonly okForge: boolean;
  readonly okPlugin: boolean;
  readonly baselineLoaded: boolean;
  readonly patchedIntoBaseline: boolean;
  readonly detectedNodeKind: number;
  readonly detectedNodeKindLabel: string;
  readonly targetSummary: string;
  readonly version: string;
  readonly description: string;
  readonly baseUrl: string;
  readonly groupsCount: number;
  readonly methodsCount: number;
  readonly modelsCount: number;
  readonly typesCount: number;
  readonly parseMs: number;
  readonly generateMs: number;
  readonly sourceBytesLen: number;
  readonly arenaBytesLen: number;
  readonly files: PlaygroundFileEntry[];
  readonly diagnostics: PlaygroundDiagnostic[];
  readonly diffStats: {
    addedFiles: number;
    modifiedFiles: number;
    deletedFiles: number;
    unchangedFiles: number;
    totalAddedLines: number;
    totalRemovedLines: number;
  };
  readonly customSandbox?: PlaygroundSandboxConfig;
  readonly view: ZeroCopyArenaView;
}

export interface BaselineNodeItem {
  readonly index: number;
  readonly kind: 'group' | 'path' | 'schema';
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly subCount: number;
}

export interface BaselineCatalog {
  readonly pathsCount: number;
  readonly schemasCount: number;
  readonly groupsCount: number;
  readonly totalNodes: number;
  search(query: string, kindFilter: 'all' | 'group' | 'path' | 'schema', limit?: number): BaselineNodeItem[];
}

export function readBaselineCatalog(
  buffer: ArrayBufferLike,
  byteOffset: number,
  byteLen: number,
  ownBuffer = false,
): BaselineCatalog {
  if (byteLen < 32) {
    return {
      pathsCount: 0,
      schemasCount: 0,
      groupsCount: 0,
      totalNodes: 0,
      search: () => [],
    };
  }
  // Copy the compact NODES_ARENA buffer so it remains stable even if wasm.memory grows later.
  const backing = ownBuffer
    ? new Uint8Array(buffer, byteOffset, byteLen)
    : (() => {
        const copy = new Uint8Array(byteLen);
        copy.set(new Uint8Array(buffer, byteOffset, byteLen));
        return copy;
      })();
  const words = new Uint32Array(backing.buffer, backing.byteOffset, byteLen >>> 2);
  if (words[0] !== NODES_MAGIC) {
    throw new Error(`Invalid NODES_ARENA magic: 0x${(words[0] ?? 0).toString(16)}`);
  }
  const totalNodes = words[1]!;
  const utf8Offset = words[2]!;
  const pathsCount = words[3]!;
  const schemasCount = words[4]!;
  const groupsCount = words[5]!;
  const utf8Len = words[6]!;
  const utf8Bytes = new Uint8Array(backing.buffer, backing.byteOffset + utf8Offset, utf8Len);

  const readStr = (off: number, len: number): string =>
    len === 0 ? '' : utf8Decoder.decode(utf8Bytes.subarray(off, off + len));

  // Lazily decoded node cache
  const decoded = Array.from<BaselineNodeItem | undefined>({ length: totalNodes });
  const searchHayCache = Array.from<string | undefined>({ length: totalNodes });
  const searchNormCache = Array.from<string | undefined>({ length: totalNodes });
  const getNode = (idx: number): BaselineNodeItem => {
    let item = decoded[idx];
    if (!item) {
      const b = 8 + idx * 8;
      const kindNum = words[b]!;
      const kind: 'group' | 'path' | 'schema' = kindNum === 0 ? 'group' : kindNum === 1 ? 'path' : 'schema';
      item = {
        index: idx,
        kind,
        key: readStr(words[b + 1]!, words[b + 2]!),
        label: readStr(words[b + 3]!, words[b + 4]!),
        group: readStr(words[b + 5]!, words[b + 6]!),
        subCount: words[b + 7]!,
      };
      decoded[idx] = item;
    }
    return item;
  };

  return {
    pathsCount,
    schemasCount,
    groupsCount,
    totalNodes,
    search(query: string, kindFilter: 'all' | 'group' | 'path' | 'schema', limit = 120): BaselineNodeItem[] {
      const q = query.trim().toLowerCase();
      const qNorm = q.replace(/[-_]/g, '');
      const useNorm = qNorm.length >= 2 && qNorm !== q;
      const results: BaselineNodeItem[] = [];
      for (let i = 0; i < totalNodes; i++) {
        const b = 8 + i * 8;
        const kindNum = words[b]!;
        const kind: 'group' | 'path' | 'schema' = kindNum === 0 ? 'group' : kindNum === 1 ? 'path' : 'schema';
        if (kindFilter !== 'all' && kind !== kindFilter) {
          continue;
        }
        const node = getNode(i);
        if (q === '') {
          results.push(node);
          if (results.length >= limit) {
            break;
          }
          continue;
        }
        let hay = searchHayCache[i];
        if (hay === undefined) {
          hay = `${node.key}\n${node.label}\n${node.group}`.toLowerCase();
          searchHayCache[i] = hay;
        }
        let matched = hay.includes(q);
        if (!matched && useNorm) {
          let norm = searchNormCache[i];
          if (norm === undefined) {
            norm = hay.replace(/[-_]/g, '');
            searchNormCache[i] = norm;
          }
          matched = norm.includes(qNorm);
        }
        if (matched) {
          results.push(node);
          if (results.length >= limit) {
            break;
          }
        }
      }
      return results;
    },
  };
}

const STATUS_BY_CODE: ReadonlyArray<DiffStatus> = ['unchanged', 'modified', 'added', 'deleted'];
const SEVERITY_BY_CODE: ReadonlyArray<'error' | 'warning' | 'info'> = ['error', 'warning', 'info'];

export function readResultArena(
  buffer: ArrayBufferLike,
  byteOffset: number,
  byteLen: number,
  overrideGenerateMs?: number,
  pluginId = -1,
  ownBuffer = false,
): PlaygroundResult {
  // Snapshot the arena slice unless `buffer` is already an owned transferred ArrayBuffer.
  let viewBuf = buffer;
  let viewOff = byteOffset;
  if (!ownBuffer) {
    const snapshot = new Uint8Array(byteLen);
    snapshot.set(new Uint8Array(buffer, byteOffset, byteLen));
    viewBuf = snapshot.buffer;
    viewOff = snapshot.byteOffset;
  }
  const view = createArenaView(viewBuf, viewOff, byteLen);
  const w = view.words;

  const flagsAndKind = w[2]!;
  const flags = flagsAndKind & 0xff;
  const detectedNodeKind = (flagsAndKind >>> 8) & 0xff;

  const version = view.readStr(w[3]!, w[4]!);
  const description = view.readStr(w[5]!, w[6]!);
  const baseUrl = view.readStr(w[7]!, w[8]!);
  const parseMs = w[13]!;
  const generateMs = overrideGenerateMs ?? w[14]!;
  const sourceBytesLen = w[15]!;
  const targetSummary = view.readStr(w[46]!, w[47]!);
  const groupsCount = Math.max(0, w[50]! - 1);
  const methodsCount = w[51]!;
  const modelsCount = w[52]!;
  const typesCount = w[53]!;

  // Decode FILES_TABLE (Table 11) with lazy zero-copy content getters
  const filesBase = view.tableOff(11);
  const filesCount = view.tableCount(11);
  const files = Array.from<PlaygroundFileEntry>({ length: filesCount });

  let addedFiles = 0;
  let modifiedFiles = 0;
  let deletedFiles = 0;
  let unchangedFiles = 0;
  let totalAddedLines = 0;
  let totalRemovedLines = 0;

  for (let i = 0; i < filesCount; i++) {
    const b = filesBase + i * FILE_STRIDE;
    const path = view.readStr(w[b]!, w[b + 1]!);
    const contentOff = w[b + 2]!;
    const contentLen = w[b + 3]!;
    const statusCode = w[b + 4]!;
    const status = STATUS_BY_CODE[statusCode] ?? 'unchanged';
    const beforeOff = w[b + 5]!;
    const beforeLen = w[b + 6]!;
    const addedLines = w[b + 7]!;
    const removedLines = w[b + 8]!;

    if (status === 'added') {
      addedFiles++;
    } else if (status === 'modified') {
      modifiedFiles++;
    } else if (status === 'deleted') {
      deletedFiles++;
    } else {
      unchangedFiles++;
    }

    totalAddedLines += addedLines;
    totalRemovedLines += removedLines;

    let cachedContent: string | undefined;
    let cachedBefore: string | undefined;

    files[i] = {
      path,
      status,
      addedLines,
      removedLines,
      contentByteLen: contentLen,
      beforeByteLen: beforeLen,
      getContent(): string {
        if (cachedContent === undefined) {
          cachedContent = view.readStr(contentOff, contentLen);
        }
        return cachedContent;
      },
      getBeforeContent(): string {
        if (cachedBefore === undefined) {
          cachedBefore = view.readStr(beforeOff, beforeLen);
        }
        return cachedBefore;
      },
    };
  }

  // Decode DIAGNOSTICS_TABLE (Table 12)
  const diagBase = view.tableOff(12);
  const diagCount = view.tableCount(12);
  const diagnostics = Array.from<PlaygroundDiagnostic>({ length: diagCount });
  for (let i = 0; i < diagCount; i++) {
    const b = diagBase + i * DIAGNOSTIC_STRIDE;
    const sevCode = w[b]!;
    diagnostics[i] = {
      severity: SEVERITY_BY_CODE[sevCode] ?? 'error',
      code: view.readStr(w[b + 1]!, w[b + 2]!),
      message: view.readStr(w[b + 3]!, w[b + 4]!),
      jsonPointer: view.readStr(w[b + 5]!, w[b + 6]!),
      relatedPointer: view.readStr(w[b + 7]!, w[b + 8]!),
    };
  }

  return {
    pluginId,
    okForge: (flags & FLAG_OK_FORGE) !== 0,
    okPlugin: (flags & FLAG_PLUGIN_OK) !== 0,
    baselineLoaded: (flags & FLAG_BASELINE_LOADED) !== 0,
    patchedIntoBaseline: (flags & FLAG_PATCHED_INTO_BASELINE) !== 0,
    detectedNodeKind,
    detectedNodeKindLabel: NODE_KIND_LABELS[detectedNodeKind] ?? 'Unknown',
    targetSummary,
    version,
    description,
    baseUrl,
    groupsCount,
    methodsCount,
    modelsCount,
    typesCount,
    parseMs,
    generateMs,
    sourceBytesLen,
    arenaBytesLen: byteLen,
    files,
    diagnostics,
    diffStats: {
      addedFiles,
      modifiedFiles,
      deletedFiles,
      unchangedFiles,
      totalAddedLines,
      totalRemovedLines,
    },
    view,
  };
}

/**
 * Strips TypeScript type annotations and transforms ES module imports/exports
 * of `@cloudflare/forge/plugin` and `@cloudflare/forge/ts` so user plugin code
 * executes directly in the browser without external bundler latency.
 */
export function transpileCustomPluginCode(source: string): string {
  let code = source;

  // Replace `import type ...` declarations completely
  code = code.replace(/^\s*import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '');

  // Replace `import { ... } from '@cloudflare/forge/plugin'`
  code = code.replace(
    /^\s*import\s+\{([^}]+)\}\s+from\s+['"]@cloudflare\/forge\/plugin['"]\s*;?/gm,
    (_m, specifiers: string) => {
      const mapped = specifiers
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('type '))
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ');
      return mapped ? `const { ${mapped} } = __forgePlugin;` : '';
    },
  );

  // Replace `import { ... } from '@cloudflare/forge/ts'`
  code = code.replace(
    /^\s*import\s+\{([^}]+)\}\s+from\s+['"]@cloudflare\/forge\/ts['"]\s*;?/gm,
    (_m, specifiers: string) => {
      const mapped = specifiers
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('type '))
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ');
      return mapped ? `const { ${mapped} } = __forgeTs;` : '';
    },
  );

  // Strip standalone `interface ... { ... }` and `type ... = ...;` declarations
  code = code.replace(/^\s*(?:export\s+)?type\s+[A-Za-z0-9_]+(?:<[^>]*>)?\s*=[^;]+;/gm, '');

  // Transform `export const { generate } = definePlugin(...)` (and legacy `generateGroup` destructuring)
  code = code.replace(
    /^[ \t]*export\s+const\s+\{\s*(?:generate(?:\s*,\s*generateGroup)?|generateGroup(?:\s*,\s*generate)?)\s*\}\s*=/gm,
    'const __exports =',
  );
  code = code.replace(/^[ \t]*export\s+default\s+/gm, 'const __default = ');
  code = code.replace(/^[ \t]*export\s+(?=(?:const|let|var|function|class)\s+)/gm, '');

  // Strip common inline TypeScript return/parameter annotations in functions/methods
  // e.g. `function foo(x: Type, y: Model): string {` -> `function foo(x, y) {`
  code = code.replace(
    /(\b(?:function\s+[A-Za-z0-9_$]+|generate|generateGroup)\s*\([^)]*\))\s*:\s*[A-Za-z0-9_$<>[\]|&.,\s?]+(?=\s*\{)/g,
    '$1',
  );
  code = code.replace(/(\([A-Za-z0-9_$,\s:?[\]<>.|&]+\))\s*(?::\s*[A-Za-z0-9_$<>[\]|&.,\s?]+)?\s*=>/g, (match) => {
    const arrowIdx = match.lastIndexOf('=>');
    const beforeArrow = match.slice(0, arrowIdx);
    const closeParen = beforeArrow.indexOf(')');
    const paramsPart = beforeArrow.slice(0, closeParen + 1);
    const strippedParams = paramsPart.replace(/:\s*[A-Za-z0-9_$<>[\]|&.\s?]+(?=[,)])/g, '');
    return `${strippedParams} =>`;
  });
  code = code.replace(/\bfunction\s+([A-Za-z0-9_$]+)\s*\(([^)]*)\)/g, (_m, name: string, params: string) => {
    const stripped = params
      .split(',')
      .map((p) => p.replace(/:\s*[A-Za-z0-9_$<>[\]|&.\s?]+$/, '').trim())
      .join(', ');
    return `function ${name}(${stripped})`;
  });

  code += `\nconst __rawRes = typeof __exports !== 'undefined' ? __exports : (typeof __default !== 'undefined' ? (typeof __default === 'function' ? { generate: __default } : __default) : { generate: typeof generate !== 'undefined' ? generate : undefined, generateGroup: typeof generateGroup !== 'undefined' ? generateGroup : undefined });\nif (typeof sandbox !== 'undefined' && __rawRes && typeof __rawRes === 'object' && !('sandbox' in __rawRes)) { return { ...__rawRes, sandbox }; }\nreturn __rawRes;\n`;
  return code;
}

interface TsTranspileApi {
  ScriptTarget: { ES2022: number };
  ModuleKind: { CommonJS: number };
  transpileModule(
    input: string,
    transpileOptions: {
      compilerOptions?: Record<string, unknown>;
      reportDiagnostics?: boolean;
    },
  ): {
    outputText: string;
    diagnostics?: Array<{ category: number; messageText: unknown; start?: number }>;
  };
  flattenDiagnosticMessageText?(diag: unknown, newLine: string): string;
}

export interface PretranspiledCustomPlugin {
  readonly rawCode: string;
  readonly compiledCjs?: string;
  readonly syntaxError?: string;
}

export interface WasmCustomPluginRef {
  readonly kind: 'wasm';
  readonly wasmPluginId: string;
}

export type WorkerCustomPluginSpec = PretranspiledCustomPlugin | WasmCustomPluginRef;

/**
 * Pre-transpiles a short custom TS plugin snippet on the main thread when `window.__forgeTs`
 * is available (~0.3ms), so `wasm-worker.js` can execute arbitrary TypeScript plugins off-thread
 * without loading the 3.4 MB TypeScript compiler inside the Worker.
 */
export function prepareCustomPluginForWorker(pluginCode: string): PretranspiledCustomPlugin {
  const tsApi = (globalThis as Record<string, unknown>).__forgeTs as TsTranspileApi | undefined;
  if (tsApi && typeof tsApi.transpileModule === 'function') {
    const transpiled = tsApi.transpileModule(pluginCode, {
      compilerOptions: {
        target: tsApi.ScriptTarget.ES2022,
        module: tsApi.ModuleKind.CommonJS,
        removeComments: false,
      },
      reportDiagnostics: true,
    });
    const syntaxErr = transpiled.diagnostics?.find((d) => d.category === 1);
    if (syntaxErr) {
      const msg = tsApi.flattenDiagnosticMessageText
        ? tsApi.flattenDiagnosticMessageText(syntaxErr.messageText, ' ')
        : String(syntaxErr.messageText);
      return { rawCode: pluginCode, syntaxError: msg };
    }
    return { rawCode: pluginCode, compiledCjs: transpiled.outputText };
  }
  return { rawCode: pluginCode };
}

let cspEvalSeq = 0;

function compileCustomPluginFunction(argNames: readonly string[], body: string): (...args: unknown[]) => unknown {
  const scope = globalThis as Record<string, unknown> & { importScripts?: (...urls: string[]) => void };
  if (
    typeof scope.importScripts === 'function' &&
    typeof Blob === 'function' &&
    typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function'
  ) {
    // Execute transpiled plugin code via a one-shot same-origin blob: script so
    // strict CSP deployments (`script-src 'self' 'wasm-unsafe-eval' blob:`)
    // do not need `'unsafe-eval'`.
    const slotKey = `__forgeCustomPluginFn_${++cspEvalSeq}`;
    const source = `globalThis[${JSON.stringify(slotKey)}] = function(${argNames.join(', ')}) {\n${body}\n};`;
    const blobUrl = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
    try {
      scope.importScripts(blobUrl);
      const compiled = scope[slotKey];
      if (typeof compiled !== 'function') {
        throw new Error('Failed to compile custom plugin module.');
      }
      return compiled as (...args: unknown[]) => unknown;
    } finally {
      delete scope[slotKey];
      URL.revokeObjectURL(blobUrl);
    }
  }
  return new Function(...argNames, body) as (...args: unknown[]) => unknown;
}

export interface CustomPluginExecutionResult {
  readonly files: Map<string, string>;
  readonly sandbox?: PlaygroundSandboxConfig;
}

/**
 * Executes a user-written custom JS/TS plugin against a `ZeroCopyArenaView` and returns
 * both its generated `Map<path, content>` and optional exported `sandbox` descriptor.
 */
export function executeCustomPluginWithMetaOnView(
  view: ZeroCopyArenaView,
  pluginCode: string,
  pretranspiled?: PretranspiledCustomPlugin | undefined,
): CustomPluginExecutionResult {
  if (pretranspiled?.syntaxError) {
    throw new SyntaxError(pretranspiled.syntaxError);
  }
  const wrappedForgePlugin = {
    ...forgePlugin,
    definePlugin: (
      plugin: forgePlugin.Plugin & {
        generateGroup?: (group: forgePlugin.Group) => Iterable<forgePlugin.File>;
      },
    ) => {
      const defined = forgePlugin.definePlugin({
        generate(forge) {
          const files: forgePlugin.File[] = [];
          if (typeof plugin.generate === 'function') {
            files.push(...plugin.generate(forge));
          }
          if (typeof plugin.generateGroup === 'function') {
            for (const group of forge.groups) {
              if (group.parent !== undefined) {
                files.push(...plugin.generateGroup(group));
              }
            }
          }
          return files;
        },
      });
      Object.assign(defined.generate, { __definedByForgePlugin: true });
      return Object.assign(defined, {
        __definedByForgePlugin: true,
        ...(typeof plugin.generateGroup === 'function' ? { generateGroup: plugin.generateGroup } : {}),
      });
    },
  };
  const wrappedForgeTs = {
    ...forgeTs,
    Module: forgeTs.module,
    p: (f: (...a: unknown[]) => void, ...args: unknown[]) => f(...args),
  };

  const runCommonJs = (cjsCode: string): Record<string, unknown> => {
    const modExports: Record<string, unknown> = {};
    const mod: { exports: unknown } = { exports: modExports };
    const customRequire = (specifier: string): unknown => {
      if (specifier === '@cloudflare/forge/plugin') {
        return wrappedForgePlugin;
      }
      if (specifier === '@cloudflare/forge/ts') {
        return wrappedForgeTs;
      }
      throw new Error(`Unsupported import "${specifier}" in browser custom plugin`);
    };
    const runner = compileCustomPluginFunction(['require', 'exports', 'module'], cjsCode);
    runner(customRequire, modExports, mod);
    const modVal = mod.exports && typeof mod.exports === 'object' ? (mod.exports as Record<string, unknown>) : {};
    if (typeof modVal.default === 'function') {
      return {
        generate: modVal.default,
        ...(modVal.sandbox !== undefined ? { sandbox: modVal.sandbox } : {}),
      };
    }
    if (modVal.default && typeof modVal.default === 'object') {
      const defObj = modVal.default as Record<string, unknown>;
      return modVal.sandbox !== undefined && defObj.sandbox === undefined
        ? { ...defObj, sandbox: modVal.sandbox }
        : defObj;
    }
    return modVal;
  };

  let rawExports: Record<string, unknown> | undefined;
  if (pretranspiled?.compiledCjs !== undefined) {
    rawExports = runCommonJs(pretranspiled.compiledCjs);
  } else {
    const prepared = prepareCustomPluginForWorker(pluginCode);
    if (prepared.syntaxError) {
      throw new SyntaxError(prepared.syntaxError);
    }
    if (prepared.compiledCjs !== undefined) {
      rawExports = runCommonJs(prepared.compiledCjs);
    } else {
      const body = transpileCustomPluginCode(pluginCode);
      const factory = compileCustomPluginFunction(['__forgePlugin', '__forgeTs'], body);
      rawExports = factory(wrappedForgePlugin, wrappedForgeTs) as Record<string, unknown> | undefined;
    }
  }
  const rawGenVal = rawExports?.generate;
  const nestedPluginObj =
    rawGenVal && typeof rawGenVal === 'object' ? (rawGenVal as Record<string, unknown>) : undefined;
  const resolvedExports: Record<string, unknown> | undefined =
    nestedPluginObj &&
    (typeof nestedPluginObj.generate === 'function' || typeof nestedPluginObj.generateGroup === 'function')
      ? nestedPluginObj
      : rawExports;
  const rawGen = resolvedExports?.generate as
    | (forgePlugin.Exports['generate'] & { __definedByForgePlugin?: boolean })
    | undefined;
  const rawGenGroup = resolvedExports?.generateGroup;
  if (typeof rawGen !== 'function' && typeof rawGenGroup !== 'function') {
    throw new Error(
      'Custom plugin must export a `generate` or `generateGroup` function (or `export default definePlugin(...)`).',
    );
  }
  const exports: forgePlugin.Exports =
    resolvedExports &&
    ((resolvedExports.__definedByForgePlugin && typeof rawGen === 'function') ||
      (typeof rawGen === 'function' && rawGen.__definedByForgePlugin))
      ? ({ generate: rawGen } as forgePlugin.Exports)
      : wrappedForgePlugin.definePlugin(
          (resolvedExports ?? {}) as unknown as forgePlugin.Plugin & {
            generateGroup?: (group: forgePlugin.Group) => Iterable<forgePlugin.File>;
          },
        );
  const out = new Map<string, string>();
  const decoder = new TextDecoder();
  const hostForge = view.toHostForge();
  for (const f of exports.generate(hostForge)) {
    if (f.content.byteLength === 0) {
      continue;
    }
    const text =
      typeof (f.content as unknown) === 'string' ? (f.content as unknown as string) : decoder.decode(f.content);
    out.set(f.path, text);
  }
  const exportedSandbox = parseSandboxConfig(rawExports?.sandbox ?? resolvedExports?.sandbox);
  return { files: out, ...(exportedSandbox ? { sandbox: exportedSandbox } : {}) };
}

/**
 * Executes a user-written custom JS/TS plugin against a `ZeroCopyArenaView` and returns a `Map<path, content>`.
 */
export function executeCustomPluginOnView(
  view: ZeroCopyArenaView,
  pluginCode: string,
  pretranspiled?: PretranspiledCustomPlugin | undefined,
): Map<string, string> {
  return executeCustomPluginWithMetaOnView(view, pluginCode, pretranspiled).files;
}

function countLineDiff(before: string, after: string): { added: number; removed: number } {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const sliceA = a.slice(start, endA);
  const sliceB = b.slice(start, endB);
  if (sliceA.length === 0) {
    return { added: sliceB.length, removed: 0 };
  }
  if (sliceB.length === 0) {
    return { added: 0, removed: sliceA.length };
  }

  const counts = new Map<string, number>();
  for (const l of sliceA) {
    counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  let shared = 0;
  for (const l of sliceB) {
    const c = counts.get(l) ?? 0;
    if (c > 0) {
      counts.set(l, c - 1);
      shared++;
    }
  }
  return {
    added: Math.max(0, sliceB.length - shared),
    removed: Math.max(0, sliceA.length - shared),
  };
}

export function computeJsDiffFiles(
  beforeMap: Map<string, string> | null,
  afterMap: Map<string, string>,
): {
  files: PlaygroundFileEntry[];
  diffStats: PlaygroundResult['diffStats'];
} {
  const entries: PlaygroundFileEntry[] = [];
  let addedFiles = 0;
  let modifiedFiles = 0;
  let deletedFiles = 0;
  let unchangedFiles = 0;
  let totalAddedLines = 0;
  let totalRemovedLines = 0;

  if (!beforeMap) {
    for (const [path, content] of afterMap) {
      const lines = content.split('\n').length;
      const byteLen = utf8Encoder.encode(content).byteLength;
      unchangedFiles++;
      totalAddedLines += lines;
      entries.push({
        path,
        status: 'unchanged',
        addedLines: lines,
        removedLines: 0,
        contentByteLen: byteLen,
        beforeByteLen: 0,
        getContent: () => content,
        getBeforeContent: () => '',
      });
    }
  } else {
    for (const [path, afterContent] of afterMap) {
      const beforeContent = beforeMap.get(path);
      const afterByteLen = utf8Encoder.encode(afterContent).byteLength;
      if (beforeContent === undefined) {
        const added = afterContent.split('\n').length;
        addedFiles++;
        totalAddedLines += added;
        entries.push({
          path,
          status: 'added',
          addedLines: added,
          removedLines: 0,
          contentByteLen: afterByteLen,
          beforeByteLen: 0,
          getContent: () => afterContent,
          getBeforeContent: () => '',
        });
      } else if (beforeContent === afterContent) {
        unchangedFiles++;
        entries.push({
          path,
          status: 'unchanged',
          addedLines: 0,
          removedLines: 0,
          contentByteLen: afterByteLen,
          beforeByteLen: afterByteLen,
          getContent: () => afterContent,
          getBeforeContent: () => beforeContent,
        });
      } else {
        const { added, removed } = countLineDiff(beforeContent, afterContent);
        const beforeByteLen = utf8Encoder.encode(beforeContent).byteLength;
        modifiedFiles++;
        totalAddedLines += added;
        totalRemovedLines += removed;
        entries.push({
          path,
          status: 'modified',
          addedLines: added,
          removedLines: removed,
          contentByteLen: afterByteLen,
          beforeByteLen,
          getContent: () => afterContent,
          getBeforeContent: () => beforeContent,
        });
      }
    }
    for (const [path, beforeContent] of beforeMap) {
      if (!afterMap.has(path)) {
        const removed = beforeContent.split('\n').length;
        const beforeByteLen = utf8Encoder.encode(beforeContent).byteLength;
        deletedFiles++;
        totalRemovedLines += removed;
        entries.push({
          path,
          status: 'deleted',
          addedLines: 0,
          removedLines: removed,
          contentByteLen: 0,
          beforeByteLen,
          getContent: () => '',
          getBeforeContent: () => beforeContent,
        });
      }
    }
  }

  entries.sort((a, b) => compareFilePaths(a.path, b.path));
  return {
    files: entries,
    diffStats: {
      addedFiles,
      modifiedFiles,
      deletedFiles,
      unchangedFiles,
      totalAddedLines,
      totalRemovedLines,
    },
  };
}

export function compareFilePaths(a: string, b: string): number {
  const partsA = a.split('/');
  const partsB = b.split('/');
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const aIsDir = i < partsA.length - 1;
    const bIsDir = i < partsB.length - 1;
    if (aIsDir !== bIsDir) {
      return aIsDir ? -1 : 1;
    }
    const cmp = partsA[i]!.localeCompare(partsB[i]!);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return partsA.length - partsB.length;
}

export interface SerializedCustomFileMeta {
  readonly path: string;
  readonly status: DiffStatus;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly contentOff: number;
  readonly contentLen: number;
  readonly beforeOff: number;
  readonly beforeLen: number;
}

export interface SerializedCustomPluginPayload {
  readonly ok: boolean;
  readonly customMs: number;
  readonly error?: string;
  readonly filesMeta?: SerializedCustomFileMeta[];
  readonly diffStats?: PlaygroundResult['diffStats'];
  readonly textBuffer?: ArrayBuffer;
  readonly sandbox?: PlaygroundSandboxConfig;
}

/**
 * Packs Custom TS Plugin generated files and diffs inside the Web Worker into a single
 * contiguous UTF-8 ArrayBuffer so it transfers back to the main thread with zero copy.
 */
export function packCustomPluginDiff(
  beforeMap: Map<string, string> | null,
  afterMap: Map<string, string>,
  customMs: number,
  sandbox?: PlaygroundSandboxConfig,
): SerializedCustomPluginPayload {
  const { files, diffStats } = computeJsDiffFiles(beforeMap, afterMap);
  const encodedChunks: Uint8Array[] = [];
  const filesMeta: SerializedCustomFileMeta[] = [];
  let totalBytes = 0;

  for (const entry of files) {
    const afterStr = entry.status === 'deleted' ? '' : entry.getContent();
    const afterBytes = afterStr.length > 0 ? utf8Encoder.encode(afterStr) : new Uint8Array(0);
    const contentOff = totalBytes;
    const contentLen = afterBytes.byteLength;
    if (contentLen > 0) {
      encodedChunks.push(afterBytes);
      totalBytes += contentLen;
    }

    let beforeOff = contentOff;
    let beforeLen = 0;
    if (entry.status === 'unchanged') {
      beforeLen = contentLen;
    } else if (entry.status === 'modified' || entry.status === 'deleted') {
      const beforeStr = entry.getBeforeContent();
      const beforeBytes = beforeStr.length > 0 ? utf8Encoder.encode(beforeStr) : new Uint8Array(0);
      beforeOff = totalBytes;
      beforeLen = beforeBytes.byteLength;
      if (beforeLen > 0) {
        encodedChunks.push(beforeBytes);
        totalBytes += beforeLen;
      }
    }

    filesMeta.push({
      path: entry.path,
      status: entry.status,
      addedLines: entry.addedLines,
      removedLines: entry.removedLines,
      contentOff,
      contentLen,
      beforeOff,
      beforeLen,
    });
  }

  const textBuffer = new ArrayBuffer(totalBytes);
  const outBytes = new Uint8Array(textBuffer);
  let cursor = 0;
  for (const chunk of encodedChunks) {
    outBytes.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return {
    ok: true,
    customMs,
    filesMeta,
    diffStats,
    textBuffer,
    ...(sandbox ? { sandbox } : {}),
  };
}

/**
 * Hydrates a Worker-packed Custom TS Plugin payload onto a PlaygroundResult in O(files)
 * with lazy UTF-8 decoding on the main thread.
 */
export function applyCustomPluginPayload(
  result: PlaygroundResult,
  payload: SerializedCustomPluginPayload,
): PlaygroundResult {
  if (!payload.ok) {
    const diag: PlaygroundDiagnostic = {
      severity: 'error',
      code: 'CUSTOM_PLUGIN_ERROR',
      message: `Custom Plugin threw an error: ${payload.error ?? 'Unknown error'}`,
      jsonPointer: '',
      relatedPointer: '',
    };
    return {
      ...result,
      okPlugin: false,
      diagnostics: [diag, ...result.diagnostics],
    };
  }

  const textBytes = payload.textBuffer ? new Uint8Array(payload.textBuffer) : new Uint8Array(0);
  const metas = payload.filesMeta ?? [];
  const files: PlaygroundFileEntry[] = metas.map((m) => {
    let cachedContent: string | undefined;
    let cachedBefore: string | undefined;
    return {
      path: m.path,
      status: m.status,
      addedLines: m.addedLines,
      removedLines: m.removedLines,
      contentByteLen: m.contentLen,
      beforeByteLen: m.beforeLen,
      getContent(): string {
        if (cachedContent === undefined) {
          cachedContent =
            m.contentLen === 0 ? '' : utf8Decoder.decode(textBytes.subarray(m.contentOff, m.contentOff + m.contentLen));
        }
        return cachedContent;
      },
      getBeforeContent(): string {
        if (cachedBefore === undefined) {
          cachedBefore =
            m.beforeLen === 0 ? '' : utf8Decoder.decode(textBytes.subarray(m.beforeOff, m.beforeOff + m.beforeLen));
        }
        return cachedBefore;
      },
    };
  });

  return {
    ...result,
    okPlugin: true,
    generateMs: result.generateMs + payload.customMs,
    files,
    diffStats: payload.diffStats ?? result.diffStats,
    ...(payload.sandbox ? { customSandbox: payload.sandbox } : {}),
  };
}
