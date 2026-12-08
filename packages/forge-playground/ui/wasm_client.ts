// Main-thread client for `wasm_worker.ts`.
//
// Keeps a warm singleton Worker across Astro View Transitions, streams WASM compilation
// off-thread, transfers arena `ArrayBuffer`s with zero copy, and coalesces rapid patch/tab
// requests while the Worker is busy so keystrokes never queue up stale work.

import type { SerializedCustomPluginPayload, WorkerCustomPluginSpec } from './arena.ts';
import { resolvePlaygroundAssetUrl } from './ts_scratchpad.ts';
import type { WorkerEventMessage, WorkerRequest, WorkerResponseMessage } from './wasm_worker.ts';

export interface LoadBaselineResponse {
  ok: boolean;
  baselineLoaded: boolean;
  wasmMs: number;
  nodesBuffer: ArrayBuffer;
  resultBuffer: ArrayBuffer;
  customPayload?: SerializedCustomPluginPayload | undefined;
}
export interface ClearBaselineResponse {
  ok: boolean;
  nodesBuffer: ArrayBuffer;
  resultBuffer: ArrayBuffer;
}

export interface RunPatchResponse {
  superseded?: false;
  ok: boolean;
  elapsedMs: number;
  resultBuffer: ArrayBuffer;
  counterpartJson: string | null;
  customPayload?: SerializedCustomPluginPayload | undefined;
}

export type CoalescedRunPatchResult = RunPatchResponse | { superseded: true };

export interface LoadWasmPluginResponse {
  wasmPluginId: string;
  fileName: string;
  byteLength: number;
  coreModuleCount: number;
  transpileMs: number;
  exports: string[];
}

interface PendingCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
}

interface QueuedPatch {
  patchJson: string;
  targetHint: string;
  pluginId: number;
  customPlugin?: WorkerCustomPluginSpec | undefined;
  resolve: (val: CoalescedRunPatchResult) => void;
  reject: (err: Error) => void;
}

let compiledWasmModulePromise: Promise<WebAssembly.Module | null> | null = null;

function getCompiledWasmModule(wasmUrl: string): Promise<WebAssembly.Module | null> {
  if (!compiledWasmModulePromise) {
    compiledWasmModulePromise = (async () => {
      const resp = await fetch(wasmUrl, { mode: 'cors', credentials: 'same-origin' });
      if (!resp.ok) {
        return null;
      }
      if (typeof WebAssembly.compileStreaming === 'function') {
        try {
          return await WebAssembly.compileStreaming(resp);
        } catch {
          const fallbackResp = await fetch(wasmUrl, { mode: 'cors', credentials: 'same-origin' });
          if (!fallbackResp.ok) {
            return null;
          }
          return await WebAssembly.compile(await fallbackResp.arrayBuffer());
        }
      }
      return await WebAssembly.compile(await resp.arrayBuffer());
    })().catch(() => {
      compiledWasmModulePromise = null;
      return null;
    });
  }
  return compiledWasmModulePromise;
}

export class WasmWorkerClient {
  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private inFlight = 0;
  private pending = new Map<number, PendingCall>();
  private coalescedPatch: QueuedPatch | null = null;
  private eventHandler: ((ev: WorkerEventMessage) => void) | null = null;

  setEventHandler(handler: ((ev: WorkerEventMessage) => void) | null): void {
    this.eventHandler = handler;
  }

  ensureReady(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.bootWorker().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private ensureWorkerBooted(): void {
    if (this.worker) {
      return;
    }
    void this.ensureReady();
  }

  private async bootWorker(): Promise<void> {
    const workerUrl = new URL(resolvePlaygroundAssetUrl('wasm-worker.js'), window.location.href);
    const wasmUrl = new URL(resolvePlaygroundAssetUrl('forge_web_wasm.wasm'), window.location.href).href;
    const modulePromise = getCompiledWasmModule(wasmUrl);
    const worker = new Worker(workerUrl.href);
    worker.onmessage = (ev: MessageEvent<WorkerResponseMessage | WorkerEventMessage>) => {
      const data = ev.data;
      if (data && 'type' in data && data.type === 'event') {
        this.eventHandler?.(data);
        return;
      }
      const reply = data as WorkerResponseMessage;
      const entry = this.pending.get(reply.id);
      if (!entry) {
        return;
      }
      this.pending.delete(reply.id);
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (reply.ok) {
        entry.resolve(reply.result);
      } else {
        entry.reject(new Error(reply.error));
      }
      this.flushCoalescedPatch();
    };
    worker.onerror = (ev) => {
      const err = new Error(ev.message || 'Forge WASM Web Worker crashed');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
      this.inFlight = 0;
      if (this.coalescedPatch) {
        this.coalescedPatch.reject(err);
        this.coalescedPatch = null;
      }
      this.worker = null;
      this.initPromise = null;
    };
    this.worker = worker;
    const wasmModule = await modulePromise;
    try {
      await this.sendRaw<{ ready: boolean }>({
        id: this.nextId++,
        type: 'init',
        wasmUrl,
        wasmModule,
      });
    } catch {
      await this.sendRaw<{ ready: boolean }>({
        id: this.nextId++,
        type: 'init',
        wasmUrl,
        wasmModule: null,
      });
    }
  }

  private sendRaw<T>(msg: WorkerRequest, transfer?: Transferable[]): Promise<T> {
    const worker = this.worker;
    if (!worker) {
      return Promise.reject(new Error('Forge WASM worker not started'));
    }
    this.inFlight++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(msg.id, {
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(msg, transfer);
        } else {
          worker.postMessage(msg);
        }
      } catch (err) {
        this.pending.delete(msg.id);
        this.inFlight = Math.max(0, this.inFlight - 1);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private flushCoalescedPatch(): void {
    if (this.inFlight > 0 || !this.coalescedPatch || !this.worker) {
      return;
    }
    const next = this.coalescedPatch;
    this.coalescedPatch = null;
    this.sendRaw<RunPatchResponse>({
      id: this.nextId++,
      type: 'runPatch',
      patchJson: next.patchJson,
      targetHint: next.targetHint,
      pluginId: next.pluginId,
      customPlugin: next.customPlugin,
    }).then(next.resolve, next.reject);
  }

  cancelQueuedPatch(): void {
    if (this.coalescedPatch) {
      const prev = this.coalescedPatch;
      this.coalescedPatch = null;
      prev.resolve({ superseded: true });
    }
  }

  async loadBaseline(opts: {
    specBytes: Uint8Array;
    ownBuffer?: boolean | undefined;
    pluginId: number;
    parseMs: number;
    customPlugin?: WorkerCustomPluginSpec | undefined;
  }): Promise<LoadBaselineResponse> {
    this.ensureWorkerBooted();
    this.cancelQueuedPatch();
    const canTransferDirectly =
      Boolean(opts.ownBuffer) &&
      opts.specBytes.byteOffset === 0 &&
      opts.specBytes.byteLength === opts.specBytes.buffer.byteLength;
    const specBuffer = canTransferDirectly
      ? (opts.specBytes.buffer as ArrayBuffer)
      : (opts.specBytes.slice().buffer as ArrayBuffer);
    return this.sendRaw<LoadBaselineResponse>(
      {
        id: this.nextId++,
        type: 'loadBaseline',
        specBuffer,
        pluginId: opts.pluginId,
        parseMs: opts.parseMs,
        customPlugin: opts.customPlugin,
      },
      [specBuffer],
    );
  }

  async clearBaseline(pluginId: number): Promise<ClearBaselineResponse> {
    this.ensureWorkerBooted();
    this.cancelQueuedPatch();
    return this.sendRaw<ClearBaselineResponse>({
      id: this.nextId++,
      type: 'clearBaseline',
      pluginId,
    });
  }

  async runPatch(opts: {
    patchJson: string;
    targetHint: string;
    pluginId: number;
    customPlugin?: WorkerCustomPluginSpec | undefined;
    coalesce?: boolean;
  }): Promise<CoalescedRunPatchResult> {
    this.ensureWorkerBooted();
    if (opts.coalesce && this.inFlight > 0) {
      if (this.coalescedPatch) {
        this.coalescedPatch.resolve({ superseded: true });
      }
      return new Promise<CoalescedRunPatchResult>((resolve, reject) => {
        this.coalescedPatch = {
          patchJson: opts.patchJson,
          targetHint: opts.targetHint,
          pluginId: opts.pluginId,
          customPlugin: opts.customPlugin,
          resolve,
          reject,
        };
      });
    }
    return this.sendRaw<RunPatchResponse>({
      id: this.nextId++,
      type: 'runPatch',
      patchJson: opts.patchJson,
      targetHint: opts.targetHint,
      pluginId: opts.pluginId,
      customPlugin: opts.customPlugin,
    });
  }

  async extractNode(key: string): Promise<string | null> {
    this.ensureWorkerBooted();
    const res = await this.sendRaw<{ text: string | null }>({
      id: this.nextId++,
      type: 'extractNode',
      key,
    });
    return res.text;
  }

  async loadWasmPlugin(opts: {
    wasmPluginId: string;
    wasmBytes: Uint8Array;
    fileName: string;
    ownBuffer?: boolean | undefined;
  }): Promise<LoadWasmPluginResponse> {
    this.ensureWorkerBooted();
    this.cancelQueuedPatch();
    const canTransferDirectly =
      Boolean(opts.ownBuffer) &&
      opts.wasmBytes.byteOffset === 0 &&
      opts.wasmBytes.byteLength === opts.wasmBytes.buffer.byteLength;
    const wasmBuffer = canTransferDirectly
      ? (opts.wasmBytes.buffer as ArrayBuffer)
      : (opts.wasmBytes.slice().buffer as ArrayBuffer);
    const transpilerUrl = new URL(resolvePlaygroundAssetUrl('wasm-plugin-transpiler.js'), window.location.href).href;
    return this.sendRaw<LoadWasmPluginResponse>(
      {
        id: this.nextId++,
        type: 'loadWasmPlugin',
        wasmPluginId: opts.wasmPluginId,
        wasmBytes: wasmBuffer,
        fileName: opts.fileName,
        transpilerUrl,
      },
      [wasmBuffer],
    );
  }

  async unloadWasmPlugin(wasmPluginId?: string): Promise<void> {
    this.ensureWorkerBooted();
    this.cancelQueuedPatch();
    await this.sendRaw<{ unloaded: boolean }>({
      id: this.nextId++,
      type: 'unloadWasmPlugin',
      wasmPluginId,
    });
  }

  terminate(): void {
    this.cancelQueuedPatch();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.initPromise = null;
    this.inFlight = 0;
    const err = new Error('Forge WASM Web Worker terminated');
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
    if (sharedWorkerClient === this) {
      sharedWorkerClient = null;
    }
  }
}

let sharedWorkerClient: WasmWorkerClient | null = null;

export function getSharedWasmWorkerClient(): WasmWorkerClient {
  if (!sharedWorkerClient) {
    sharedWorkerClient = new WasmWorkerClient();
  }
  return sharedWorkerClient;
}
