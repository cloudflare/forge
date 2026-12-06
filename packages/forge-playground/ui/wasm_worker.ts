// Dedicated Web Worker for `forge_web_wasm.wasm`.
//
// Keeps all heavy OpenAPI baseline fetching, gzip decompression, IndexedDB caching,
// 28.7 MB JSON parsing, AST linking, SDK diffing, and arena packing off the main UI thread,
// transferring compact flat binary arenas (`ArrayBuffer`s) back with zero-copy ownership.

import {
  executeCustomPluginOnView,
  packCustomPluginDiff,
  type PretranspiledCustomPlugin,
  type SerializedCustomPluginPayload,
} from './arena.ts';
import { createArenaView, FLAG_BASELINE_LOADED, FLAG_OK_FORGE, FLAG_PATCHED_INTO_BASELINE } from './arena_host.ts';
interface WasmExports {
  memory: WebAssembly.Memory;
  forge_alloc(len: number): number;
  forge_dealloc(ptr: number, len: number): void;
  forge_load_baseline(specPtr: number, specLen: number, pluginId: number, parseMs: number): number;
  forge_mark_cloudflare_baseline(): void;
  forge_restore_cloudflare_baseline(pluginId: number): number;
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
      type: 'ensureCloudflareBaseline';
      pluginId: number;
      liveUrl: string;
      bundledGzUrl: string;
      timeoutMs: number;
      customPlugin?: PretranspiledCustomPlugin | undefined;
    }
  | {
      id: number;
      type: 'loadBaseline';
      specBuffer: ArrayBuffer;
      pluginId: number;
      parseMs: number;
      isCloudflare: boolean;
      label?: string | undefined;
      customPlugin?: PretranspiledCustomPlugin | undefined;
    }
  | { id: number; type: 'clearBaseline'; pluginId: number }
  | {
      id: number;
      type: 'runPatch';
      patchJson: string;
      targetHint: string;
      pluginId: number;
      customPlugin?: PretranspiledCustomPlugin | undefined;
    }
  | { id: number; type: 'extractNode'; key: string };

export type WorkerEventMessage =
  | { type: 'event'; kind: 'status'; message: string }
  | { type: 'event'; kind: 'warn'; message: string; detail?: string | undefined }
  | {
      type: 'event';
      kind: 'cloudflareRevalidated';
      changed: false;
      label: string;
    }
  | {
      kind: 'cloudflareRevalidated';
      changed: true;
      ok: boolean;
      baselineLoaded: boolean;
      label: string;
      wasmMs: number;
      nodesBuffer: ArrayBuffer;
      resultBuffer: ArrayBuffer;
    };

export type WorkerResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

interface CachedBaselineRecord {
  bytes: ArrayBuffer;
  hash: number;
  savedAt: number;
}

const IDB_NAME = 'forge-playground-cache';
const IDB_VERSION = 1;
const IDB_STORE = 'baselines';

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
let cloudflareLabel = 'Cloudflare api-schemas';
let cloudflareSource: 'live' | 'cached' | 'bundled' = 'bundled';
let cloudflareHash = 0;
let cloudflareByteLen = 0;
let activeBaselineIsCloudflare = false;
let activePluginIdHint = 4;
let revalidatingInFlight = false;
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

function computeCustomPayloadForResult(
  w: WasmExports,
  resultBuffer: ArrayBuffer,
  customPlugin?: PretranspiledCustomPlugin | undefined,
): SerializedCustomPluginPayload | undefined {
  if (!customPlugin || resultBuffer.byteLength < 16) {
    return undefined;
  }
  const flags = new Uint32Array(resultBuffer, 0, 4)[2]! & 0xff;
  if ((flags & FLAG_OK_FORGE) === 0) {
    return undefined;
  }
  const isPatched = (flags & FLAG_PATCHED_INTO_BASELINE) !== 0;
  const isBaselineLoaded = (flags & FLAG_BASELINE_LOADED) !== 0;
  const codeKey = `${customPlugin.rawCode}\0${Boolean(customPlugin.compiledCjs)}`;
  const t0 = performance.now();
  try {
    const afterView = createArenaView(resultBuffer, 0, resultBuffer.byteLength);
    const afterMap = executeCustomPluginOnView(afterView, customPlugin.rawCode, customPlugin);
    let beforeMap: Map<string, string> | null = null;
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
          const bFlags = new Uint32Array(w.memory.buffer, bPtr, 4)[2]! & 0xff;
          if ((bFlags & FLAG_OK_FORGE) !== 0) {
            const baseView = createArenaView(w.memory.buffer, bPtr, bLen);
            const baseFiles = executeCustomPluginOnView(baseView, customPlugin.rawCode, customPlugin);
            workerCustomBaselineCache = { epoch: workerBaselineEpoch, codeKey, files: baseFiles };
            beforeMap = baseFiles;
          }
        }
      }
    } else if (isBaselineLoaded) {
      workerCustomBaselineCache = { epoch: workerBaselineEpoch, codeKey, files: afterMap };
    }
    const customMs = Math.max(1, Math.round(performance.now() - t0));
    return packCustomPluginDiff(beforeMap, afterMap, customMs);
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

function fastBytesHash(bytes: Uint8Array): number {
  let h = (0x811c9dc5 ^ bytes.byteLength) >>> 0;
  const len = bytes.byteLength;
  const headEnd = Math.min(len, 512);
  for (let i = 0; i < headEnd; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const step = Math.max(1, Math.floor(len / 16384));
  for (let i = headEnd; i < len; i += step) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const tailStart = Math.max(headEnd, len - 512);
  for (let i = tailStart; i < len; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetBaseline(key: string): Promise<CachedBaselineRecord | null> {
  const db = await openCacheDb();
  if (!db) {
    return null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        db.close();
        const val = req.result as CachedBaselineRecord | undefined;
        if (val && val.bytes instanceof ArrayBuffer && val.bytes.byteLength > 0) {
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function idbPutBaseline(key: string, record: CachedBaselineRecord): Promise<void> {
  const db = await openCacheDb();
  if (!db) {
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record, key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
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
    activeBaselineIsCloudflare = false;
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
  markCloudflare: boolean,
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
    if (markCloudflare && baselineLoaded) {
      w.forge_mark_cloudflare_baseline();
    }
  } finally {
    if (ptr !== 0) {
      w.forge_dealloc(ptr, len);
    }
  }
  const wasmMs = Math.round(performance.now() - t0);
  return { ok: rc === 1, baselineLoaded, wasmMs, nodesBuffer, resultBuffer };
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Uint8Array | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ac.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBundledGzBytes(bundledGzUrl: string): Promise<Uint8Array> {
  const gzResp = await fetch(bundledGzUrl);
  if (!gzResp.ok) {
    throw new Error(`Failed to fetch openapi.baseline.json.gz (HTTP ${gzResp.status})`);
  }
  const contentEncoding = (gzResp.headers.get('content-encoding') ?? '').toLowerCase();
  if (contentEncoding.includes('gzip')) {
    return new Uint8Array(await gzResp.arrayBuffer());
  }
  const rawBytes = new Uint8Array(await gzResp.arrayBuffer());
  if (
    rawBytes.byteLength >= 2 &&
    rawBytes[0] === 0x1f &&
    rawBytes[1] === 0x8b &&
    typeof DecompressionStream !== 'undefined'
  ) {
    const stream = new Blob([rawBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return rawBytes;
}

let workerChain: Promise<void> = Promise.resolve();

function scheduleBackgroundRevalidation(liveUrl: string, cacheKey: string, timeoutMs: number): void {
  if (revalidatingInFlight || !liveUrl) {
    return;
  }
  revalidatingInFlight = true;
  void (async () => {
    try {
      const liveBytes = await fetchWithTimeout(liveUrl, timeoutMs);
      if (!liveBytes || liveBytes.byteLength === 0) {
        return;
      }
      const newHash = fastBytesHash(liveBytes);
      if (liveBytes.byteLength === cloudflareByteLen && newHash === cloudflareHash) {
        cloudflareLabel = 'Cloudflare api-schemas (live)';
        cloudflareSource = 'live';
        emitEvent({
          type: 'event',
          kind: 'cloudflareRevalidated',
          changed: false,
          label: cloudflareLabel,
        });
        return;
      }

      // Upstream api-schemas/main changed: refresh WASM if active, then persist to IndexedDB without copying.
      workerChain = workerChain.then(() => {
        let shouldPersist = true;
        try {
          if (wasm && activeBaselineIsCloudflare) {
            const loaded = runLoadBaselineInWasm(wasm, liveBytes, activePluginIdHint, 0, true);
            if (loaded.baselineLoaded) {
              cloudflareLabel = 'Cloudflare api-schemas (live)';
              cloudflareSource = 'live';
              cloudflareHash = newHash;
              cloudflareByteLen = liveBytes.byteLength;
              emitEvent(
                {
                  kind: 'cloudflareRevalidated',
                  changed: true,
                  ok: loaded.ok,
                  baselineLoaded: loaded.baselineLoaded,
                  label: cloudflareLabel,
                  wasmMs: loaded.wasmMs,
                  nodesBuffer: loaded.nodesBuffer,
                  resultBuffer: loaded.resultBuffer,
                },
                [loaded.nodesBuffer, loaded.resultBuffer],
              );
            } else {
              shouldPersist = false;
            }
          }
        } catch (err) {
          shouldPersist = false;
          resetWasmAfterTrap(err);
        }
        if (shouldPersist) {
          const savedBuf = (
            liveBytes.byteOffset === 0 && liveBytes.byteLength === liveBytes.buffer.byteLength
              ? liveBytes.buffer
              : liveBytes.slice().buffer
          ) as ArrayBuffer;
          void idbPutBaseline(cacheKey, {
            bytes: savedBuf,
            hash: newHash,
            savedAt: Date.now(),
          });
        }
      });
    } catch {
      // Offline or transient failure during background SWR check: keep cached snapshot silently.
    } finally {
      revalidatingInFlight = false;
    }
  })();
}

async function handleRequest(msg: WorkerRequest): Promise<{ payload: unknown; transfer: Transferable[] }> {
  switch (msg.type) {
    case 'init': {
      await ensureWasmInitialized(msg.wasmUrl, msg.wasmModule);
      return { payload: { ready: true }, transfer: [] };
    }

    case 'ensureCloudflareBaseline': {
      activePluginIdHint = msg.pluginId;

      // 1. Instant in-memory restore (SPA revisit or switching back from Standalone/Custom baseline)
      if (wasm) {
        const tRestore = performance.now();
        const restoredRc = wasm.forge_restore_cloudflare_baseline(msg.pluginId);
        if (restoredRc >= 0) {
          invalidateWorkerCustomCache();
          const wasmMs = Math.round(performance.now() - tRestore);
          const nodesBuffer = copyArenaSlice(wasm, wasm.forge_nodes_ptr(), wasm.forge_nodes_len());
          const resultBuffer = copyArenaSlice(wasm, wasm.forge_result_ptr(), wasm.forge_result_len());
          const baselineLoaded = restoredRc === 1 || hasBaselineLoadedFlag(resultBuffer);
          activeBaselineIsCloudflare = baselineLoaded;
          const customPayload = computeCustomPayloadForResult(wasm, resultBuffer, msg.customPlugin);
          return {
            payload: {
              ok: restoredRc === 1,
              baselineLoaded,
              source: cloudflareSource,
              label: cloudflareLabel,
              fetchMs: 0,
              wasmMs,
              nodesBuffer,
              resultBuffer,
              customPayload,
            },
            transfer: withOptionalCustomTransfer([nodesBuffer, resultBuffer], customPayload),
          };
        }
      }
      // 2. IndexedDB Stale-While-Revalidate fast path for instant repeat loads
      const cacheKey = msg.liveUrl ? `cf:${msg.liveUrl}` : '';
      if (cacheKey) {
        const tIdb = performance.now();
        const cached = await idbGetBaseline(cacheKey);
        if (cached) {
          emitEvent({
            type: 'event',
            kind: 'status',
            message: 'Indexing cached Cloudflare api-schemas baseline...',
          });
          const fetchMs = Math.round(performance.now() - tIdb);
          const cachedBytes = new Uint8Array(cached.bytes);
          const w = await requireWasmAsync();
          const loaded = runLoadBaselineInWasm(w, cachedBytes, msg.pluginId, fetchMs, true);
          if (loaded.baselineLoaded) {
            activeBaselineIsCloudflare = true;
            cloudflareLabel = 'Cloudflare api-schemas (cached)';
            cloudflareSource = 'cached';
            cloudflareHash = cached.hash;
            cloudflareByteLen = cachedBytes.byteLength;
            scheduleBackgroundRevalidation(msg.liveUrl, cacheKey, msg.timeoutMs);
            const customPayload = computeCustomPayloadForResult(w, loaded.resultBuffer, msg.customPlugin);
            return {
              payload: {
                ok: loaded.ok,
                baselineLoaded: true,
                source: 'cached',
                label: cloudflareLabel,
                fetchMs,
                wasmMs: loaded.wasmMs,
                nodesBuffer: loaded.nodesBuffer,
                resultBuffer: loaded.resultBuffer,
                customPayload,
              },
              transfer: withOptionalCustomTransfer([loaded.nodesBuffer, loaded.resultBuffer], customPayload),
            };
          }
        }
      }

      // 3. Primary live fetch from cloudflare/api-schemas/main/openapi.json
      if (msg.liveUrl) {
        emitEvent({
          type: 'event',
          kind: 'status',
          message: 'Fetching latest Cloudflare api-schemas baseline (main)...',
        });
        const tLive = performance.now();
        try {
          const liveBytes = await fetchWithTimeout(msg.liveUrl, msg.timeoutMs);
          if (liveBytes && liveBytes.byteLength > 0) {
            const fetchMs = Math.round(performance.now() - tLive);
            const hash = fastBytesHash(liveBytes);
            const w = await requireWasmAsync();
            const loaded = runLoadBaselineInWasm(w, liveBytes, msg.pluginId, fetchMs, true);
            if (loaded.baselineLoaded) {
              activeBaselineIsCloudflare = true;
              cloudflareLabel = 'Cloudflare api-schemas (live)';
              cloudflareSource = 'live';
              cloudflareHash = hash;
              cloudflareByteLen = liveBytes.byteLength;
              if (cacheKey) {
                const savedBuf = (
                  liveBytes.byteOffset === 0 && liveBytes.byteLength === liveBytes.buffer.byteLength
                    ? liveBytes.buffer
                    : liveBytes.slice().buffer
                ) as ArrayBuffer;
                void idbPutBaseline(cacheKey, {
                  bytes: savedBuf,
                  hash,
                  savedAt: Date.now(),
                });
              }
              const customPayload = computeCustomPayloadForResult(w, loaded.resultBuffer, msg.customPlugin);
              return {
                payload: {
                  ok: loaded.ok,
                  baselineLoaded: true,
                  source: 'live',
                  label: cloudflareLabel,
                  fetchMs,
                  wasmMs: loaded.wasmMs,
                  nodesBuffer: loaded.nodesBuffer,
                  resultBuffer: loaded.resultBuffer,
                  customPayload,
                },
                transfer: withOptionalCustomTransfer([loaded.nodesBuffer, loaded.resultBuffer], customPayload),
              };
            }
            emitEvent({
              type: 'event',
              kind: 'warn',
              message:
                '[forge-playground] Live Cloudflare api-schemas baseline failed to parse; falling back to bundled snapshot.',
            });
          }
        } catch (err) {
          emitEvent({
            type: 'event',
            kind: 'warn',
            message:
              '[forge-playground] Could not fetch live Cloudflare api-schemas baseline; falling back to bundled snapshot.',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 4. Automatic build-time fallback (`openapi.baseline.json.gz`)
      emitEvent({
        type: 'event',
        kind: 'status',
        message: 'Loading bundled Cloudflare api-schemas baseline (openapi.baseline.json.gz)...',
      });
      const tBundled = performance.now();
      const bundledBytes = await fetchBundledGzBytes(msg.bundledGzUrl);
      const fetchMs = Math.round(performance.now() - tBundled);
      const w = await requireWasmAsync();
      const loaded = runLoadBaselineInWasm(w, bundledBytes, msg.pluginId, fetchMs, true);
      activeBaselineIsCloudflare = loaded.baselineLoaded;
      cloudflareLabel = msg.liveUrl ? 'Cloudflare api-schemas (bundled)' : 'Cloudflare api-schemas Baseline';
      cloudflareSource = 'bundled';
      const customPayload = computeCustomPayloadForResult(w, loaded.resultBuffer, msg.customPlugin);
      return {
        payload: {
          ok: loaded.ok,
          baselineLoaded: loaded.baselineLoaded,
          source: 'bundled',
          label: cloudflareLabel,
          fetchMs,
          wasmMs: loaded.wasmMs,
          nodesBuffer: loaded.nodesBuffer,
          resultBuffer: loaded.resultBuffer,
          customPayload,
        },
        transfer: withOptionalCustomTransfer([loaded.nodesBuffer, loaded.resultBuffer], customPayload),
      };
    }

    case 'loadBaseline': {
      const w = await requireWasmAsync();
      activePluginIdHint = msg.pluginId;
      const specBytes = new Uint8Array(msg.specBuffer);
      const loaded = runLoadBaselineInWasm(w, specBytes, msg.pluginId, msg.parseMs, msg.isCloudflare);
      activeBaselineIsCloudflare = msg.isCloudflare && loaded.baselineLoaded;
      if (msg.isCloudflare && msg.label) {
        cloudflareLabel = msg.label;
      }
      const customPayload = computeCustomPayloadForResult(w, loaded.resultBuffer, msg.customPlugin);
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
      activePluginIdHint = msg.pluginId;
      activeBaselineIsCloudflare = false;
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
      activePluginIdHint = msg.pluginId;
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
        customPayload = computeCustomPayloadForResult(w, resultBuffer, msg.customPlugin);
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
