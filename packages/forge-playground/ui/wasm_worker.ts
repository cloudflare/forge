// Dedicated Web Worker for `forge_web_wasm.wasm`.
//
// Keeps heavy OpenAPI JSON parsing, AST linking, SDK diffing, and arena packing off the main UI
// thread, transferring compact flat binary arenas (`ArrayBuffer`s) back with zero-copy ownership.

import {
  executeCustomPluginWithMetaOnView,
  packCustomPluginDiff,
  type SerializedCustomPluginPayload,
  type WasmCustomPluginRef,
  type WorkerCustomPluginSpec,
} from './arena.ts';
import type { PlaygroundSandboxConfig } from './sandbox.ts';
import {
  createArenaView,
  FLAG_BASELINE_LOADED,
  FLAG_OK_FORGE,
  FLAG_PATCHED_INTO_BASELINE,
  type ZeroCopyArenaView,
} from './arena_host.ts';
import { createPluginWasiImports } from './wasi_shim.ts';
interface WasmExports {
  memory: WebAssembly.Memory;
  forge_alloc(len: number): number;
  forge_dealloc(ptr: number, len: number): void;
  forge_load_baseline(specPtr: number, specLen: number, pluginId: number, parseMs: number): number;
  forge_run_with_patch(
    patchPtr: number,
    patchLen: number,
    hintPtr: number,
    hintLen: number,
    pluginId: number,
    parseMs: number,
  ): number;
  forge_result_ptr(): number;
  forge_result_len(): number;
  forge_nodes_ptr(): number;
  forge_nodes_len(): number;
  forge_extract_node(keyPtr: number, keyLen: number): number;
  forge_extract_baseline_for_patch(patchPtr: number, patchLen: number, hintPtr: number, hintLen: number): number;
  forge_text_ptr(): number;
  forge_text_len(): number;
}

export type WorkerRequest =
  | { id: number; type: 'init'; wasmUrl: string; wasmModule?: WebAssembly.Module | null }
  | {
      id: number;
      type: 'loadBaseline';
      specBuffer: ArrayBuffer;
      pluginId: number;
      parseMs: number;
      customPlugin?: WorkerCustomPluginSpec | undefined;
    }
  | { id: number; type: 'clearBaseline'; pluginId: number }
  | {
      id: number;
      type: 'runPatch';
      patchJson: string;
      targetHint: string;
      pluginId: number;
      customPlugin?: WorkerCustomPluginSpec | undefined;
    }
  | { id: number; type: 'extractNode'; key: string }
  | {
      id: number;
      type: 'loadWasmPlugin';
      wasmPluginId: string;
      wasmBytes: ArrayBuffer;
      fileName: string;
      transpilerUrl: string;
    }
  | { id: number; type: 'unloadWasmPlugin'; wasmPluginId?: string | undefined };
export type WorkerEventMessage =
  | { type: 'event'; kind: 'status'; message: string }
  | { type: 'event'; kind: 'warn'; message: string; detail?: string | undefined };

export type WorkerResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

let wasm: WasmExports | null = null;
let wasmInitPromise: Promise<WasmExports> | null = null;
let lastWasmUrl = '';
let lastWasmModule: WebAssembly.Module | null = null;
let resolveWasmSignal: ((p: Promise<WasmExports>) => void) | null = null;
let wasmSignalPromise: Promise<WasmExports> = new Promise<WasmExports>((resolve) => {
  resolveWasmSignal = resolve;
});
const PLUGIN_CUSTOM_JS_ID = 3;
let workerBaselineEpoch = 0;
let workerCustomBaselineCache: {
  epoch: number;
  codeKey: string;
  files: Map<string, string>;
} | null = null;

function invalidateWorkerCustomCache(): void {
  workerBaselineEpoch++;
  workerCustomBaselineCache = null;
}
interface WasmTranspilerModule {
  transpileWasmComponent(
    wasmBytes: Uint8Array,
    name?: string,
  ): Promise<{
    files: Array<[string, Uint8Array]>;
    imports: string[];
    exports: Array<[string, 'function' | 'instance']>;
  }>;
}

interface WasmPluginInstance {
  generate?: (
    forge: ReturnType<ZeroCopyArenaView['toHostForge']>,
  ) => Array<{ path: string; content: Uint8Array | string }>;
  [key: string]: unknown;
}

type WasmInstantiateFn = (
  getCoreModule: (path: string) => WebAssembly.Module | Promise<WebAssembly.Module>,
  imports: Record<string, unknown>,
  instantiateCore?: typeof WebAssembly.instantiate,
) => Promise<WasmPluginInstance>;

interface CompiledWasmPlugin {
  readonly id: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly coreModules: Map<string, WebAssembly.Module>;
  readonly instantiate: WasmInstantiateFn;
  readonly exports: string[];
}

let transpilerModulePromise: Promise<WasmTranspilerModule> | null = null;
let transpilerLoadedUrl = '';
const compiledWasmPlugins = new Map<string, CompiledWasmPlugin>();

function isWasmCustomPlugin(spec: WorkerCustomPluginSpec): spec is WasmCustomPluginRef {
  return 'kind' in spec && spec.kind === 'wasm';
}

function loadWasmTranspiler(transpilerUrl: string): Promise<WasmTranspilerModule> {
  if (transpilerModulePromise && transpilerLoadedUrl === transpilerUrl) {
    return transpilerModulePromise;
  }
  transpilerLoadedUrl = transpilerUrl;
  // Runtime URL selected by the host page so the ~2.8 MB jco transpiler stays lazy-loaded.
  transpilerModulePromise = (import(transpilerUrl) as Promise<WasmTranspilerModule>).catch((err) => {
    transpilerModulePromise = null;
    transpilerLoadedUrl = '';
    throw err;
  });
  return transpilerModulePromise;
}

async function compileAndStoreWasmPlugin(
  wasmPluginId: string,
  wasmBytes: ArrayBuffer,
  fileName: string,
  transpilerUrl: string,
): Promise<{
  wasmPluginId: string;
  fileName: string;
  byteLength: number;
  coreModuleCount: number;
  transpileMs: number;
  exports: string[];
}> {
  const bytes = new Uint8Array(wasmBytes);
  if (bytes.byteLength < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new Error(`"${fileName}" is not a valid WebAssembly binary (missing \\0asm header).`);
  }
  const t0 = performance.now();
  emitEvent({ type: 'event', kind: 'status', message: `Loading WIT Component transpiler for ${fileName}…` });
  const transpiler = await loadWasmTranspiler(transpilerUrl);
  emitEvent({ type: 'event', kind: 'status', message: `Transpiling ${fileName} in browser…` });
  let transpiled: Awaited<ReturnType<WasmTranspilerModule['transpileWasmComponent']>>;
  try {
    transpiled = await transpiler.transpileWasmComponent(bytes, 'plugin');
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to transpile "${fileName}" as a Forge WIT Component (forge:plugin/plugin@0.6.0). ` +
        `Build your plugin with "forge-plugin build" (or cargo component / jco). Details: ${raw}`,
    );
  }

  let entryJsBytes: Uint8Array | null = null;
  const coreModuleEntries: Array<[string, Uint8Array]> = [];
  for (const [name, content] of transpiled.files) {
    if (name === 'plugin.js' || (!entryJsBytes && name.endsWith('.js'))) {
      entryJsBytes = content;
    } else if (name.endsWith('.wasm')) {
      coreModuleEntries.push([name, content]);
    }
  }
  if (!entryJsBytes) {
    throw new Error(`Transpiler did not emit a JavaScript entrypoint for "${fileName}".`);
  }
  if (coreModuleEntries.length === 0) {
    throw new Error(`Transpiler did not emit any core WebAssembly modules for "${fileName}".`);
  }

  const coreModules = new Map<string, WebAssembly.Module>();
  await Promise.all(
    coreModuleEntries.map(async ([name, modBytes]) => {
      const compiled = await WebAssembly.compile(modBytes as BufferSource);
      coreModules.set(name, compiled);
      const normalized = name.replace(/^\.\//, '');
      coreModules.set(normalized, compiled);
      coreModules.set(`./${normalized}`, compiled);
    }),
  );

  const jsBlob = new Blob([entryJsBytes as BlobPart], { type: 'text/javascript' });
  const blobUrl = URL.createObjectURL(jsBlob);
  let instantiate: WasmInstantiateFn | undefined;
  try {
    // Generated at runtime from the user-uploaded .wasm component; cannot be statically imported.
    const mod = (await import(blobUrl)) as { instantiate?: WasmInstantiateFn };
    instantiate = mod.instantiate;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  if (typeof instantiate !== 'function') {
    throw new Error(`Transpiled module for "${fileName}" does not export instantiate().`);
  }

  const exportNames = transpiled.exports.map(([name]) => name);
  const hasGenerateExport = exportNames.some((name) => name === 'generate' || name.startsWith('forge:plugin/plugin'));
  if (!hasGenerateExport) {
    throw new Error(
      `"${fileName}" does not export Forge's generate(forge) entrypoint (found exports: ${
        exportNames.join(', ') || 'none'
      }). Expected world forge:plugin/plugin@0.6.0.`,
    );
  }

  compiledWasmPlugins.set(wasmPluginId, {
    id: wasmPluginId,
    fileName,
    byteLength: bytes.byteLength,
    coreModules,
    instantiate,
    exports: exportNames,
  });
  invalidateWorkerCustomCache();

  const transpileMs = Math.max(1, Math.round(performance.now() - t0));
  return {
    wasmPluginId,
    fileName,
    byteLength: bytes.byteLength,
    coreModuleCount: coreModuleEntries.length,
    transpileMs,
    exports: exportNames,
  };
}

function resolveWasmGenerateFn(
  instance: WasmPluginInstance,
):
  | ((forge: ReturnType<ZeroCopyArenaView['toHostForge']>) => Array<{ path: string; content: Uint8Array | string }>)
  | null {
  if (typeof instance.generate === 'function') {
    return instance.generate.bind(instance);
  }
  for (const [key, val] of Object.entries(instance)) {
    if (val && typeof val === 'object' && typeof (val as Record<string, unknown>).generate === 'function') {
      const fn = (
        val as {
          generate: (
            f: ReturnType<ZeroCopyArenaView['toHostForge']>,
          ) => Array<{ path: string; content: Uint8Array | string }>;
        }
      ).generate;
      if (key.includes('plugin') || key === 'default') {
        return fn.bind(val);
      }
    }
  }
  return null;
}

async function executeWasmPluginOnView(view: ZeroCopyArenaView, wasmPluginId: string): Promise<Map<string, string>> {
  const plugin = compiledWasmPlugins.get(wasmPluginId);
  if (!plugin) {
    throw new Error('No .wasm plugin is loaded in the worker. Upload a Forge WIT Component .wasm file first.');
  }
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const wasiImports = createPluginWasiImports(stdoutChunks, stderrChunks);
  const getCoreModule = (path: string): WebAssembly.Module => {
    const found = plugin.coreModules.get(path) ?? plugin.coreModules.get(path.replace(/^\.\//, ''));
    if (!found) {
      throw new Error(`Missing core WebAssembly module "${path}" for plugin "${plugin.fileName}".`);
    }
    return found;
  };
  const formatTrapOutput = (): string => {
    const parts: string[] = [];
    const stderrText = stderrChunks.join('').trim();
    const stdoutText = stdoutChunks.join('').trim();
    if (stderrText) {
      parts.push(`stderr: ${stderrText}`);
    }
    if (stdoutText) {
      parts.push(`stdout: ${stdoutText}`);
    }
    return parts.length > 0 ? `\n${parts.join('\n')}` : '';
  };
  let instance: WasmPluginInstance;
  try {
    instance = await plugin.instantiate(getCoreModule, wasiImports);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const witHint = /imports\.forge:plugin|forge:plugin\/forge/i.test(detail)
      ? ' (incompatible WIT world: rebuild the plugin against forge:plugin/plugin@0.6.0)'
      : '';
    throw new Error(`Failed to instantiate "${plugin.fileName}": ${detail}${witHint}${formatTrapOutput()}`);
  }
  const generateFn = resolveWasmGenerateFn(instance);
  if (!generateFn) {
    throw new Error(`WASM plugin "${plugin.fileName}" does not expose a generate(forge) function.`);
  }
  let generated: Array<{ path: string; content: Uint8Array | string }>;
  try {
    generated = generateFn(view.toHostForge());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`WASM plugin "${plugin.fileName}" trapped during generate(): ${detail}${formatTrapOutput()}`);
  }
  const out = new Map<string, string>();
  if (Array.isArray(generated)) {
    for (const file of generated) {
      if (!file || typeof file.path !== 'string') {
        continue;
      }
      const text =
        typeof file.content === 'string'
          ? file.content
          : file.content instanceof Uint8Array
            ? utf8Decoder.decode(file.content)
            : '';
      out.set(file.path, text);
    }
  }
  return out;
}

async function executeCustomSpecOnView(
  view: ZeroCopyArenaView,
  customPlugin: WorkerCustomPluginSpec,
): Promise<{ files: Map<string, string>; sandbox?: PlaygroundSandboxConfig }> {
  if (isWasmCustomPlugin(customPlugin)) {
    return { files: await executeWasmPluginOnView(view, customPlugin.wasmPluginId) };
  }
  return executeCustomPluginWithMetaOnView(view, customPlugin.rawCode, customPlugin);
}

async function computeCustomPayloadForResult(
  w: WasmExports,
  resultBuffer: ArrayBuffer,
  customPlugin?: WorkerCustomPluginSpec | undefined,
): Promise<SerializedCustomPluginPayload | undefined> {
  if (!customPlugin || resultBuffer.byteLength < 16) {
    return undefined;
  }
  const flags = new Uint32Array(resultBuffer, 0, 4)[2]! & 0xff;
  if ((flags & FLAG_OK_FORGE) === 0) {
    return undefined;
  }
  const isPatched = (flags & FLAG_PATCHED_INTO_BASELINE) !== 0;
  const isBaselineLoaded = (flags & FLAG_BASELINE_LOADED) !== 0;
  const codeKey = isWasmCustomPlugin(customPlugin)
    ? `wasm:${customPlugin.wasmPluginId}`
    : `${customPlugin.rawCode}\0${Boolean(customPlugin.compiledCjs)}`;
  const t0 = performance.now();
  try {
    const afterView = createArenaView(resultBuffer, 0, resultBuffer.byteLength);
    const afterExec = await executeCustomSpecOnView(afterView, customPlugin);
    const afterMap = afterExec.files;
    let beforeMap: Map<string, string> | undefined;
    if (isPatched) {
      if (
        workerCustomBaselineCache &&
        workerCustomBaselineCache.epoch === workerBaselineEpoch &&
        workerCustomBaselineCache.codeKey === codeKey
      ) {
        beforeMap = workerCustomBaselineCache.files;
      } else {
        w.forge_run_with_patch(0, 0, 0, 0, PLUGIN_CUSTOM_JS_ID, 0);
        const bPtr = w.forge_result_ptr();
        const bLen = w.forge_result_len();
        if (bLen >= 16) {
          const baseBuf = copyArenaSlice(w, bPtr, bLen);
          const bFlags = new Uint32Array(baseBuf, 0, 4)[2]! & 0xff;
          if ((bFlags & FLAG_OK_FORGE) !== 0) {
            const baseView = createArenaView(baseBuf, 0, baseBuf.byteLength);
            const baseExec = await executeCustomSpecOnView(baseView, customPlugin);
            workerCustomBaselineCache = { epoch: workerBaselineEpoch, codeKey, files: baseExec.files };
            beforeMap = baseExec.files;
          }
        }
      }
    } else if (isBaselineLoaded) {
      workerCustomBaselineCache = { epoch: workerBaselineEpoch, codeKey, files: afterMap };
    }
    const customMs = Math.max(1, Math.round(performance.now() - t0));
    return packCustomPluginDiff(beforeMap ?? null, afterMap, customMs, afterExec.sandbox);
  } catch (err) {
    const customMs = Math.max(1, Math.round(performance.now() - t0));
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, customMs, error: msg };
  }
}

function withOptionalCustomTransfer(
  baseTransfer: Transferable[],
  customPayload?: SerializedCustomPluginPayload | undefined,
): Transferable[] {
  if (customPayload?.textBuffer) {
    baseTransfer.push(customPayload.textBuffer);
  }
  return baseTransfer;
}

const workerScope = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
};

function emitEvent(ev: WorkerEventMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(ev, transfer);
  } else {
    workerScope.postMessage(ev);
  }
}

function ensureWasmInitialized(wasmUrl: string, wasmModule?: WebAssembly.Module | null): Promise<WasmExports> {
  if (wasmUrl) {
    lastWasmUrl = wasmUrl;
  }
  if (wasmModule !== undefined) {
    lastWasmModule = wasmModule;
  }
  if (wasm) {
    return Promise.resolve(wasm);
  }
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      if (wasmModule) {
        const instance = await WebAssembly.instantiate(wasmModule, {});
        wasm = instance.exports as unknown as WasmExports;
        return wasm;
      }
      const resp = await fetch(wasmUrl, { credentials: 'same-origin' });
      if (!resp.ok) {
        throw new Error(`Failed to fetch forge_web_wasm.wasm (HTTP ${resp.status})`);
      }
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const instantiated = await WebAssembly.instantiateStreaming(resp, {});
          wasm = instantiated.instance.exports as unknown as WasmExports;
          return wasm;
        } catch {
          const fallbackResp = await fetch(wasmUrl, { credentials: 'same-origin' });
          if (!fallbackResp.ok) {
            throw new Error(`Failed to fetch forge_web_wasm.wasm (HTTP ${fallbackResp.status})`);
          }
          const mod = await WebAssembly.compile(await fallbackResp.arrayBuffer());
          const instance = await WebAssembly.instantiate(mod, {});
          wasm = instance.exports as unknown as WasmExports;
          return wasm;
        }
      }
      const mod = await WebAssembly.compile(await resp.arrayBuffer());
      const instance = await WebAssembly.instantiate(mod, {});
      wasm = instance.exports as unknown as WasmExports;
      return wasm;
    })().catch((err) => {
      wasmInitPromise = null;
      wasmSignalPromise = new Promise<WasmExports>((resolve) => {
        resolveWasmSignal = resolve;
      });
      throw err;
    });
    if (resolveWasmSignal) {
      const resolver = resolveWasmSignal;
      resolveWasmSignal = null;
      resolver(wasmInitPromise);
    }
  }
  return wasmInitPromise;
}

function resetWasmAfterTrap(err: unknown): void {
  if (
    err instanceof WebAssembly.RuntimeError ||
    (err instanceof Error && /unreachable|memory access out of bounds/i.test(err.message))
  ) {
    wasm = null;
    wasmInitPromise = null;
    invalidateWorkerCustomCache();
    wasmSignalPromise = new Promise<WasmExports>((resolve) => {
      resolveWasmSignal = resolve;
    });
  }
}

async function requireWasmAsync(): Promise<WasmExports> {
  if (wasm) {
    return wasm;
  }
  if (wasmInitPromise) {
    return wasmInitPromise;
  }
  if (lastWasmUrl) {
    return ensureWasmInitialized(lastWasmUrl, lastWasmModule);
  }
  return wasmSignalPromise;
}

function writeUtf8(w: WasmExports, str: string): { ptr: number; len: number } {
  if (!str) {
    return { ptr: 0, len: 0 };
  }
  const bytes = utf8Encoder.encode(str);
  if (bytes.byteLength === 0) {
    return { ptr: 0, len: 0 };
  }
  const ptr = w.forge_alloc(bytes.byteLength);
  if (ptr === 0) {
    throw new Error(`Forge WASM allocation failed (${bytes.byteLength} bytes)`);
  }
  new Uint8Array(w.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return { ptr, len: bytes.byteLength };
}

function copyArenaSlice(w: WasmExports, ptr: number, len: number): ArrayBuffer {
  if (len === 0 || ptr === 0) {
    return new ArrayBuffer(0);
  }
  const out = new Uint8Array(len);
  out.set(new Uint8Array(w.memory.buffer, ptr, len));
  return out.buffer;
}

function hasBaselineLoadedFlag(resultBuffer: ArrayBuffer): boolean {
  if (resultBuffer.byteLength < 16) {
    return false;
  }
  const flags = new Uint32Array(resultBuffer, 0, 4)[2]! & 0xff;
  return (flags & FLAG_BASELINE_LOADED) !== 0;
}

function runLoadBaselineInWasm(
  w: WasmExports,
  specBytes: Uint8Array,
  pluginId: number,
  parseMs: number,
): { ok: boolean; baselineLoaded: boolean; wasmMs: number; nodesBuffer: ArrayBuffer; resultBuffer: ArrayBuffer } {
  const t0 = performance.now();
  const len = specBytes.byteLength;
  const ptr = len > 0 ? w.forge_alloc(len) : 0;
  if (len > 0 && ptr === 0) {
    throw new Error(`Forge WASM allocation failed (${len} bytes)`);
  }
  let rc = 0;
  let nodesBuffer = new ArrayBuffer(0);
  let resultBuffer = new ArrayBuffer(0);
  let baselineLoaded = false;
  try {
    if (len > 0) {
      new Uint8Array(w.memory.buffer, ptr, len).set(specBytes);
    }
    invalidateWorkerCustomCache();
    rc = w.forge_load_baseline(ptr, len, pluginId, parseMs);
    nodesBuffer = copyArenaSlice(w, w.forge_nodes_ptr(), w.forge_nodes_len());
    resultBuffer = copyArenaSlice(w, w.forge_result_ptr(), w.forge_result_len());
    baselineLoaded = rc === 1 || hasBaselineLoadedFlag(resultBuffer);
  } finally {
    if (ptr !== 0) {
      w.forge_dealloc(ptr, len);
    }
  }
  const wasmMs = Math.round(performance.now() - t0);
  return { ok: rc === 1, baselineLoaded, wasmMs, nodesBuffer, resultBuffer };
}

let workerChain: Promise<void> = Promise.resolve();

async function handleRequest(msg: WorkerRequest): Promise<{ payload: unknown; transfer: Transferable[] }> {
  switch (msg.type) {
    case 'init': {
      await ensureWasmInitialized(msg.wasmUrl, msg.wasmModule);
      return { payload: { ready: true }, transfer: [] };
    }

    case 'loadBaseline': {
      const w = await requireWasmAsync();
      const specBytes = new Uint8Array(msg.specBuffer);
      const loaded = runLoadBaselineInWasm(w, specBytes, msg.pluginId, msg.parseMs);
      const customPayload = await computeCustomPayloadForResult(w, loaded.resultBuffer, msg.customPlugin);
      return {
        payload: {
          ok: loaded.ok,
          baselineLoaded: loaded.baselineLoaded,
          wasmMs: loaded.wasmMs,
          nodesBuffer: loaded.nodesBuffer,
          resultBuffer: loaded.resultBuffer,
          customPayload,
        },
        transfer: withOptionalCustomTransfer([loaded.nodesBuffer, loaded.resultBuffer], customPayload),
      };
    }
    case 'clearBaseline': {
      const w = await requireWasmAsync();
      invalidateWorkerCustomCache();
      const rc = w.forge_load_baseline(0, 0, msg.pluginId, 0);
      const nodesBuffer = copyArenaSlice(w, w.forge_nodes_ptr(), w.forge_nodes_len());
      const resultBuffer = copyArenaSlice(w, w.forge_result_ptr(), w.forge_result_len());
      return {
        payload: {
          ok: rc === 1,
          nodesBuffer,
          resultBuffer,
        },
        transfer: [nodesBuffer, resultBuffer],
      };
    }

    case 'runPatch': {
      const w = await requireWasmAsync();
      const t0 = performance.now();
      const patchSlice = writeUtf8(w, msg.patchJson);
      let hintSlice = { ptr: 0, len: 0 };
      let rc = 0;
      let counterpartJson: string | null = null;
      let resultBuffer = new ArrayBuffer(0);
      let customPayload: SerializedCustomPluginPayload | undefined;
      try {
        hintSlice = writeUtf8(w, msg.targetHint);
        rc = w.forge_run_with_patch(patchSlice.ptr, patchSlice.len, hintSlice.ptr, hintSlice.len, msg.pluginId, 0);
        const resPtr = w.forge_result_ptr();
        const resLen = w.forge_result_len();
        resultBuffer = copyArenaSlice(w, resPtr, resLen);
        if (resLen >= 16 && patchSlice.len > 0) {
          const flags = new Uint32Array(resultBuffer, 0, 4)[2]! & 0xff;
          if ((flags & FLAG_PATCHED_INTO_BASELINE) !== 0) {
            const hasCounterpart = w.forge_extract_baseline_for_patch(
              patchSlice.ptr,
              patchSlice.len,
              hintSlice.ptr,
              hintSlice.len,
            );
            if (hasCounterpart === 1) {
              const tPtr = w.forge_text_ptr();
              const tLen = w.forge_text_len();
              counterpartJson = tLen > 0 ? utf8Decoder.decode(new Uint8Array(w.memory.buffer, tPtr, tLen)) : '';
            }
          }
        }
        customPayload = await computeCustomPayloadForResult(w, resultBuffer, msg.customPlugin);
      } finally {
        if (patchSlice.len > 0) {
          w.forge_dealloc(patchSlice.ptr, patchSlice.len);
        }
        if (hintSlice.len > 0) {
          w.forge_dealloc(hintSlice.ptr, hintSlice.len);
        }
      }
      const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
      return {
        payload: {
          ok: rc === 1,
          elapsedMs,
          resultBuffer,
          counterpartJson,
          customPayload,
        },
        transfer: withOptionalCustomTransfer([resultBuffer], customPayload),
      };
    }

    case 'extractNode': {
      const w = await requireWasmAsync();
      const keySlice = writeUtf8(w, msg.key);
      let text: string | null = null;
      try {
        const ok = w.forge_extract_node(keySlice.ptr, keySlice.len);
        if (ok === 1) {
          const tPtr = w.forge_text_ptr();
          const tLen = w.forge_text_len();
          text = tLen > 0 ? utf8Decoder.decode(new Uint8Array(w.memory.buffer, tPtr, tLen)) : '';
        }
      } finally {
        if (keySlice.len > 0) {
          w.forge_dealloc(keySlice.ptr, keySlice.len);
        }
      }
      return { payload: { text }, transfer: [] };
    }

    case 'loadWasmPlugin': {
      const meta = await compileAndStoreWasmPlugin(msg.wasmPluginId, msg.wasmBytes, msg.fileName, msg.transpilerUrl);
      return { payload: meta, transfer: [] };
    }

    case 'unloadWasmPlugin': {
      if (msg.wasmPluginId) {
        compiledWasmPlugins.delete(msg.wasmPluginId);
      } else {
        compiledWasmPlugins.clear();
      }
      invalidateWorkerCustomCache();
      return { payload: { unloaded: true }, transfer: [] };
    }
  }
}

const allowedWorkerOrigins = ['', self.location.origin];

workerScope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  if (ev.source !== null) {
    return;
  }
  if (!allowedWorkerOrigins.includes(ev.origin)) {
    return;
  }
  const msg = ev.data;
  if (msg.type === 'init') {
    void ensureWasmInitialized(msg.wasmUrl, msg.wasmModule).then(
      () => {
        const reply: WorkerResponseMessage = { id: msg.id, ok: true, result: { ready: true } };
        workerScope.postMessage(reply);
      },
      (err) => {
        const reply: WorkerResponseMessage = {
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        workerScope.postMessage(reply);
      },
    );
    return;
  }
  workerChain = workerChain.then(async () => {
    try {
      const { payload, transfer } = await handleRequest(msg);
      const reply: WorkerResponseMessage = { id: msg.id, ok: true, result: payload };
      if (transfer.length > 0) {
        workerScope.postMessage(reply, transfer);
      } else {
        workerScope.postMessage(reply);
      }
    } catch (err) {
      resetWasmAfterTrap(err);
      const reply: WorkerResponseMessage = {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      workerScope.postMessage(reply);
    }
  });
};
