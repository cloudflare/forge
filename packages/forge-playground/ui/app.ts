// Forge Web Playground -- Main UI Application
//
// Connects the zero-copy `wasm32-unknown-unknown` WASM engine (`forge_web_wasm.wasm`)
// to the interactive Replacement Node / Service Bundle Patcher, Full-Picture Conflict
// Diagnostics Panel, Live Custom TS Plugin Editor, and Unified/Split SDK Diff Viewer.

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  applyCustomPluginPayload,
  type BaselineCatalog,
  type BaselineNodeItem,
  type PlaygroundDiagnostic,
  type PlaygroundFileEntry,
  type PlaygroundResult,
  type PretranspiledCustomPlugin,
  prepareCustomPluginForWorker,
  readBaselineCatalog,
  readResultArena,
  type SerializedCustomPluginPayload,
} from './arena.ts';
import { computeUnifiedDiff, toSplitDiffRows } from './diff.ts';
import { CUSTOM_PLUGIN_PRESETS, PATCH_SCENARIOS } from './presets.ts';
import {
  buildSampleCommandString,
  type CliCompletionItem,
  type CliEvalResult,
  CliSandboxService,
  renderGroupHelpText,
  tokenizeCommandLine,
} from './cli_sandbox.ts';
import { decodeShareHash, encodeShareHash, formatGitHubMarkdown, hasShareHash, type ShareableState } from './share.ts';
import {
  buildDefaultScratchpadCode,
  highlightCodeLine,
  type LazySdkFileEntry,
  loadTypeScriptCompiler,
  resolvePlaygroundAssetUrl,
  type TsCompletionItem,
  type TsScratchpadContext,
  TsScratchpadService,
} from './ts_scratchpad.ts';
import { type CoalescedRunPatchResult, getSharedWasmWorkerClient, type WasmWorkerClient } from './wasm_client.ts';
import type { WorkerEventMessage } from './wasm_worker.ts';
const PLUGIN_CUSTOM_JS = 3;
const PLUGIN_CF_CLI = 4;

const STANDALONE_STARTER_SPEC = JSON.stringify(
  {
    openapi: '3.0.3',
    info: {
      title: 'Example Petstore API',
      version: '1.0.0',
    },
    servers: [{ url: 'https://api.example.com/v1' }],
    paths: {
      '/pets': {
        get: {
          operationId: 'pets_list',
          'x-forge-group-name': ['pets'],
          'x-forge-method-name': 'list',
          parameters: [
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum number of pets to return',
              schema: { type: 'integer' },
            },
          ],
          responses: {
            '200': {
              description: 'A list of pets',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/Pet' },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Pet: {
          type: 'object',
          required: ['id', 'name'],
          properties: {
            id: { type: 'string', description: 'Unique pet identifier' },
            name: { type: 'string', description: 'Display name of the pet' },
            status: {
              type: 'string',
              enum: ['available', 'pending', 'adopted'],
              description: 'Adoption status',
            },
          },
        },
      },
    },
  },
  null,
  2,
);

declare const __PLAYGROUND_LIVE_BASELINE_URL__: string;
const LIVE_CLOUDFLARE_BASELINE_URL =
  typeof __PLAYGROUND_LIVE_BASELINE_URL__ === 'string' ? __PLAYGROUND_LIVE_BASELINE_URL__ : '';
const LIVE_BASELINE_TIMEOUT_MS = 10_000;

const utf8Encoder = new TextEncoder();
class PlaygroundApp {
  private lifecycleAbort = new AbortController();
  private wasmWorker: WasmWorkerClient = getSharedWasmWorkerClient();
  private patchRunSeq = 0;
  private lastCounterpartJson: string | null = null;
  private catalog: BaselineCatalog | null = null;
  private cachedPreparedCustomPlugin: {
    code: string;
    usedTs: boolean;
    prepared: PretranspiledCustomPlugin;
  } | null = null;
  private patchGutterCachedCount = -1;
  private patchGutterMarkedKey = '';
  private patchBackdropCachedKey = '';
  private fileTreeVisibleLimit = 300;
  private fileTreeLastContextKey = '';
  private viewerLastFilePath: string | null = null;
  private virtualViewerState: {
    tableClass: string;
    colCount: number;
    totalRows: number;
    renderedStart: number;
    renderedEnd: number;
    renderRowHtml: (idx: number) => string;
    findLineIndex: (needle: string, changedOnly: boolean) => number;
  } | null = null;
  private asyncLoadSeq = 0;
  private nodeExtractSeq = 0;
  private activePluginId = PLUGIN_CF_CLI;
  private baselineMode: 'cloudflare' | 'none' | 'inline' | string = 'cloudflare';
  private customBaselineJson = '';
  private baselineLabel = 'Cloudflare api-schemas Baseline';
  private patchJson = '';
  private targetHint = '';
  private customPluginCode = CUSTOM_PLUGIN_PRESETS[0]!.code;
  private currentResult: PlaygroundResult | null = null;
  private selectedFilePath: string | null = null;
  private viewMode: 'unified' | 'split' | 'after' | 'before' | 'try-ts' | 'try-cli' = 'unified';
  private autoSwitchedToAfter = false;
  private fullContextDiff = false;
  private fullWidthDiff = false;
  private expandedDiffRanges: Array<[number, number]> = [];
  private openApiChangedLines = new Set<number>();
  private openApiErrorLines = new Set<number>();
  private openApiChangeCursor = 0;
  private openApiPulseLine = 0;
  private lastAutoScrolledPatchHash = '';
  private patchAcItems: Array<{ insert: string; label: string; kind: string; detail: string; isRef: boolean }> = [];
  private patchAcIndex = 0;
  private tsScratchpad: TsScratchpadService | null = null;
  private tsScratchpadGroupKey = '';
  private tsScratchpadLastAutoCode = '';
  private tsScratchpadDebounce: number | undefined;
  private cliSandbox = new CliSandboxService();
  private viewerScrollRaf = 0;
  private previousPatchState: { patchJson: string; targetHint: string } | null = null;
  private changedFilesOnly = false;
  private fileFilterQuery = '';
  private nodeModalFilterKind: 'all' | 'group' | 'path' | 'schema' = 'all';
  private nodeModalQuery = '';
  private patchDebounceTimer: number | undefined;
  private editorSchemaNames: string[] = [];
  destroy(): void {
    this.asyncLoadSeq++;
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    if (this.patchDebounceTimer !== undefined) {
      clearTimeout(this.patchDebounceTimer);
    }
    if (this.tsScratchpadDebounce !== undefined) {
      clearTimeout(this.tsScratchpadDebounce);
    }
    if (this.viewerScrollRaf) {
      cancelAnimationFrame(this.viewerScrollRaf);
    }
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    this.tsScratchpad?.dispose();
    this.tsScratchpad = null;
    this.wasmWorker.setEventHandler(null);
    this.wasmWorker.cancelQueuedPatch();
    this.wasmWorker.terminate();
    this.lifecycleAbort.abort();
  }

  private handleWorkerEvent(ev: WorkerEventMessage): void {
    if (this.lifecycleAbort.signal.aborted) {
      return;
    }
    if (ev.kind === 'status') {
      this.setStatus(ev.message, true);
      return;
    }
    if (ev.kind === 'warn') {
      if (ev.detail !== undefined) {
        console.warn(ev.message, ev.detail);
      } else {
        console.warn(ev.message);
      }
      return;
    }
    if (ev.kind === 'cloudflareRevalidated') {
      if (this.baselineMode !== 'cloudflare') {
        return;
      }
      this.baselineLabel = ev.label;
      if (!ev.changed || !ev.baselineLoaded) {
        this.updateBaselineHeaderBadge();
        return;
      }
      void (async () => {
        const runPluginId = this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId;
        await this.applyLoadedBaselineBuffers(ev.nodesBuffer, ev.resultBuffer, ev.wasmMs, runPluginId);
        if (
          (this.patchJson.trim() || this.activePluginId === PLUGIN_CUSTOM_JS) &&
          !this.lifecycleAbort.signal.aborted
        ) {
          await this.runCurrentPatchAsync(true);
        }
      })();
    }
  }

  private updateCliSandboxForResult(result: PlaygroundResult): void {
    if (result.okForge) {
      if (result.pluginId === PLUGIN_CF_CLI || result.pluginId === PLUGIN_CUSTOM_JS) {
        this.cliSandbox.updateFromArena(result.view);
      }
    } else if (!result.baselineLoaded) {
      this.cliSandbox.clearModel();
    }
  }

  async init(): Promise<void> {
    this.bindDomEvents();
    this.wasmWorker.setEventHandler((ev) => this.handleWorkerEvent(ev));
    // Start WASM streaming compilation in the background Worker immediately at t=0
    // so it overlaps with URL hash decoding and IndexedDB/network baseline fetching.
    void this.wasmWorker.ensureReady().catch(() => undefined);
    this.setStatus('Loading Forge WASM engine...', true);

    try {
      const hasEmbeddedMarker = Boolean(
        (window as unknown as { __FORGE_INITIAL_STATE__?: unknown }).__FORGE_INITIAL_STATE__ ||
        document.querySelector('meta[name="forge-embedded-state"]'),
      );
      document.querySelector('.forge-playground-root')?.classList.toggle('embedded-preview', hasEmbeddedMarker);

      const urlParams = new URLSearchParams(window.location.search);
      const urlBaselineParam = urlParams.get('baseline');
      const hasUrlOverride = Boolean(urlParams.get('url') || urlParams.get('before') || urlParams.get('after'));
      const hadShareHash = hasShareHash(window.location.hash);
      const decodedHashState = await decodeShareHash(window.location.hash);
      if (hadShareHash && !decodedHashState) {
        this.showToast('Could not load shared state from URL hash (link may be truncated or corrupted)', true);
      }
      const initialHashState = decodedHashState ?? (!hasUrlOverride ? await this.resolveEmbeddedInitialState() : null);
      if (this.lifecycleAbort.signal.aborted) {
        return;
      }

      if (initialHashState) {
        this.applyShareableState(initialHashState, urlBaselineParam);
      } else if (urlBaselineParam) {
        this.baselineMode = urlBaselineParam === 'none' ? 'none' : urlBaselineParam;
        this.syncBaselineSelectUi();
      }

      if (this.activePluginId === PLUGIN_CUSTOM_JS) {
        await loadTypeScriptCompiler().catch(() => undefined);
      }

      await this.loadConfiguredBaseline(this.shouldApplyQueryUrlParams(initialHashState), Boolean(initialHashState?.j));
    } catch (err) {
      this.setStatus(`Initialization error: ${err instanceof Error ? err.message : String(err)}`, false, true);
      this.updateBaselineHeaderBadge();
    }
  }

  private clearUndoState(): void {
    this.previousPatchState = null;
    document.getElementById('btn-undo-load')?.classList.add('hidden');
  }

  private applyShareableState(state: ShareableState, urlBaselineFallback?: string | null): void {
    this.nodeExtractSeq++;
    this.clearUndoState();
    this.activePluginId = state.p !== undefined ? state.p : state.v === 'try-ts' ? PLUGIN_CF_CLI : 3;
    const fallbackBaseline =
      urlBaselineFallback === 'none'
        ? 'none'
        : urlBaselineFallback && urlBaselineFallback.length > 0
          ? urlBaselineFallback
          : 'cloudflare';
    this.baselineMode = state.b ?? fallbackBaseline;
    this.customBaselineJson = state.bj ?? '';
    this.patchJson = state.j ?? '';
    this.targetHint = state.h ?? '';
    this.selectedFilePath = state.f ?? null;
    this.viewMode = state.v ?? 'unified';
    this.autoSwitchedToAfter = false;
    this.changedFilesOnly = state.d ?? false;
    this.normalizeViewModeForPlugin();
    this.syncInputsFromState();
  }

  private async resolveEmbeddedInitialState(): Promise<ShareableState | null> {
    const winState = (window as unknown as { __FORGE_INITIAL_STATE__?: Record<string, unknown> })
      .__FORGE_INITIAL_STATE__;
    let raw: Record<string, unknown> | null = winState && typeof winState === 'object' ? winState : null;
    if (!raw && document.querySelector('meta[name="forge-embedded-state"]')) {
      try {
        const resp = await fetch(resolvePlaygroundAssetUrl('embedded-state.json'));
        if (resp.ok) {
          const parsed = (await resp.json()) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            raw = parsed as Record<string, unknown>;
          }
        }
      } catch {
        return null;
      }
    }
    if (!raw) {
      return null;
    }
    const patchVal = raw.patchJson ?? raw.j;
    const patchJson =
      typeof patchVal === 'string'
        ? patchVal
        : patchVal && typeof patchVal === 'object'
          ? JSON.stringify(patchVal, null, 2)
          : '';
    if (!patchJson.trim()) {
      return null;
    }
    const hintVal = raw.hint ?? raw.h;
    return {
      p: typeof raw.p === 'number' ? raw.p : PLUGIN_CF_CLI,
      b: typeof raw.b === 'string' ? raw.b : undefined,
      bj: typeof raw.bj === 'string' ? raw.bj : undefined,
      j: patchJson,
      h: typeof hintVal === 'string' ? hintVal : '',
      f: typeof raw.f === 'string' ? raw.f : undefined,
      v:
        raw.v === 'unified' ||
        raw.v === 'split' ||
        raw.v === 'after' ||
        raw.v === 'before' ||
        raw.v === 'try-ts' ||
        raw.v === 'try-cli'
          ? raw.v
          : 'unified',
      d: typeof raw.d === 'boolean' ? raw.d : true,
      cmd: typeof raw.cmd === 'string' ? raw.cmd : undefined,
    };
  }

  private extractSpecTitle(doc: Record<string, unknown>): string {
    const infoObj = typeof doc.info === 'object' && doc.info !== null ? (doc.info as Record<string, unknown>) : null;
    return typeof infoObj?.title === 'string' && infoObj.title.trim() ? infoObj.title.trim() : '';
  }

  private isStandaloneOpenApiSpec(doc: Record<string, unknown>): boolean {
    const hasOpenApi = typeof doc.openapi === 'string' && doc.openapi.length > 0;
    const hasPaths = typeof doc.paths === 'object' && doc.paths !== null && !Array.isArray(doc.paths);
    const infoObj = typeof doc.info === 'object' && doc.info !== null ? (doc.info as Record<string, unknown>) : null;
    const hasPublicPrefix =
      typeof infoObj?.['x-public-prefix'] === 'string' || typeof doc['x-public-prefix'] === 'string';
    return hasOpenApi && hasPaths && !hasPublicPrefix;
  }

  private hasPatchDelta(patch: Record<string, unknown>): boolean {
    const infoObj =
      typeof patch.info === 'object' && patch.info !== null && !Array.isArray(patch.info)
        ? (patch.info as Record<string, unknown>)
        : undefined;
    return (
      Object.hasOwn(patch, 'paths') ||
      Object.hasOwn(patch, 'components') ||
      Object.hasOwn(patch, 'x-forge-commands') ||
      Object.hasOwn(patch, 'x-forge-delete-commands') ||
      Object.hasOwn(patch, 'x-forge-replace-paths') ||
      Object.hasOwn(patch, 'x-forge-delete-paths') ||
      Object.hasOwn(patch, 'x-forge-replace-schemas') ||
      Object.hasOwn(patch, 'x-forge-delete-schemas') ||
      (infoObj !== undefined && Object.keys(infoObj).some((k) => k !== 'x-public-prefix'))
    );
  }

  private async fetchAndLoadRemoteOrCloudflareBaseline(seq: number): Promise<boolean> {
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    if (this.baselineMode !== 'cloudflare') {
      this.setStatus(`Loading custom baseline (${this.baselineMode})...`, true);
      const t0 = performance.now();
      this.baselineLabel = `Custom Baseline (${this.baselineMode})`;
      const resp = await fetch(this.baselineMode, { signal: this.lifecycleAbort.signal });
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (!resp.ok) {
        throw new Error(`Could not fetch baseline from ${this.baselineMode} (${resp.status})`);
      }
      const text = await resp.text();
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      const parsed = this.parseJsonOrYamlObject(text);
      const specBytes = utf8Encoder.encode(JSON.stringify(parsed));
      const title = this.extractSpecTitle(parsed);
      this.baselineLabel = title ? `Custom Baseline (${title})` : `Custom Baseline (${this.baselineMode})`;
      const fetchMs = Math.round(performance.now() - t0);
      return this.loadBaselineBytes(specBytes, fetchMs, true, seq);
    }
    const runPluginId = this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId;
    const customPlugin = runPluginId === PLUGIN_CUSTOM_JS ? this.getPreparedCustomPlugin() : undefined;
    const bundledGzUrl = new URL(resolvePlaygroundAssetUrl('openapi.baseline.json.gz'), window.location.href).href;
    const res = await this.wasmWorker.ensureCloudflareBaseline({
      pluginId: runPluginId,
      liveUrl: LIVE_CLOUDFLARE_BASELINE_URL,
      bundledGzUrl,
      timeoutMs: LIVE_BASELINE_TIMEOUT_MS,
      customPlugin,
    });
    if (this.lifecycleAbort.signal.aborted || seq !== this.asyncLoadSeq) {
      return false;
    }
    this.baselineLabel = res.label;
    await this.applyLoadedBaselineBuffers(
      res.nodesBuffer,
      res.resultBuffer,
      res.wasmMs,
      runPluginId,
      res.customPayload,
    );
    return seq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted && res.baselineLoaded;
  }

  private shouldApplyQueryUrlParams(state: ShareableState | null): boolean {
    if (!state) {
      return true;
    }
    const urlParams = new URLSearchParams(window.location.search);
    const hasBeforeAfter = Boolean(urlParams.get('before') && (urlParams.get('after') ?? urlParams.get('url')));
    if (hasBeforeAfter && state.b === 'inline' && !state.bj) {
      return true;
    }
    if (state.j || state.bj) {
      return false;
    }
    return Boolean(hasBeforeAfter || urlParams.get('after') || urlParams.get('url'));
  }

  private async loadConfiguredBaseline(
    applyQueryUrlParams = false,
    preserveStatePatch = false,
    existingSeq?: number,
  ): Promise<boolean> {
    const seq = existingSeq ?? ++this.asyncLoadSeq;
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    const urlParams = new URLSearchParams(window.location.search);
    const beforeParam = urlParams.get('before');
    const afterParam = urlParams.get('after') ?? urlParams.get('url');
    const explicitBaselineParam = urlParams.get('baseline');
    // When ?url= or ?before=&after= is passed without an explicit ?baseline= (or with ?baseline=inline
    // and no embedded customBaselineJson), inspect the target spec(s) first so standalone/train OpenAPI
    // specs never download the 13.7 MB Cloudflare openapi.baseline.json.gz bundle.
    if (
      applyQueryUrlParams &&
      (!explicitBaselineParam || (explicitBaselineParam === 'inline' && !this.customBaselineJson)) &&
      (beforeParam || afterParam)
    ) {
      const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
      if (urlInput && afterParam) {
        urlInput.value = afterParam;
      }
      if (beforeParam && afterParam) {
        return this.loadBeforeAndAfterFromUrls(beforeParam, afterParam, preserveStatePatch);
      } else if (afterParam) {
        return this.loadFromUrl(afterParam, Boolean(this.cliSandbox.getCommandText()));
      }
      return false;
    }

    if (this.baselineMode === 'none') {
      this.baselineLabel = 'No Baseline (Standalone Spec)';
      const cleared = await this.clearBaselineInWasm(seq);
      if (!cleared || seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (applyQueryUrlParams && beforeParam && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadBeforeAndAfterFromUrls(beforeParam, afterParam, preserveStatePatch);
      } else if (applyQueryUrlParams && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadFromUrl(afterParam, Boolean(this.cliSandbox.getCommandText()));
      } else if (!this.patchJson.trim()) {
        this.patchJson = STANDALONE_STARTER_SPEC;
        this.targetHint = '';
        this.syncInputsFromState();
        await this.runCurrentPatchAsync(false);
      } else {
        await this.runCurrentPatchAsync(false);
      }
      return seq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted;
    } else if (this.baselineMode === 'inline' && this.customBaselineJson) {
      let inlineTitle = '';
      try {
        inlineTitle = this.extractSpecTitle(JSON.parse(this.customBaselineJson) as Record<string, unknown>);
      } catch {
        // Keep generic label when customBaselineJson is non-standard
      }
      this.baselineLabel = inlineTitle ? `Custom Baseline (${inlineTitle})` : 'Custom In-Memory Baseline';
      const loaded = await this.loadBaselineBytes(utf8Encoder.encode(this.customBaselineJson), 0, true, seq);
      if (!loaded || seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (this.patchJson.trim()) {
        await this.runCurrentPatchAsync(false);
      }
      return seq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted;
    } else {
      const ok = await this.fetchAndLoadRemoteOrCloudflareBaseline(seq);
      if (!ok || seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (applyQueryUrlParams && beforeParam && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadBeforeAndAfterFromUrls(beforeParam, afterParam, preserveStatePatch);
      } else if (applyQueryUrlParams && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadFromUrl(afterParam, Boolean(this.cliSandbox.getCommandText()));
      } else if (this.patchJson.trim()) {
        await this.runCurrentPatchAsync(false);
      }
      return seq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted;
    }
  }

  private async clearBaselineInWasm(expectedAsyncSeq?: number): Promise<boolean> {
    const seq = expectedAsyncSeq ?? ++this.asyncLoadSeq;
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    const res = await this.wasmWorker.clearBaseline(0);
    if (this.lifecycleAbort.signal.aborted || seq !== this.asyncLoadSeq) {
      return false;
    }
    this.catalog = readBaselineCatalog(res.nodesBuffer, 0, res.nodesBuffer.byteLength, true);
    this.lastCounterpartJson = null;
    this.cliSandbox.clearModel();
    this.updateBaselineHeaderBadge(0);
    this.setStatus('', false);
    return true;
  }

  private syncBaselineSelectUi(): void {
    const sel = document.getElementById('baseline-mode-select') as HTMLSelectElement | null;
    if (!sel) {
      return;
    }
    const inlineOpt = sel.querySelector<HTMLOptionElement>('option[value="inline"]');
    if (this.baselineMode === 'cloudflare' || this.baselineMode === 'none') {
      sel.value = this.baselineMode;
    } else if (this.baselineMode === 'inline') {
      if (inlineOpt) {
        inlineOpt.hidden = false;
      }
      sel.value = 'inline';
    } else {
      sel.value = 'custom-url';
    }
  }

  private parseJsonOrYamlObject(text: string): Record<string, unknown> {
    const trimmed = text.trim();
    const val: unknown = trimmed.startsWith('{') ? JSON.parse(trimmed) : parseYaml(trimmed);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error('Expected a JSON or YAML object at the document root');
    }
    return val as Record<string, unknown>;
  }

  private async loadBeforeAndAfterFromUrls(
    beforeUrl: string,
    afterUrl: string,
    preserveExistingPatch = false,
  ): Promise<boolean> {
    const seq = ++this.asyncLoadSeq;
    this.setStatus(`Fetching before (${beforeUrl}) and after (${afterUrl})...`, true);
    try {
      const [bResp, aResp] = await Promise.all([fetch(beforeUrl.trim()), fetch(afterUrl.trim())]);
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (!bResp.ok) {
        throw new Error(`Before URL HTTP ${bResp.status} ${bResp.statusText}`);
      }
      if (!aResp.ok) {
        throw new Error(`After URL HTTP ${aResp.status} ${aResp.statusText}`);
      }
      const [bText, aText] = await Promise.all([bResp.text(), aResp.text()]);
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      const beforeObj = this.parseJsonOrYamlObject(bText);
      const afterObj = this.parseJsonOrYamlObject(aText);
      const deltaRes = this.computeDeltaPatch(beforeObj, afterObj);
      const { patch: delta, budgetExceeded, infoFieldRemoved, unsupportedSectionChanged } = deltaRes;
      const explicitBaseline = new URLSearchParams(window.location.search).get('baseline');
      const useInlineBeforeBaseline =
        explicitBaseline === 'inline' ||
        (!explicitBaseline &&
          ((this.isStandaloneOpenApiSpec(beforeObj) && this.isStandaloneOpenApiSpec(afterObj)) ||
            budgetExceeded ||
            infoFieldRemoved ||
            unsupportedSectionChanged)) ||
        (preserveExistingPatch && this.baselineMode === 'inline' && !this.customBaselineJson);
      const hasDelta = !budgetExceeded && this.hasPatchDelta(delta);
      const isIdentical =
        !budgetExceeded &&
        !hasDelta &&
        !infoFieldRemoved &&
        !unsupportedSectionChanged &&
        JSON.stringify(this.canonicalizeJson(beforeObj)) === JSON.stringify(this.canonicalizeJson(afterObj));
      if (!preserveExistingPatch) {
        this.clearUndoState();
        const repSchemas = delta['x-forge-replace-schemas'] as Record<string, string> | undefined;
        const repPaths = delta['x-forge-replace-paths'] as Record<string, string> | undefined;
        const pfx = (delta.info as Record<string, unknown> | undefined)?.['x-public-prefix'];
        const hintParts: string[] = [];
        for (const [o, n] of Object.entries(repSchemas ?? {})) {
          const oldKey = typeof pfx === 'string' && pfx && !o.startsWith(`${pfx}_`) ? `${pfx}_${o}` : o;
          const newKey = typeof pfx === 'string' && pfx && !n.startsWith(`${pfx}_`) ? `${pfx}_${n}` : n;
          hintParts.push(`${oldKey}->${newKey}`);
        }
        for (const [o, n] of Object.entries(repPaths ?? {})) {
          hintParts.push(`${o}->${n}`);
        }
        const needsFullFallback = budgetExceeded || infoFieldRemoved || unsupportedSectionChanged;
        const fullFallback = this.attachServiceBundleDeleteDirectives(beforeObj, afterObj);
        if (needsFullFallback) {
          this.patchJson = JSON.stringify(useInlineBeforeBaseline ? afterObj : fullFallback, null, 2);
        } else if (hasDelta) {
          this.patchJson = JSON.stringify(delta, null, 2);
        } else if (isIdentical || !useInlineBeforeBaseline) {
          this.patchJson = '{}';
        } else {
          this.patchJson = JSON.stringify(afterObj, null, 2);
        }
        this.targetHint = hintParts.join('|');
      }
      if (useInlineBeforeBaseline) {
        this.baselineMode = 'inline';
        this.customBaselineJson = JSON.stringify(beforeObj);
        const title = this.extractSpecTitle(beforeObj);
        this.baselineLabel = title ? `Custom Baseline (${title})` : 'Custom In-Memory Baseline';
        this.syncBaselineSelectUi();
        this.syncInputsFromState();
        if (this.patchJson && this.viewMode === 'after' && this.autoSwitchedToAfter) {
          this.viewMode = 'unified';
          this.autoSwitchedToAfter = false;
        }
        const loaded = await this.loadBaselineBytes(utf8Encoder.encode(this.customBaselineJson), 0, true, seq);
        if (!loaded || seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
          return false;
        }
        if (this.patchJson) {
          await this.runCurrentPatchAsync(false);
        }
      } else {
        if (this.baselineMode === 'cloudflare' && !this.currentResult?.baselineLoaded) {
          const ok = await this.fetchAndLoadRemoteOrCloudflareBaseline(seq);
          if (!ok) {
            return false;
          }
        }
        this.syncInputsFromState();
        await this.runCurrentPatchAsync(false);
      }
      this.setStatus('', false);
      this.showToast(`Loaded Before vs After diff from ${afterUrl}`);
      return true;
    } catch (err) {
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      const msg = this.formatRemoteFetchError(err);
      this.setStatus(`Could not load Before/After URLs: ${msg}`, false, true);
      this.syncBaselineSelectUi();
      this.updateBaselineHeaderBadge();
      this.showToast(`Could not load Before/After URLs: ${msg}`, true);
      return false;
    }
  }
  private setOwnProp<T>(obj: Record<string, T>, key: string, value: T): void {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  private canonicalizeJson(val: unknown): unknown {
    if (Array.isArray(val)) {
      return val.map((item) => this.canonicalizeJson(item));
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(rec).sort()) {
        this.setOwnProp(out, k, this.canonicalizeJson(rec[k]));
      }
      return out;
    }
    return val;
  }

  private pathSignature(pathItem: unknown): string {
    if (!pathItem || typeof pathItem !== 'object' || Array.isArray(pathItem)) {
      return '';
    }
    const rec = pathItem as Record<string, unknown>;
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace', 'query', 'connect']) {
      const op = Object.hasOwn(rec, m) ? rec[m] : undefined;
      if (op && typeof op === 'object' && !Array.isArray(op)) {
        const opRec = op as Record<string, unknown>;
        if (typeof opRec.operationId === 'string' && opRec.operationId !== '') {
          return `id:${opRec.operationId}`;
        }
        const gRaw = opRec['x-forge-group-name'] ?? opRec['x-fern-sdk-group-name'];
        const g = Array.isArray(gRaw) ? gRaw.join('.') : typeof gRaw === 'string' ? gRaw : '';
        const mn = opRec['x-forge-method-name'] ?? opRec['x-fern-sdk-method-name'];
        if (g !== '' && typeof mn === 'string' && mn !== '') {
          return `gm:${m}:${g}.${mn}`;
        }
      }
    }
    return '';
  }

  private countReplacedLinesFromLines(
    a: readonly string[],
    b: readonly string[],
  ): { replaceDiff: number; separateDiff: number } {
    const MAX_LCS_LINES = 256;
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
        curr[j] = ai === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
      }
      [prev, curr] = [curr, prev];
      curr.fill(0);
    }
    const lcs = prev[m]!;
    return {
      replaceDiff: n - lcs + (m - lcs),
      separateDiff: n + m,
    };
  }

  private pairByMinimumDiff(
    deletedKeys: string[],
    addedKeys: string[],
    beforeMap: Record<string, unknown>,
    afterMap: Record<string, unknown>,
    signatureFn?: (val: unknown) => string,
  ): { replaceMap: Record<string, string>; remainingDeleted: string[] } {
    const MAX_LCS_LINES = 256;
    const MAX_RENAME_PAIR_COMPARISONS = 256;
    const replaceMap: Record<string, string> = {};
    if (deletedKeys.length === 0 || addedKeys.length === 0) {
      return { replaceMap, remainingDeleted: deletedKeys };
    }
    const usedOld = new Set<string>();
    const usedNew = new Set<string>();
    if (signatureFn) {
      const addedBySig = new Map<string, string[]>();
      for (const newK of addedKeys) {
        const sig = signatureFn(Object.hasOwn(afterMap, newK) ? afterMap[newK] : undefined);
        if (sig === '') {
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
        if (sig === '') {
          continue;
        }
        const newK = addedBySig.get(sig)?.shift();
        if (newK !== undefined) {
          this.setOwnProp(replaceMap, oldK, newK);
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
      const beforeLines = new Map<string, string[]>();
      for (const oldK of remDeleted) {
        const lines = JSON.stringify(this.canonicalizeJson(beforeMap[oldK]), null, 2).split('\n');
        if (lines.length <= MAX_LCS_LINES) {
          beforeLines.set(oldK, lines);
        }
      }
      const afterLines = new Map<string, string[]>();
      for (const newK of remAdded) {
        const lines = JSON.stringify(this.canonicalizeJson(afterMap[newK]), null, 2).split('\n');
        if (lines.length <= MAX_LCS_LINES) {
          afterLines.set(newK, lines);
        }
      }
      const candidates: Array<{ oldK: string; newK: string; score: number; replaceDiff: number }> = [];
      for (const [oldK, aLines] of beforeLines) {
        for (const [newK, bLines] of afterLines) {
          const separateDiff = aLines.length + bLines.length;
          if (4 * Math.min(aLines.length, bLines.length) < separateDiff) {
            continue;
          }
          const { replaceDiff } = this.countReplacedLinesFromLines(aLines, bLines);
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
          this.setOwnProp(replaceMap, c.oldK, c.newK);
        }
      }
    }
    const remainingDeleted = deletedKeys.filter((k) => !usedOld.has(k));
    return { replaceMap, remainingDeleted };
  }

  private collectDiscriminatorTarget(target: unknown, outSet: Set<string>): void {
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

  private static readonly OPENAPI_MAP_CONTAINER_KEYS = new Set([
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

  private isLiteralOpenApiValueKey(key: string, parentKey?: string): boolean {
    if (parentKey !== undefined && PlaygroundApp.OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) {
      return false;
    }
    if (parentKey === 'examples_item') {
      return key === 'value';
    }
    return key === 'const' || key === 'enum' || key === 'example' || key === 'default';
  }

  private nextParentKey(key: string, parentKey?: string): string | undefined {
    if (parentKey === 'examples') {
      return 'examples_item';
    }
    if (
      (parentKey !== undefined && PlaygroundApp.OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) ||
      parentKey === 'examples_item'
    ) {
      return undefined;
    }
    if (PlaygroundApp.OPENAPI_MAP_CONTAINER_KEYS.has(key)) {
      return key;
    }
    return undefined;
  }

  private collectSchemaRefs(node: unknown, outSet = new Set<string>(), parentKey?: string): Set<string> {
    if (!node || typeof node !== 'object') {
      return outSet;
    }
    if (Array.isArray(node)) {
      if (parentKey === 'examples') {
        return outSet;
      }
      for (const item of node) {
        this.collectSchemaRefs(item, outSet, undefined);
      }
      return outSet;
    }
    const rec = node as Record<string, unknown>;
    const ref = Object.hasOwn(rec, '$ref') ? rec.$ref : undefined;
    if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
      const rawName = ref.slice('#/components/schemas/'.length);
      outSet.add(rawName.replace(/~1/g, '/').replace(/~0/g, '~'));
    }
    const disc =
      (parentKey === undefined || !PlaygroundApp.OPENAPI_MAP_CONTAINER_KEYS.has(parentKey)) &&
      Object.hasOwn(rec, 'discriminator')
        ? rec.discriminator
        : undefined;
    const isDiscriminatorObj =
      Boolean(disc) &&
      typeof disc === 'object' &&
      !Array.isArray(disc) &&
      typeof (disc as Record<string, unknown>).propertyName === 'string';
    if (isDiscriminatorObj) {
      const discObj = disc as Record<string, unknown>;
      if (discObj.mapping && typeof discObj.mapping === 'object' && !Array.isArray(discObj.mapping)) {
        for (const target of Object.values(discObj.mapping as Record<string, unknown>)) {
          this.collectDiscriminatorTarget(target, outSet);
        }
      }
      this.collectDiscriminatorTarget(discObj.defaultMapping, outSet);
    }
    for (const [key, val] of Object.entries(rec)) {
      if ((isDiscriminatorObj && key === 'discriminator') || this.isLiteralOpenApiValueKey(key, parentKey)) {
        continue;
      }
      this.collectSchemaRefs(val, outSet, this.nextParentKey(key, parentKey));
    }
    return outSet;
  }

  private supportsRefSiblingMetadata(openapiVer: unknown): boolean {
    if (typeof openapiVer !== 'string') {
      return false;
    }
    const trimmed = openapiVer.trim();
    if (!trimmed.startsWith('3.')) {
      return false;
    }
    const minorStr = trimmed.slice(2).split('.')[0] ?? '';
    return /^[1-9]\d*$/.test(minorStr);
  }

  private inlineNonSchemaComponentRefs(
    val: unknown,
    components: Record<string, unknown>,
    budget: { nodes: number; maxNodes: number; exceeded: boolean; allowRefSiblingMeta: boolean },
    seen = new Set<string>(),
    parentKey?: string,
  ): unknown {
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
      const out: unknown[] = [];
      for (const item of val) {
        if (budget.exceeded) {
          return val;
        }
        out.push(this.inlineNonSchemaComponentRefs(item, components, budget, seen, undefined));
      }
      return out;
    }
    const rec = val as Record<string, unknown>;
    const ref = Object.hasOwn(rec, '$ref') ? rec.$ref : undefined;
    if (typeof ref === 'string') {
      const m = /^#\/components\/(parameters|responses|requestBodies|headers|pathItems)\/(.+)$/.exec(ref);
      if (m) {
        const [, section, rawName] = m;
        const name = rawName!.replace(/~1/g, '/').replace(/~0/g, '~');
        const secObj =
          section && Object.hasOwn(components, section)
            ? (components[section] as Record<string, unknown> | undefined)
            : undefined;
        const target = secObj && Object.hasOwn(secObj, name) ? secObj[name] : undefined;
        if (target !== undefined && !seen.has(ref)) {
          const nextSeen = new Set(seen);
          nextSeen.add(ref);
          const expanded = this.inlineNonSchemaComponentRefs(target, components, budget, nextSeen);
          if (budget.exceeded) {
            return val;
          }
          if (expanded && typeof expanded === 'object' && !Array.isArray(expanded)) {
            const merged: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(expanded as Record<string, unknown>)) {
              this.setOwnProp(merged, k, v);
            }
            if (budget.allowRefSiblingMeta) {
              for (const k of ['summary', 'description'] as const) {
                const siblingVal = Object.hasOwn(rec, k) ? rec[k] : undefined;
                if (typeof siblingVal === 'string') {
                  this.setOwnProp(merged, k, siblingVal);
                }
              }
            }
            return merged;
          }
          return expanded;
        }
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (budget.exceeded) {
        return val;
      }
      if (this.isLiteralOpenApiValueKey(k, parentKey)) {
        this.setOwnProp(out, k, v);
        continue;
      }
      this.setOwnProp(
        out,
        k,
        this.inlineNonSchemaComponentRefs(v, components, budget, seen, this.nextParentKey(k, parentKey)),
      );
    }
    return out;
  }

  private extractTwinSubpath(pathKey: string): string | null {
    const m = /^\/(?:accounts|zones)\/\{[^/{}]+\}\/(.+)$/.exec(pathKey);
    return m?.[1] ?? null;
  }

  private flattenCommandTree(cmds: unknown): Map<string, unknown> {
    const flat = new Map<string, unknown>();
    if (!cmds || typeof cmds !== 'object' || Array.isArray(cmds)) {
      return flat;
    }
    const visit = (prefix: string, val: unknown): void => {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        flat.set(prefix, val);
        return;
      }
      const rec = val as Record<string, unknown>;
      const own: Record<string, unknown> = {};
      let hasOwn = false;
      for (const [k, v] of Object.entries(rec)) {
        if (k === 'groups') {
          continue;
        }
        this.setOwnProp(own, k, v);
        hasOwn = true;
      }
      const groups = rec.groups;
      const hasGroups = Boolean(
        groups &&
        typeof groups === 'object' &&
        !Array.isArray(groups) &&
        Object.keys(groups as Record<string, unknown>).length > 0,
      );
      if (hasOwn || !hasGroups) {
        const prev = flat.get(prefix);
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
          flat.set(prefix, { ...(prev as Record<string, unknown>), ...own });
        } else {
          flat.set(prefix, own);
        }
      }
      if (hasGroups) {
        for (const [gk, gv] of Object.entries(groups as Record<string, unknown>)) {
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
    for (const [k, v] of Object.entries(cmds as Record<string, unknown>)) {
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

  private diffCommandTrees(
    beforeCmds: unknown,
    afterCmds: unknown,
  ): { changed: Record<string, unknown>; deleted: string[] } {
    const beforeFlat = this.flattenCommandTree(beforeCmds);
    const afterFlat = this.flattenCommandTree(afterCmds);
    const changed: Record<string, unknown> = {};
    for (const [path, val] of afterFlat.entries()) {
      if (
        !beforeFlat.has(path) ||
        JSON.stringify(this.canonicalizeJson(beforeFlat.get(path))) !== JSON.stringify(this.canonicalizeJson(val))
      ) {
        this.setOwnProp(changed, path, val);
      }
    }
    const deleted: string[] = [];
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

  private attachServiceBundleDeleteDirectives(
    beforeDoc: Record<string, unknown>,
    afterDoc: Record<string, unknown>,
  ): Record<string, unknown> {
    const aInfo = (afterDoc.info as Record<string, unknown> | undefined) ?? {};
    const bInfo = (beforeDoc.info as Record<string, unknown> | undefined) ?? {};
    const hasPrefix =
      (typeof aInfo['x-public-prefix'] === 'string' && aInfo['x-public-prefix'].trim().length > 0) ||
      (typeof bInfo['x-public-prefix'] === 'string' && bInfo['x-public-prefix'].trim().length > 0) ||
      (typeof afterDoc['x-public-prefix'] === 'string' && afterDoc['x-public-prefix'].trim().length > 0) ||
      (typeof beforeDoc['x-public-prefix'] === 'string' && beforeDoc['x-public-prefix'].trim().length > 0);
    if (!hasPrefix) {
      return afterDoc;
    }
    const bPaths = (beforeDoc.paths as Record<string, unknown> | undefined) ?? {};
    const aPaths = (afterDoc.paths as Record<string, unknown> | undefined) ?? {};
    const bSchemas =
      ((beforeDoc.components as Record<string, unknown> | undefined)?.schemas as Record<string, unknown> | undefined) ??
      {};
    const aSchemas =
      ((afterDoc.components as Record<string, unknown> | undefined)?.schemas as Record<string, unknown> | undefined) ??
      {};
    const bCmds = (beforeDoc['x-forge-commands'] as Record<string, unknown> | undefined) ?? {};
    const aCmds = (afterDoc['x-forge-commands'] as Record<string, unknown> | undefined) ?? {};
    const delPaths = Object.keys(bPaths).filter((k) => !Object.hasOwn(aPaths, k));
    const delSchemas = Object.keys(bSchemas).filter((k) => !Object.hasOwn(aSchemas, k));
    const { deleted: delCmds } = this.diffCommandTrees(bCmds, aCmds);
    if (delPaths.length === 0 && delSchemas.length === 0 && delCmds.length === 0) {
      return afterDoc;
    }
    const merged: Record<string, unknown> = { ...afterDoc };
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
  private hasUnsupportedPatchSections(
    beforeDoc: Record<string, unknown>,
    afterDoc: Record<string, unknown>,
    hasExtractedDelta = true,
  ): boolean {
    const supportedTop = new Set(['openapi', 'info', 'paths', 'components', 'x-public-prefix', 'x-forge-commands']);
    const ignoredTop = new Set(['security', 'tags', 'externalDocs', 'webhooks']);
    for (const k of new Set([...Object.keys(beforeDoc), ...Object.keys(afterDoc)])) {
      if (supportedTop.has(k) || ignoredTop.has(k)) {
        continue;
      }
      if (JSON.stringify(this.canonicalizeJson(beforeDoc[k])) !== JSON.stringify(this.canonicalizeJson(afterDoc[k]))) {
        return true;
      }
    }
    const bInfo = (beforeDoc.info as Record<string, unknown> | undefined) ?? {};
    const aInfo = (afterDoc.info as Record<string, unknown> | undefined) ?? {};
    const bRawPrefix = bInfo['x-public-prefix'] ?? beforeDoc['x-public-prefix'];
    const aRawPrefix = aInfo['x-public-prefix'] ?? afterDoc['x-public-prefix'];
    const bPrefix = typeof bRawPrefix === 'string' ? bRawPrefix.trim() : bRawPrefix;
    const aPrefix = typeof aRawPrefix === 'string' ? aRawPrefix.trim() : aRawPrefix;
    if (JSON.stringify(this.canonicalizeJson(bPrefix)) !== JSON.stringify(this.canonicalizeJson(aPrefix))) {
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
      if (JSON.stringify(this.canonicalizeJson(bInfo[k])) !== JSON.stringify(this.canonicalizeJson(aInfo[k]))) {
        return true;
      }
    }
    const bComp = (beforeDoc.components as Record<string, unknown> | undefined) ?? {};
    const aComp = (afterDoc.components as Record<string, unknown> | undefined) ?? {};
    const supportedComp = new Set(['schemas', 'parameters', 'responses', 'requestBodies', 'headers', 'pathItems']);
    const ignoredComp = new Set(['securitySchemes', 'examples', 'links', 'callbacks']);
    for (const k of new Set([...Object.keys(bComp), ...Object.keys(aComp)])) {
      if (supportedComp.has(k) || ignoredComp.has(k)) {
        continue;
      }
      if (JSON.stringify(this.canonicalizeJson(bComp[k])) !== JSON.stringify(this.canonicalizeJson(aComp[k]))) {
        return true;
      }
    }
    if (!hasExtractedDelta) {
      for (const k of ['parameters', 'responses', 'requestBodies', 'headers', 'pathItems']) {
        if (JSON.stringify(this.canonicalizeJson(bComp[k])) !== JSON.stringify(this.canonicalizeJson(aComp[k]))) {
          return true;
        }
      }
    }
    return false;
  }

  private computeDeltaPatch(
    beforeDoc: Record<string, unknown>,
    afterDoc: Record<string, unknown>,
  ): {
    patch: Record<string, unknown>;
    budgetExceeded: boolean;
    infoFieldRemoved: boolean;
    unsupportedSectionChanged: boolean;
  } {
    const budget = {
      nodes: 0,
      maxNodes: 50_000,
      exceeded: false,
      allowRefSiblingMeta: this.supportsRefSiblingMetadata(beforeDoc.openapi),
    };
    const bComp = (beforeDoc.components as Record<string, unknown> | undefined) ?? {};
    const aComp = (afterDoc.components as Record<string, unknown> | undefined) ?? {};
    const bPaths =
      (this.inlineNonSchemaComponentRefs(beforeDoc.paths ?? {}, bComp, budget, new Set(), 'paths') as Record<
        string,
        unknown
      >) ?? {};
    budget.allowRefSiblingMeta = this.supportsRefSiblingMetadata(afterDoc.openapi);
    const aPaths =
      (this.inlineNonSchemaComponentRefs(afterDoc.paths ?? {}, aComp, budget, new Set(), 'paths') as Record<
        string,
        unknown
      >) ?? {};
    budget.allowRefSiblingMeta = this.supportsRefSiblingMetadata(beforeDoc.openapi);
    const bSchemas =
      (this.inlineNonSchemaComponentRefs(bComp.schemas ?? {}, bComp, budget, new Set(), 'schemas') as Record<
        string,
        unknown
      >) ?? {};
    budget.allowRefSiblingMeta = this.supportsRefSiblingMetadata(afterDoc.openapi);
    const aSchemas =
      (this.inlineNonSchemaComponentRefs(aComp.schemas ?? {}, aComp, budget, new Set(), 'schemas') as Record<
        string,
        unknown
      >) ?? {};
    if (budget.exceeded) {
      return {
        patch: {},
        budgetExceeded: true,
        infoFieldRemoved: false,
        unsupportedSectionChanged: false,
      };
    }
    const bCmds = (beforeDoc['x-forge-commands'] as Record<string, unknown> | undefined) ?? {};
    const aCmds = (afterDoc['x-forge-commands'] as Record<string, unknown> | undefined) ?? {};
    const changedPaths: Record<string, unknown> = {};
    const addedPaths: string[] = [];
    let deletedPaths: string[] = [];
    for (const [k, v] of Object.entries(aPaths)) {
      if (!Object.hasOwn(bPaths, k)) {
        this.setOwnProp(changedPaths, k, v);
        addedPaths.push(k);
      } else if (JSON.stringify(this.canonicalizeJson(bPaths[k])) !== JSON.stringify(this.canonicalizeJson(v))) {
        this.setOwnProp(changedPaths, k, v);
      }
    }
    for (const k of Object.keys(bPaths)) {
      if (!Object.hasOwn(aPaths, k)) {
        deletedPaths.push(k);
      }
    }
    const pairedPaths = this.pairByMinimumDiff(deletedPaths, addedPaths, bPaths, aPaths, (v) => this.pathSignature(v));
    const replacePaths = pairedPaths.replaceMap;
    deletedPaths = pairedPaths.remainingDeleted;

    const changedSchemas: Record<string, unknown> = {};
    const addedSchemas: string[] = [];
    let deletedSchemas: string[] = [];
    for (const [k, v] of Object.entries(aSchemas)) {
      if (!Object.hasOwn(bSchemas, k)) {
        this.setOwnProp(changedSchemas, k, v);
        addedSchemas.push(k);
      } else if (JSON.stringify(this.canonicalizeJson(bSchemas[k])) !== JSON.stringify(this.canonicalizeJson(v))) {
        this.setOwnProp(changedSchemas, k, v);
      }
    }
    for (const k of Object.keys(bSchemas)) {
      if (!Object.hasOwn(aSchemas, k)) {
        deletedSchemas.push(k);
      }
    }
    const pairedSchemas = this.pairByMinimumDiff(deletedSchemas, addedSchemas, bSchemas, aSchemas);
    const replaceSchemas = pairedSchemas.replaceMap;
    deletedSchemas = pairedSchemas.remainingDeleted;

    const { changed: changedCmds, deleted: deletedCmds } = this.diffCommandTrees(bCmds, aCmds);
    const touchedTwinSubpaths = new Set<string>();
    for (const p of [
      ...Object.keys(changedPaths),
      ...deletedPaths,
      ...Object.keys(replacePaths),
      ...Object.values(replacePaths),
    ]) {
      const sub = this.extractTwinSubpath(p);
      if (sub) {
        touchedTwinSubpaths.add(sub);
      }
    }
    if (touchedTwinSubpaths.size > 0) {
      for (const [p, pv] of Object.entries(aPaths)) {
        const sub = this.extractTwinSubpath(p);
        if (
          sub &&
          touchedTwinSubpaths.has(sub) &&
          !Object.hasOwn(aPaths, `/{account_or_zone}/{account_or_zone_id}/${sub}`) &&
          !Object.hasOwn(changedPaths, p)
        ) {
          this.setOwnProp(changedPaths, p, pv);
        }
      }
    }

    const queue = [
      ...this.collectSchemaRefs(changedPaths, new Set(), 'paths'),
      ...this.collectSchemaRefs(changedSchemas, new Set(), 'schemas'),
    ];
    const seen = new Set(Object.keys(changedSchemas));
    while (queue.length > 0) {
      const sName = queue.pop()!;
      if (seen.has(sName)) {
        continue;
      }
      seen.add(sName);
      if (Object.hasOwn(aSchemas, sName)) {
        this.setOwnProp(changedSchemas, sName, aSchemas[sName]);
        for (const nested of this.collectSchemaRefs(aSchemas[sName])) {
          if (!seen.has(nested)) {
            queue.push(nested);
          }
        }
      }
    }

    const patch: Record<string, unknown> = {};
    const aInfo = (afterDoc.info as Record<string, unknown> | undefined) ?? {};
    const bInfo = (beforeDoc.info as Record<string, unknown> | undefined) ?? {};
    const rawPrefix =
      aInfo['x-public-prefix'] ??
      afterDoc['x-public-prefix'] ??
      bInfo['x-public-prefix'] ??
      beforeDoc['x-public-prefix'];
    const prefix = typeof rawPrefix === 'string' ? rawPrefix.trim() : '';
    const hasBodyChanges =
      Object.keys(changedPaths).length > 0 ||
      Object.keys(changedSchemas).length > 0 ||
      Object.keys(changedCmds).length > 0 ||
      Object.keys(replacePaths).length > 0 ||
      Object.keys(replaceSchemas).length > 0 ||
      deletedPaths.length > 0 ||
      deletedSchemas.length > 0 ||
      deletedCmds.length > 0;
    const infoChanged = (['title', 'version', 'summary', 'description'] as const).some(
      (k) => JSON.stringify(this.canonicalizeJson(bInfo[k])) !== JSON.stringify(this.canonicalizeJson(aInfo[k])),
    );
    const infoFieldRemoved = (['title', 'version', 'summary', 'description'] as const).some(
      (k) => bInfo[k] !== undefined && typeof aInfo[k] !== 'string',
    );
    const unsupportedSectionChanged = this.hasUnsupportedPatchSections(
      beforeDoc,
      afterDoc,
      hasBodyChanges || infoChanged,
    );
    if (prefix) {
      if (hasBodyChanges || infoChanged) {
        patch.openapi = typeof afterDoc.openapi === 'string' ? afterDoc.openapi : '3.0.3';
        const patchInfo: Record<string, unknown> = {
          title: typeof aInfo.title === 'string' ? aInfo.title : 'Service Bundle Patch',
          version: typeof aInfo.version === 'string' ? aInfo.version : '1.0.0',
          'x-public-prefix': prefix,
        };
        if (typeof aInfo.summary === 'string') {
          patchInfo.summary = aInfo.summary;
        }
        if (typeof aInfo.description === 'string') {
          patchInfo.description = aInfo.description;
        }
        patch.info = patchInfo;
      }
    } else if (infoChanged) {
      const patchInfo: Record<string, unknown> = {};
      for (const k of ['title', 'version', 'summary', 'description'] as const) {
        if (typeof aInfo[k] === 'string') {
          patchInfo[k] = aInfo[k];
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

  private async loadFromUrl(url: string, preserveCliCommand = false): Promise<boolean> {
    const trimmed = url.trim();
    if (!trimmed) {
      return false;
    }
    const seq = ++this.asyncLoadSeq;
    this.setStatus(`Fetching ${trimmed}...`, true);
    try {
      const resp = await fetch(trimmed);
      if (seq !== this.asyncLoadSeq) {
        return false;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      const text = await resp.text();
      if (seq !== this.asyncLoadSeq) {
        return false;
      }
      await this.handleUploadedOrFetchedJsonText(text, trimmed, preserveCliCommand);
      if (seq !== this.asyncLoadSeq) {
        return false;
      }
      return true;
    } catch (err) {
      if (seq !== this.asyncLoadSeq) {
        return false;
      }
      const msg = this.formatRemoteFetchError(err);
      this.setStatus(`Could not load URL (${trimmed}): ${msg}`, false, true);
      this.syncBaselineSelectUi();
      this.updateBaselineHeaderBadge();
      this.showToast(`Could not load URL: ${msg}`, true);
      return false;
    }
  }

  private formatRemoteFetchError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed/i.test(msg)) {
      return `${msg} (browser blocked cross-origin request due to CORS or private-repo auth; upload/paste the OpenAPI spec directly or use an inline #s= link)`;
    }
    return msg;
  }

  private async handleUploadedOrFetchedJsonText(
    text: string,
    sourceLabel: string,
    preserveCliCommand = false,
  ): Promise<void> {
    const opSeq = ++this.asyncLoadSeq;
    this.nodeExtractSeq++;
    this.clearUndoState();
    const parsed = this.parseJsonOrYamlObject(text);
    const isStandaloneSpec = this.isStandaloneOpenApiSpec(parsed);
    const pathCount = isStandaloneSpec ? Object.keys(parsed.paths as object).length : 0;
    const title = this.extractSpecTitle(parsed);
    const explicitBaselineParam = new URLSearchParams(window.location.search).get('baseline');
    const hasExplicitRemoteBaseline = Boolean(explicitBaselineParam && explicitBaselineParam !== 'none');
    const formattedPatch = text.trim().startsWith('{') ? JSON.stringify(parsed, null, 2) : text.trim();
    if (!preserveCliCommand) {
      this.cliSandbox.setCommandText('');
    }
    if (isStandaloneSpec && text.length > 250_000 && (!hasExplicitRemoteBaseline || explicitBaselineParam === 'none')) {
      // Large standalone OpenAPI spec -> load into WASM as the active inline baseline
      this.baselineMode = 'inline';
      this.customBaselineJson = JSON.stringify(parsed);
      this.baselineLabel = title ? `Custom Baseline (${title})` : 'Custom In-Memory Baseline';
      this.patchJson = '';
      this.targetHint = '';
      this.syncBaselineSelectUi();
      this.syncInputsFromState();
      if (!(await this.loadBaselineBytes(utf8Encoder.encode(this.customBaselineJson), 0, true, opSeq))) {
        return;
      }
      this.showToast(`Loaded "${title || 'Custom Spec'}" as Custom Baseline -- edit or paste another snippet to diff`);
      return;
    }
    if (isStandaloneSpec) {
      // Subsequent standalone spec -> switch to Standalone Spec mode for immediate preview
      this.baselineMode = 'none';
      this.customBaselineJson = '';
      this.baselineLabel = 'No Baseline (Standalone Spec)';
      this.patchJson = formattedPatch;
      this.targetHint = '';
      this.syncBaselineSelectUi();
      this.syncInputsFromState();
      if (!(await this.clearBaselineInWasm(opSeq))) {
        return;
      }
      if (opSeq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return;
      }
      await this.runCurrentPatchAsync(false);
      this.setStatus('', false);
      this.showToast(
        `Loaded standalone OpenAPI spec (${pathCount.toLocaleString()} path${pathCount === 1 ? '' : 's'}) from ${sourceLabel}`,
      );
      return;
    }
    // Service bundle (x-public-prefix), partial OpenAPI, path item, operation, schema, or diff against custom baseline
    if (this.baselineMode === 'cloudflare' && !this.currentResult?.baselineLoaded) {
      const ok = await this.fetchAndLoadRemoteOrCloudflareBaseline(opSeq);
      if (!ok) {
        return;
      }
    }
    if (opSeq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
      return;
    }
    this.patchJson = formattedPatch;
    this.targetHint = '';
    this.syncInputsFromState();
    await this.runCurrentPatchAsync(false);
    this.setStatus('', false);
    this.showToast(`Auto-detected & patched ${sourceLabel} into baseline`);
  }

  private getPreparedCustomPlugin(): PretranspiledCustomPlugin {
    const usedTs = Boolean((globalThis as Record<string, unknown>).__forgeTs);
    if (
      this.cachedPreparedCustomPlugin &&
      this.cachedPreparedCustomPlugin.code === this.customPluginCode &&
      this.cachedPreparedCustomPlugin.usedTs === usedTs
    ) {
      return this.cachedPreparedCustomPlugin.prepared;
    }
    const prepared = prepareCustomPluginForWorker(this.customPluginCode);
    this.cachedPreparedCustomPlugin = {
      code: this.customPluginCode,
      usedTs,
      prepared,
    };
    return prepared;
  }

  private async loadBaselineBytes(
    specBytes: Uint8Array,
    parseMs: number,
    ownBuffer = false,
    expectedAsyncSeq?: number,
  ): Promise<boolean> {
    const seq = expectedAsyncSeq ?? ++this.asyncLoadSeq;
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    this.setStatus(
      `Indexing OpenAPI baseline (${(specBytes.byteLength / (1024 * 1024)).toFixed(1)} MB) in Rust/WASM...`,
      true,
    );
    const runPluginId = this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId;
    const customPlugin = runPluginId === PLUGIN_CUSTOM_JS ? this.getPreparedCustomPlugin() : undefined;
    const res = await this.wasmWorker.loadBaseline({
      specBytes,
      ownBuffer,
      pluginId: runPluginId,
      parseMs,
      isCloudflare: false,
      label: this.baselineLabel,
      customPlugin,
    });
    if (this.lifecycleAbort.signal.aborted || seq !== this.asyncLoadSeq) {
      return false;
    }
    await this.applyLoadedBaselineBuffers(
      res.nodesBuffer,
      res.resultBuffer,
      res.wasmMs,
      runPluginId,
      res.customPayload,
    );
    return !this.lifecycleAbort.signal.aborted && seq === this.asyncLoadSeq && res.baselineLoaded;
  }
  private async applyLoadedBaselineBuffers(
    nodesBuffer: ArrayBuffer,
    resultBuffer: ArrayBuffer,
    wasmMs: number,
    runPluginId: number,
    customPayload?: SerializedCustomPluginPayload | undefined,
  ): Promise<void> {
    if (this.lifecycleAbort.signal.aborted) {
      return;
    }
    this.catalog = readBaselineCatalog(nodesBuffer, 0, nodesBuffer.byteLength, true);
    this.lastCounterpartJson = null;
    let result = this.normalizeBaselineTargetSummary(
      readResultArena(resultBuffer, 0, resultBuffer.byteLength, undefined, runPluginId, true),
    );
    this.updateCliSandboxForResult(result);
    if (this.activePluginId === PLUGIN_CUSTOM_JS && result.okForge && customPayload) {
      result = applyCustomPluginPayload(result, customPayload);
    }
    this.currentResult = result;
    this.updateBaselineHeaderBadge(wasmMs);
    if (!this.patchJson.trim()) {
      this.changedFilesOnly = false;
      if (this.viewMode === 'unified' || this.viewMode === 'split') {
        this.viewMode = 'after';
        this.autoSwitchedToAfter = true;
      }
      this.normalizeViewModeForPlugin();
      this.ensureValidSelectedFile();
      this.renderAll();
    }
    this.setStatus('', false);
  }
  private normalizeBaselineTargetSummary(result: PlaygroundResult): PlaygroundResult {
    if (
      !result.patchedIntoBaseline &&
      result.baselineLoaded &&
      this.baselineMode !== 'cloudflare' &&
      result.targetSummary === 'Full Baseline Loaded (Cloudflare api-schemas)'
    ) {
      const label = this.baselineLabel.replace(/^Custom Baseline \((.+)\)$/, '$1');
      return { ...result, targetSummary: `Full Baseline Loaded (${label})` };
    }
    return result;
  }

  private extractBaselineNode(key: string): void {
    void this.extractBaselineNodeAsync(key);
  }

  private async extractBaselineNodeAsync(key: string): Promise<void> {
    const extractSeq = ++this.nodeExtractSeq;
    try {
      const extracted = await this.wasmWorker.extractNode(key);
      if (this.lifecycleAbort.signal.aborted || extractSeq !== this.nodeExtractSeq) {
        return;
      }
      if (extracted) {
        if (this.patchJson !== extracted) {
          this.previousPatchState = { patchJson: this.patchJson, targetHint: this.targetHint };
          document.getElementById('btn-undo-load')?.classList.remove('hidden');
        }
        this.patchJson = extracted;
        this.targetHint = key;
        this.syncInputsFromState();
        this.closeNodeModal();
        document.getElementById('quick-search-dropdown')?.classList.add('hidden');
        await this.runCurrentPatchAsync(false);
        if (this.lifecycleAbort.signal.aborted || extractSeq !== this.nodeExtractSeq) {
          return;
        }
        this.showToast(`Loaded ${key.replace(/^(?:group|file):/, '')} -- click "Undo Load" to cancel`);
      } else {
        this.showToast(`Could not find "${key}" in baseline`, true);
      }
    } catch (err) {
      if (this.lifecycleAbort.signal.aborted || extractSeq !== this.nodeExtractSeq) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`Could not extract node: ${msg}`, false, true);
      this.showToast(`Could not extract node: ${msg}`, true);
    }
  }

  private runCurrentPatch(coalesce = false): void {
    void this.runCurrentPatchAsync(coalesce);
  }

  private async runCurrentPatchAsync(coalesce = false): Promise<void> {
    if (this.lifecycleAbort.signal.aborted) {
      return;
    }
    const seq = ++this.patchRunSeq;
    let effectivePatchJson = this.patchJson;
    let yamlParseError: string | null = null;
    const trimmedPatch = effectivePatchJson.trim();
    if (trimmedPatch.length > 0) {
      try {
        const parsedPatch = this.parseJsonOrYamlObject(trimmedPatch);
        const inlineSchemas = (parsedPatch.components as Record<string, unknown> | undefined)?.schemas;
        this.editorSchemaNames =
          inlineSchemas && typeof inlineSchemas === 'object' && !Array.isArray(inlineSchemas)
            ? Object.keys(inlineSchemas as Record<string, unknown>)
            : [];
        if (!trimmedPatch.startsWith('{')) {
          effectivePatchJson = JSON.stringify(parsedPatch);
        }
      } catch (err) {
        this.editorSchemaNames = [];
        if (!trimmedPatch.startsWith('{')) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const firstLine = (rawMsg.split('\n')[0] ?? rawMsg).trim().replace(/:$/, '');
          yamlParseError = firstLine.startsWith('Invalid YAML') ? firstLine : `Invalid YAML: ${firstLine}`;
          if (this.currentResult) {
            this.currentResult = {
              ...this.currentResult,
              pluginId: this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId,
              okForge: false,
              okPlugin: false,
              targetSummary: 'Invalid YAML',
              files: [],
              diagnostics: [
                {
                  severity: 'error',
                  code: 'YAML_PARSE_ERROR',
                  message: yamlParseError,
                  jsonPointer: '',
                  relatedPointer: '',
                },
              ],
              diffStats: {
                addedFiles: 0,
                modifiedFiles: 0,
                deletedFiles: 0,
                unchangedFiles: 0,
                totalAddedLines: 0,
                totalRemovedLines: 0,
              },
            };
            this.changedFilesOnly = false;
            this.renderAll();
            this.setStatus('', false);
            return;
          }
        }
      }
    } else {
      this.editorSchemaNames = [];
    }
    const runPluginId = this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId;
    const customPlugin = runPluginId === PLUGIN_CUSTOM_JS ? this.getPreparedCustomPlugin() : undefined;
    let workerRes: CoalescedRunPatchResult;
    try {
      workerRes = await this.wasmWorker.runPatch({
        patchJson: effectivePatchJson,
        targetHint: this.targetHint,
        pluginId: runPluginId,
        coalesce,
        customPlugin,
      });
    } catch (err) {
      if (this.lifecycleAbort.signal.aborted || seq !== this.patchRunSeq) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`WASM execution error: ${msg}`, false, true);
      this.showToast(`WASM execution error: ${msg}`, true);
      return;
    }
    if (this.lifecycleAbort.signal.aborted || workerRes.superseded || seq !== this.patchRunSeq) {
      return;
    }

    this.lastCounterpartJson = workerRes.counterpartJson;
    let result = this.normalizeBaselineTargetSummary(
      readResultArena(
        workerRes.resultBuffer,
        0,
        workerRes.resultBuffer.byteLength,
        workerRes.elapsedMs,
        runPluginId,
        true,
      ),
    );
    if (yamlParseError && !result.okForge) {
      result = {
        ...result,
        targetSummary: 'Invalid YAML',
        diagnostics: [
          {
            severity: 'error',
            code: 'YAML_PARSE_ERROR',
            message: yamlParseError,
            jsonPointer: '',
            relatedPointer: '',
          },
        ],
      };
    }

    // Update CLI sandbox before hydrating custom plugin files
    this.updateCliSandboxForResult(result);
    if (this.activePluginId === PLUGIN_CUSTOM_JS && result.okForge && workerRes.customPayload) {
      result = applyCustomPluginPayload(result, workerRes.customPayload);
    }

    // Automatically toggle changedFilesOnly when patching produces diffs;
    // if 0 files changed on this target, show all files.
    const totalChanged = result.diffStats.addedFiles + result.diffStats.modifiedFiles + result.diffStats.deletedFiles;
    if (result.patchedIntoBaseline && totalChanged > 0) {
      this.changedFilesOnly = totalChanged < result.files.length;
      if (this.viewMode === 'after' && this.autoSwitchedToAfter) {
        this.viewMode = 'unified';
        this.autoSwitchedToAfter = false;
      }
    } else {
      this.changedFilesOnly = false;
      if (!result.patchedIntoBaseline && (this.viewMode === 'unified' || this.viewMode === 'split')) {
        this.viewMode = 'after';
        this.autoSwitchedToAfter = true;
      }
    }

    this.currentResult = result;
    this.normalizeViewModeForPlugin();
    this.ensureValidSelectedFile();
    this.renderAll();
    this.setStatus('', false);
  }

  private getFilteredFiles(): PlaygroundFileEntry[] {
    if (!this.currentResult) {
      return [];
    }
    const q = this.fileFilterQuery.trim().toLowerCase();
    return this.currentResult.files.filter((f) => {
      if (this.changedFilesOnly && f.status === 'unchanged') {
        return false;
      }
      if (q && !f.path.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }

  private ensureValidSelectedFile(): void {
    const visible = this.getFilteredFiles();
    const pool = visible.length > 0 ? visible : (this.currentResult?.files ?? []);
    if (pool.length === 0) {
      return;
    }
    if (this.selectedFilePath && pool.some((f) => f.path === this.selectedFilePath)) {
      return;
    }
    const isRuntimeInternal = (p: string): boolean => /^\/?(?:src\/)?_(?:\/|$)/.test(p);
    const isPrimaryFile = (p: string): boolean =>
      p.endsWith('/client.ts') || p.endsWith('/models.ts') || p.endsWith('/cli.ts') || p.endsWith('/server.ts');

    // Preserve the active service group across target switches (e.g. `src/orders/cli.ts` -> `orders/client.ts`)
    if (this.selectedFilePath && !isRuntimeInternal(this.selectedFilePath)) {
      const normGroup = (p: string) =>
        p
          .replace(/^\/?(?:src\/)?/, '')
          .replace(/\/[^/]+$/, '')
          .replace(/[_-]/g, '')
          .toLowerCase();
      const prevGroup = normGroup(this.selectedFilePath);
      if (prevGroup && prevGroup !== this.selectedFilePath.replace(/^\/?(?:src\/)?/, '').toLowerCase()) {
        const groupMatch =
          pool.find((f) => normGroup(f.path) === prevGroup && f.status !== 'unchanged' && isPrimaryFile(f.path)) ??
          pool.find((f) => normGroup(f.path) === prevGroup && isPrimaryFile(f.path)) ??
          pool.find((f) => normGroup(f.path) === prevGroup);
        if (groupMatch) {
          this.selectedFilePath = groupMatch.path;
          return;
        }
      }
    }
    const isRootRouterFile = (p: string): boolean =>
      p === 'src/root/cli.ts' || p === 'src/index.ts' || p === 'client.ts' || p === 'index.ts';
    // Prefer a modified/added non-internal service file over root router boilerplate and runtime helpers (`_/hooks/...`)
    const preferredChanged =
      pool.find(
        (f) =>
          f.status !== 'unchanged' && !isRuntimeInternal(f.path) && !isRootRouterFile(f.path) && isPrimaryFile(f.path),
      ) ??
      pool.find((f) => f.status !== 'unchanged' && !isRuntimeInternal(f.path) && isPrimaryFile(f.path)) ??
      pool.find((f) => f.status !== 'unchanged' && !isRuntimeInternal(f.path)) ??
      pool.find((f) => f.status !== 'unchanged');
    if (preferredChanged) {
      this.selectedFilePath = preferredChanged.path;
      return;
    }
    const preferredFile =
      pool.find((f) => !isRuntimeInternal(f.path) && isPrimaryFile(f.path)) ??
      pool.find((f) => !isRuntimeInternal(f.path)) ??
      pool[0]!;
    this.selectedFilePath = preferredFile.path;
  }
  private applyScenario(scenario: (typeof PATCH_SCENARIOS)[number]): void {
    this.asyncLoadSeq++;
    this.nodeExtractSeq++;
    this.clearUndoState();
    this.patchJson = scenario.json;
    this.targetHint = scenario.hint;
    this.cliSandbox.setCommandText('');
    this.syncInputsFromState();
    if (this.baselineMode !== 'cloudflare') {
      this.baselineMode = 'cloudflare';
      this.customBaselineJson = '';
      this.syncBaselineSelectUi();
      void this.loadConfiguredBaseline(false).catch((err) => {
        this.setStatus(err instanceof Error ? err.message : String(err), false, true);
      });
      return;
    }
    this.runCurrentPatch(false);
  }
  private syncInputsFromState(): void {
    const patchInput = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    if (patchInput && patchInput.value !== this.patchJson) {
      patchInput.value = this.patchJson;
      this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
    }
    this.updateEditorFormatLabels();
    const hintInput = document.getElementById('target-hint-input') as HTMLInputElement | null;
    if (hintInput && hintInput.value !== this.targetHint) {
      hintInput.value = this.targetHint;
    }
    const customInput = document.getElementById('custom-plugin-editor') as HTMLTextAreaElement | null;
    if (customInput && customInput.value !== this.customPluginCode) {
      customInput.value = this.customPluginCode;
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
    }
    const customSection = document.getElementById('custom-plugin-section');
    if (customSection) {
      customSection.classList.toggle('hidden', this.activePluginId !== PLUGIN_CUSTOM_JS);
      if (this.activePluginId === PLUGIN_CUSTOM_JS) {
        this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
      }
    }
    this.syncBaselineSelectUi();
  }

  private updateEditorFormatLabels(): void {
    let firstChar = '';
    for (let i = 0; i < this.patchJson.length; i++) {
      const code = this.patchJson.charCodeAt(i);
      if (code > 32) {
        firstChar = this.patchJson[i]!;
        break;
      }
    }
    const isYaml = firstChar !== '' && firstChar !== '{' && firstChar !== '[';
    const wantToggle = isYaml ? 'JSON' : 'YAML';
    const toggleBtn = document.getElementById('btn-toggle-yaml-json');
    if (toggleBtn && toggleBtn.textContent !== wantToggle) {
      toggleBtn.textContent = wantToggle;
      toggleBtn.title = isYaml
        ? 'Convert the OpenAPI editor from YAML to JSON'
        : 'Convert the OpenAPI editor from JSON to YAML';
    }
    const wantTitle = isYaml ? 'OpenAPI YAML' : 'OpenAPI JSON';
    const cardTitle = document.getElementById('openapi-card-title');
    if (cardTitle && cardTitle.textContent !== wantTitle) {
      cardTitle.textContent = wantTitle;
    }
  }

  private countLinesFast(text: string): number {
    let count = 1;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        count++;
      }
    }
    return count;
  }

  private updateEditorLineNumbers(textareaId: string, gutterId: string): void {
    const ta = document.getElementById(textareaId) as HTMLTextAreaElement | null;
    const gutter = document.getElementById(gutterId);
    if (!ta || !gutter) {
      return;
    }
    const count = this.countLinesFast(ta.value);
    if (textareaId === 'patch-editor') {
      this.renderPatchEditorGutterAndBackdrop(count);
      return;
    }
    const lines: string[] = [];
    for (let i = 1; i <= count; i++) {
      lines.push(String(i));
    }
    gutter.textContent = lines.join('\n');
  }

  private renderPatchEditorGutterAndBackdrop(lineCount?: number): void {
    const ta = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    const gutter = document.getElementById('patch-gutter');
    const backdrop = document.getElementById('patch-backdrop');
    if (!ta || !gutter) {
      return;
    }
    const count = lineCount ?? this.countLinesFast(ta.value);
    const errKey = this.openApiErrorLines.size > 0 ? Array.from(this.openApiErrorLines).join(',') : '';
    const chgKey = this.openApiChangedLines.size > 0 ? Array.from(this.openApiChangedLines).join(',') : '';
    const markedKey = `${errKey}|${chgKey}`;

    if (count !== this.patchGutterCachedCount || markedKey !== this.patchGutterMarkedKey) {
      this.patchGutterCachedCount = count;
      this.patchGutterMarkedKey = markedKey;
      if (this.openApiErrorLines.size === 0 && this.openApiChangedLines.size === 0) {
        const lines = Array.from<unknown, string>({ length: count }, (_, idx) => `${idx + 1}  `);
        gutter.textContent = lines.join('\n');
      } else {
        const gutterHtml = Array.from<unknown, string>({ length: count }, (_, idx) => {
          const i = idx + 1;
          if (this.openApiErrorLines.has(i)) {
            return `<span class="gutter-ln-error">${i} !</span>`;
          }
          if (this.openApiChangedLines.has(i)) {
            return `<span class="gutter-ln-changed">${i} +</span>`;
          }
          return `${i}  `;
        });
        gutter.innerHTML = gutterHtml.join('\n');
      }
    }

    if (backdrop) {
      const backdropKey = `${count}|${markedKey}|${this.openApiPulseLine}`;
      if (backdropKey !== this.patchBackdropCachedKey) {
        this.patchBackdropCachedKey = backdropKey;
        const activeSet = new Set<number>();
        for (const ln of this.openApiErrorLines) {
          if (ln >= 1 && ln <= count) {
            activeSet.add(ln);
          }
        }
        for (const ln of this.openApiChangedLines) {
          if (ln >= 1 && ln <= count) {
            activeSet.add(ln);
          }
        }
        if (this.openApiPulseLine >= 1 && this.openApiPulseLine <= count) {
          activeSet.add(this.openApiPulseLine);
        }
        if (activeSet.size === 0) {
          backdrop.innerHTML = `<div style="height:${count * 18}px"></div>`;
        } else {
          const sorted = Array.from(activeSet).sort((a, b) => a - b);
          const bands: string[] = [];
          let runStart = 0;
          let runEnd = 0;
          let runCls = '';
          for (let idx = 0; idx < sorted.length; idx++) {
            const ln = sorted[idx]!;
            const isError = this.openApiErrorLines.has(ln);
            const isChanged = this.openApiChangedLines.has(ln);
            const isPulse = this.openApiPulseLine === ln;
            const cls = `${isError ? ' error' : isChanged ? ' changed' : ''}${isPulse ? ' jump-pulse' : ''}`;
            if (runStart > 0 && ln === runEnd + 1 && cls === runCls) {
              runEnd = ln;
            } else {
              if (runStart > 0) {
                bands.push(
                  `<div class="patch-bg-line${runCls}" style="position:absolute;left:0;right:0;top:${(runStart - 1) * 18}px;height:${(runEnd - runStart + 1) * 18}px"></div>`,
                );
              }
              runStart = ln;
              runEnd = ln;
              runCls = cls;
            }
          }
          if (runStart > 0) {
            bands.push(
              `<div class="patch-bg-line${runCls}" style="position:absolute;left:0;right:0;top:${(runStart - 1) * 18}px;height:${(runEnd - runStart + 1) * 18}px"></div>`,
            );
          }
          backdrop.innerHTML = `<div style="position:relative;width:100%;height:${count * 18}px">${bands.join('')}</div>`;
        }
        backdrop.scrollTop = ta.scrollTop;
      }
    }
    this.updateEditorFormatLabels();
  }

  private scrollPatchEditorToLine(line1Based: number, pulse = true, focusLine = false): void {
    const ta = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    const gutter = document.getElementById('patch-gutter');
    const backdrop = document.getElementById('patch-backdrop');
    if (!ta) {
      return;
    }
    const targetTop = Math.max(0, (line1Based - 1) * 18 - (ta.clientHeight || 260) * 0.35);
    if (focusLine) {
      const lines = ta.value.split('\n');
      const idx = Math.max(0, Math.min(lines.length - 1, line1Based - 1));
      let lineStart = 0;
      for (let i = 0; i < idx; i++) {
        lineStart += (lines[i]?.length ?? 0) + 1;
      }
      const lineText = lines[idx] ?? '';
      const leadingWs = lineText.length - lineText.trimStart().length;
      const selStart = lineStart + leadingWs;
      const selEnd = lineStart + lineText.length;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(selStart, selEnd);
    }
    ta.scrollTop = targetTop;
    if (gutter) {
      gutter.scrollTop = targetTop;
    }
    if (backdrop) {
      backdrop.scrollTop = targetTop;
    }
    if (pulse) {
      this.openApiPulseLine = line1Based;
      this.renderPatchEditorGutterAndBackdrop();
      window.setTimeout(() => {
        if (this.openApiPulseLine === line1Based) {
          this.openApiPulseLine = 0;
          this.renderPatchEditorGutterAndBackdrop();
        }
      }, 1600);
    }
  }

  private setFullWidthDiff(enabled: boolean): void {
    this.fullWidthDiff = enabled;
    const ws = document.querySelector('.workspace');
    ws?.classList.toggle('full-width-diff', enabled);
    const resizerBtn = document.getElementById('btn-resizer-collapse');
    if (resizerBtn) {
      resizerBtn.textContent = enabled ? '›' : '‹';
      resizerBtn.title = enabled ? 'Expand OpenAPI JSON pane' : 'Collapse OpenAPI JSON pane (Full-Width Diff)';
    }
  }

  private bindDomEvents(): void {
    // Patch editor live input
    const patchEditor = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    const patchGutter = document.getElementById('patch-gutter');
    const patchBackdrop = document.getElementById('patch-backdrop');
    if (patchEditor) {
      patchEditor.addEventListener('input', (e) => {
        const inputEv = e as InputEvent;
        this.nodeExtractSeq++;
        this.patchJson = patchEditor.value;
        this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
        this.updatePatchAutocomplete(patchEditor, inputEv.data ?? '');
        clearTimeout(this.patchDebounceTimer);
        this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(true), 220);
      });
      patchEditor.addEventListener('keydown', (e) => {
        if (this.handlePatchAutocompleteKeydown(patchEditor, e)) {
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
          e.preventDefault();
          this.updatePatchAutocomplete(patchEditor, '', true);
          return;
        }
        if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          const pos = patchEditor.selectionStart ?? 0;
          const end = patchEditor.selectionEnd ?? pos;
          patchEditor.value = `${patchEditor.value.slice(0, pos)}  ${patchEditor.value.slice(end)}`;
          patchEditor.setSelectionRange(pos + 2, pos + 2);
          this.patchJson = patchEditor.value;
          this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
        }
      });
      patchEditor.addEventListener('scroll', () => {
        if (patchGutter) {
          patchGutter.scrollTop = patchEditor.scrollTop;
        }
        if (patchBackdrop) {
          patchBackdrop.scrollTop = patchEditor.scrollTop;
        }
      });
      // Click in OpenAPI JSON editor -> Jump to corresponding generated code line on the right
      patchEditor.addEventListener('click', () => {
        document.getElementById('patch-ac-popup')?.classList.add('hidden');
        if (patchEditor.selectionStart !== patchEditor.selectionEnd) {
          return;
        }
        this.jumpFromOpenApiToCode(patchEditor);
      });
      const bindFileDropTarget = (
        dropTarget: HTMLElement | null,
        highlightTarget: HTMLElement | null = dropTarget,
      ): void => {
        if (!dropTarget) {
          return;
        }
        dropTarget.addEventListener('dragover', (e) => {
          if (e.dataTransfer && !Array.from(e.dataTransfer.types).includes('Files')) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          highlightTarget?.classList.add('drag-over');
        });
        dropTarget.addEventListener('dragleave', (e) => {
          if (e.relatedTarget && dropTarget.contains(e.relatedTarget as Node)) {
            return;
          }
          highlightTarget?.classList.remove('drag-over');
        });
        dropTarget.addEventListener('drop', async (e) => {
          const file = e.dataTransfer?.files?.[0];
          if (!file) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          document.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
          try {
            const text = await file.text();
            await this.handleUploadedOrFetchedJsonText(text, file.name);
          } catch (err) {
            this.showToast(
              `Invalid JSON or YAML in ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
              true,
            );
          }
        });
      };
      // Drag & drop JSON/YAML file onto editor, upload label, or left pane
      bindFileDropTarget(patchEditor);
      bindFileDropTarget(document.getElementById('upload-json-label'));
      bindFileDropTarget(document.querySelector<HTMLElement>('.left-pane'), patchEditor);
    }

    // Support in-tab hash changes (pasting a new #s=... URL or browser Back/Forward across share links)
    window.addEventListener(
      'hashchange',
      () => {
        void (async () => {
          if (this.lifecycleAbort.signal.aborted) {
            return;
          }
          const urlParams = new URLSearchParams(window.location.search);
          const urlBaselineParam = urlParams.get('baseline');
          const hadShareHash = hasShareHash(window.location.hash);
          const hashState = await decodeShareHash(window.location.hash);
          if (!hashState) {
            if (hadShareHash) {
              this.showToast('Could not load shared state from URL hash (link may be truncated or corrupted)', true);
            }
            return;
          }
          this.applyShareableState(hashState, urlBaselineParam);
          if (this.activePluginId === PLUGIN_CUSTOM_JS) {
            await loadTypeScriptCompiler().catch(() => undefined);
          }
          try {
            await this.loadConfiguredBaseline(this.shouldApplyQueryUrlParams(hashState), Boolean(hashState.j));
          } catch (err) {
            this.showToast(`Could not load shared state: ${err instanceof Error ? err.message : String(err)}`, true);
            this.updateBaselineHeaderBadge();
          }
        })();
      },
      { signal: this.lifecycleAbort.signal },
    );

    // Inline Quick-Search / Jump Bar in the OpenAPI JSON editor header
    const quickSearchInput = document.getElementById('quick-node-search') as HTMLInputElement | null;
    const quickSearchDropdown = document.getElementById('quick-search-dropdown');
    if (quickSearchInput && quickSearchDropdown) {
      let quickSearchKeys: string[] = [];
      let quickSearchActiveIdx = -1;

      const syncQuickSearchActive = (): void => {
        const btns = quickSearchDropdown.querySelectorAll<HTMLButtonElement>('button[data-node-key]');
        btns.forEach((btn, idx) => {
          const isSelected = idx === quickSearchActiveIdx;
          btn.classList.toggle('selected', isSelected);
          if (isSelected) {
            btn.scrollIntoView({ block: 'nearest' });
          }
        });
      };

      const selectQuickSearchKey = (key: string): void => {
        quickSearchInput.value = '';
        quickSearchDropdown.classList.add('hidden');
        quickSearchKeys = [];
        quickSearchActiveIdx = -1;
        this.extractBaselineNode(key);
      };

      const updateQuickDropdown = (): void => {
        if (!this.catalog) {
          return;
        }
        const q = quickSearchInput.value.trim();
        const items = this.catalog.search(q, 'all', 25);
        if (items.length === 0) {
          quickSearchKeys = [];
          quickSearchActiveIdx = -1;
          quickSearchDropdown.innerHTML = '<div class="quick-search-empty">No matching service, path, or schema</div>';
        } else {
          quickSearchKeys = items.map((item) => item.key);
          quickSearchActiveIdx = 0;
          quickSearchDropdown.innerHTML = items
            .map((item, idx) => {
              const badge = item.kind === 'group' ? 'SERVICE' : item.kind === 'path' ? 'PATH' : 'SCHEMA';
              const selectedCls = idx === quickSearchActiveIdx ? ' selected' : '';
              return `<button class="quick-search-item${selectedCls}" type="button" data-node-key="${this.escapeHtml(item.key)}">
                <span class="node-badge kind-${item.kind}">${badge}</span>
                <span class="quick-item-key">${this.escapeHtml(item.label)}</span>
              </button>`;
            })
            .join('');
          quickSearchDropdown.querySelectorAll<HTMLButtonElement>('button[data-node-key]').forEach((btn) => {
            btn.addEventListener('mousedown', (e) => {
              e.preventDefault();
              const key = btn.dataset.nodeKey;
              if (key) {
                selectQuickSearchKey(key);
              }
            });
          });
        }
        quickSearchDropdown.classList.remove('hidden');
      };

      quickSearchInput.addEventListener('focus', updateQuickDropdown);
      quickSearchInput.addEventListener('input', updateQuickDropdown);
      quickSearchInput.addEventListener('keydown', (e) => {
        const isOpen = !quickSearchDropdown.classList.contains('hidden') && quickSearchKeys.length > 0;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!isOpen) {
            updateQuickDropdown();
          } else {
            quickSearchActiveIdx = (quickSearchActiveIdx + 1) % quickSearchKeys.length;
            syncQuickSearchActive();
          }
          return;
        }
        if (e.key === 'ArrowUp' && isOpen) {
          e.preventDefault();
          quickSearchActiveIdx = (quickSearchActiveIdx - 1 + quickSearchKeys.length) % quickSearchKeys.length;
          syncQuickSearchActive();
          return;
        }
        if (e.key === 'Enter' && isOpen) {
          e.preventDefault();
          const chosen = quickSearchKeys[quickSearchActiveIdx >= 0 ? quickSearchActiveIdx : 0];
          if (chosen) {
            selectQuickSearchKey(chosen);
          }
          return;
        }
        if (e.key === 'Escape' && !quickSearchDropdown.classList.contains('hidden')) {
          e.preventDefault();
          quickSearchDropdown.classList.add('hidden');
        }
      });
      quickSearchInput.addEventListener('blur', () => {
        window.setTimeout(() => quickSearchDropdown.classList.add('hidden'), 150);
      });
    }
    document.getElementById('editing-origin-chip')?.addEventListener('click', () => {
      this.targetHint = '';
      this.runCurrentPatch();
      this.showToast('Detached origin mapping -- merging purely by exact OpenAPI keys');
    });

    // Undo loading a baseline node and restore the previous patch
    document.getElementById('btn-undo-load')?.addEventListener('click', () => {
      if (this.previousPatchState) {
        this.nodeExtractSeq++;
        this.patchJson = this.previousPatchState.patchJson;
        this.targetHint = this.previousPatchState.targetHint;
        this.clearUndoState();
        this.syncInputsFromState();
        this.runCurrentPatch(false);
        this.showToast('Restored previous patch in editor');
      }
    });

    // Jump to next changed line in OpenAPI JSON editor
    document.getElementById('btn-jump-openapi-change')?.addEventListener('click', () => {
      const sorted = Array.from(this.openApiChangedLines).sort((a, b) => a - b);
      if (sorted.length === 0) {
        return;
      }
      const targetLine = sorted[this.openApiChangeCursor % sorted.length]!;
      this.openApiChangeCursor = (this.openApiChangeCursor + 1) % sorted.length;
      this.scrollPatchEditorToLine(targetLine, true, true);
      this.jumpFromOpenApiLineToCode(targetLine);
    });

    // Mid-splitter collapse/expand chevron button
    document.getElementById('btn-resizer-collapse')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setFullWidthDiff(!this.fullWidthDiff);
    });

    // Draggable splitter between Left OpenAPI Pane and Right Diff Pane (with snap-to-collapse)
    const resizer = document.getElementById('pane-resizer');
    const workspace = document.querySelector('.workspace') as HTMLElement | null;
    if (resizer && workspace) {
      let dragging = false;
      resizer.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement | null)?.closest('#btn-resizer-collapse')) {
          return;
        }
        e.preventDefault();
        dragging = true;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      });
      window.addEventListener(
        'mousemove',
        (e) => {
          if (!dragging) {
            return;
          }
          const rect = workspace.getBoundingClientRect();
          const rawPct = ((e.clientX - rect.left) / rect.width) * 100;
          if (rawPct < 15) {
            // Snap-to-collapse when dragged below 15% width (VS Code / JetBrains style)
            this.setFullWidthDiff(true);
            return;
          }
          if (this.fullWidthDiff) {
            this.setFullWidthDiff(false);
          }
          const pct = Math.min(72, Math.max(22, rawPct));
          workspace.style.setProperty('--left-pane-width', `${pct.toFixed(1)}%`);
        },
        { signal: this.lifecycleAbort.signal },
      );
      window.addEventListener(
        'mouseup',
        () => {
          if (dragging) {
            dragging = false;
            resizer.classList.remove('dragging');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
          }
        },
        { signal: this.lifecycleAbort.signal },
      );
      resizer.addEventListener('dblclick', () => {
        if (this.fullWidthDiff) {
          this.setFullWidthDiff(false);
        }
        workspace.style.removeProperty('--left-pane-width');
      });
    }
    // Set current editor OpenAPI spec as the active Before baseline
    document.getElementById('btn-set-as-baseline')?.addEventListener('click', async () => {
      const raw = this.patchJson.trim();
      if (!raw) {
        this.showToast('Paste an OpenAPI JSON or YAML spec in the editor first', true);
        return;
      }
      try {
        const parsed = this.parseJsonOrYamlObject(raw);
        if (typeof parsed.openapi !== 'string' || typeof parsed.paths !== 'object' || parsed.paths === null) {
          this.showToast('Baseline must be a complete OpenAPI document with "openapi" and "paths"', true);
          return;
        }
        const normalizedJson = JSON.stringify(parsed);
        this.baselineMode = 'inline';
        this.customBaselineJson = JSON.stringify(parsed);
        this.clearUndoState();
        const title = this.extractSpecTitle(parsed) ?? 'Custom Spec';
        this.baselineLabel = `Custom Baseline (${title})`;
        this.syncBaselineSelectUi();
        this.syncInputsFromState();
        if (!(await this.loadBaselineBytes(utf8Encoder.encode(normalizedJson), 0, true))) {
          return;
        }
        await this.runCurrentPatchAsync(false);
        this.showToast(`Set "${title}" as the active baseline -- edit the spec to see Before/After diffs`);
      } catch (err) {
        this.showToast(`Invalid OpenAPI spec: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    });

    // Baseline mode selector in topbar
    const baselineSelect = document.getElementById('baseline-mode-select') as HTMLSelectElement | null;
    baselineSelect?.addEventListener('change', async () => {
      const val = baselineSelect.value;
      if (val === 'cloudflare') {
        const opSeq = ++this.asyncLoadSeq;
        this.clearUndoState();
        const prevBaselineMode = this.baselineMode;
        const prevBaselineLabel = this.baselineLabel;
        const prevCustomBaselineJson = this.customBaselineJson;
        const prevPatchJson = this.patchJson;
        const prevTargetHint = this.targetHint;
        this.baselineMode = 'cloudflare';
        this.customBaselineJson = '';
        if (prevBaselineMode === 'none' && this.patchJson.trim() === STANDALONE_STARTER_SPEC.trim()) {
          this.patchJson = '';
          this.targetHint = '';
          this.syncInputsFromState();
        }
        try {
          const ok = await this.loadConfiguredBaseline(false, false, opSeq);
          if (ok && opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.showToast('Switched to Cloudflare api-schemas baseline');
          }
        } catch (err) {
          if (opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.baselineMode = prevBaselineMode;
            this.baselineLabel = prevBaselineLabel;
            this.customBaselineJson = prevCustomBaselineJson;
            this.patchJson = prevPatchJson;
            this.targetHint = prevTargetHint;
            this.syncBaselineSelectUi();
            this.syncInputsFromState();
            this.updateBaselineHeaderBadge();
            this.showToast(
              `Could not load Cloudflare baseline: ${err instanceof Error ? err.message : String(err)}`,
              true,
            );
          }
        }
      } else if (val === 'none') {
        const opSeq = ++this.asyncLoadSeq;
        this.clearUndoState();
        this.baselineMode = 'none';
        this.customBaselineJson = '';
        let hasStandaloneDoc = false;
        try {
          const parsed = this.patchJson.trim() ? this.parseJsonOrYamlObject(this.patchJson) : null;
          hasStandaloneDoc = Boolean(parsed && typeof parsed.openapi === 'string' && parsed.paths);
        } catch {
          hasStandaloneDoc = false;
        }
        if (!hasStandaloneDoc) {
          this.patchJson = STANDALONE_STARTER_SPEC;
          this.targetHint = '';
        }
        this.syncInputsFromState();
        this.baselineLabel = 'No Baseline (Standalone Spec)';
        const cleared = await this.clearBaselineInWasm(opSeq);
        if (!cleared || opSeq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
          return;
        }
        await this.runCurrentPatchAsync(false);
        if (opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
          this.showToast('Switched to Standalone Spec Mode (no baseline)');
        }
      } else if (val === 'custom') {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        const candidateUrl =
          window.prompt('Enter custom baseline OpenAPI JSON/YAML URL:', urlInput?.value.trim() ?? '')?.trim() ?? '';
        if (!candidateUrl) {
          this.syncBaselineSelectUi();
          return;
        }
        const opSeq = ++this.asyncLoadSeq;
        this.clearUndoState();
        const prevBaselineMode = this.baselineMode;
        const prevBaselineLabel = this.baselineLabel;
        const prevCustomBaselineJson = this.customBaselineJson;
        this.baselineMode = candidateUrl;
        try {
          const ok = await this.loadConfiguredBaseline(false, false, opSeq);
          if (ok && opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.showToast(`Loaded custom baseline from ${candidateUrl}`);
          }
        } catch (err) {
          if (opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.baselineMode = prevBaselineMode;
            this.baselineLabel = prevBaselineLabel;
            this.customBaselineJson = prevCustomBaselineJson;
            this.setStatus('', false);
            this.syncBaselineSelectUi();
            this.updateBaselineHeaderBadge();
            this.showToast(
              `Could not load custom baseline URL: ${err instanceof Error ? err.message : String(err)}`,
              true,
            );
          }
        }
      }
    });

    // Toggle YAML <-> JSON & Format & Clear Patch buttons
    document.getElementById('btn-toggle-yaml-json')?.addEventListener('click', () => {
      const raw = this.patchJson.trim();
      if (!raw) {
        this.showToast('Editor is empty -- load or paste an OpenAPI snippet first', true);
        return;
      }
      try {
        const parsed = this.parseJsonOrYamlObject(raw);
        const isCurrentlyJson = raw.startsWith('{');
        this.nodeExtractSeq++;
        this.patchJson = isCurrentlyJson
          ? stringifyYaml(parsed, { indent: 2, lineWidth: 0 }).trimEnd()
          : JSON.stringify(parsed, null, 2);
        this.syncInputsFromState();
        this.runCurrentPatch(false);
        this.showToast(isCurrentlyJson ? 'Converted OpenAPI editor to YAML' : 'Converted OpenAPI editor to JSON');
      } catch (err) {
        this.showToast(`Could not convert: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    });

    document.getElementById('btn-format-patch')?.addEventListener('click', () => {
      const raw = this.patchJson.trim();
      if (!raw) {
        return;
      }
      try {
        const parsed = this.parseJsonOrYamlObject(raw);
        const isCurrentlyYaml = !raw.startsWith('{');
        this.nodeExtractSeq++;
        this.patchJson = isCurrentlyYaml
          ? stringifyYaml(parsed, { indent: 2, lineWidth: 0 }).trimEnd()
          : JSON.stringify(parsed, null, 2);
        this.syncInputsFromState();
        this.runCurrentPatch(false);
      } catch (err) {
        this.showToast(`Invalid syntax: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    });

    document.getElementById('btn-clear-patch')?.addEventListener('click', () => {
      this.asyncLoadSeq++;
      this.nodeExtractSeq++;
      this.patchJson = '';
      this.targetHint = '';
      this.clearUndoState();
      this.syncInputsFromState();
      this.runCurrentPatch(false);
    });
    // Examples dropdown (Swagger Editor / TS Playground pattern)
    const exampleSelect = document.getElementById('example-select') as HTMLSelectElement | null;
    if (exampleSelect) {
      exampleSelect.innerHTML =
        `<option value="">Examples...</option>` +
        PATCH_SCENARIOS.map((s) => `<option value="${s.id}">${this.escapeHtml(s.label)}</option>`).join('');
      exampleSelect.addEventListener('change', () => {
        const chosenId = exampleSelect.value;
        exampleSelect.value = '';
        if (!chosenId) {
          return;
        }
        const sc = PATCH_SCENARIOS.find((s) => s.id === chosenId);
        if (sc) {
          this.applyScenario(sc);
        }
      });
    }

    // Primary plugin tabs (`cf` CLI & TypeScript SDK) + More Targets select
    const activatePlugin = (pid: number) => {
      this.activePluginId = pid;
      this.normalizeViewModeForPlugin();
      const customSection = document.getElementById('custom-plugin-section');
      if (customSection) {
        customSection.classList.toggle('hidden', pid !== PLUGIN_CUSTOM_JS);
        this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
      }
      this.renderPluginTabsAndDiffBar();
      if (pid === PLUGIN_CUSTOM_JS && !(globalThis as Record<string, unknown>).__forgeTs) {
        this.setStatus('Loading TypeScript compiler...', true);
        void loadTypeScriptCompiler()
          .catch(() => undefined)
          .then(() => {
            this.cachedPreparedCustomPlugin = null;
            if (this.activePluginId === PLUGIN_CUSTOM_JS) {
              this.runCurrentPatch(true);
            }
          });
        return;
      }
      this.runCurrentPatch(true);
    };
    document.querySelectorAll<HTMLButtonElement>('.plugin-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const pid = Number(tab.dataset.plugin ?? '0');
        activatePlugin(pid);
      });
    });

    const morePluginSelect = document.getElementById('more-plugin-select') as HTMLSelectElement | null;
    morePluginSelect?.addEventListener('change', () => {
      if (morePluginSelect.value !== '') {
        activatePlugin(Number(morePluginSelect.value));
      }
    });

    // Custom TS plugin editor & presets
    const customEditor = document.getElementById('custom-plugin-editor') as HTMLTextAreaElement | null;
    const customGutter = document.getElementById('custom-plugin-gutter');
    if (customEditor) {
      customEditor.value = this.customPluginCode;
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
      customEditor.addEventListener('input', () => {
        this.customPluginCode = customEditor.value;
        this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
        clearTimeout(this.patchDebounceTimer);
        this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(true), 250);
      });
      customEditor.addEventListener('scroll', () => {
        if (customGutter) {
          customGutter.scrollTop = customEditor.scrollTop;
        }
      });
    }

    const presetSelect = document.getElementById('custom-plugin-preset') as HTMLSelectElement | null;
    if (presetSelect) {
      presetSelect.innerHTML = CUSTOM_PLUGIN_PRESETS.map(
        (p) => `<option value="${p.id}">${this.escapeHtml(p.label)}</option>`,
      ).join('');
      presetSelect.addEventListener('change', () => {
        const found = CUSTOM_PLUGIN_PRESETS.find((p) => p.id === presetSelect.value);
        if (found) {
          this.customPluginCode = found.code;
          this.syncInputsFromState();
          this.runCurrentPatch();
        }
      });
    }

    // Upload custom plugin file (.ts / .js)
    const uploadPluginInput = document.getElementById('upload-plugin-input') as HTMLInputElement | null;
    // Viewport-only syntax highlighting when scrolling the diff/code viewer
    const viewerBody = document.getElementById('viewer-body');
    viewerBody?.addEventListener(
      'scroll',
      () => {
        if (this.viewerScrollRaf) {
          return;
        }
        this.viewerScrollRaf = window.requestAnimationFrame(() => {
          this.viewerScrollRaf = 0;
          if (this.virtualViewerState) {
            this.updateVirtualViewerOnScroll(viewerBody);
          } else {
            this.highlightVisibleRows(viewerBody);
          }
        });
      },
      { passive: true },
    );
    // Click in Generated Code/Diff row -> Jump to corresponding line in OpenAPI JSON editor
    viewerBody?.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('button, a, input, textarea, select')) {
        return;
      }
      const row = target.closest<HTMLTableRowElement>('tr.diff-row');
      if (!row || row.classList.contains('hunk')) {
        return;
      }
      const clickedLn = target.closest<HTMLTableCellElement>('td.ln');
      const clickedCell =
        target.closest<HTMLTableCellElement>('td.code') ??
        (clickedLn?.nextElementSibling?.matches('td.code')
          ? (clickedLn.nextElementSibling as HTMLTableCellElement)
          : null);
      this.jumpFromCodeToOpenApi(row, clickedCell);
    });
    uploadPluginInput?.addEventListener('change', async () => {
      const f = uploadPluginInput.files?.[0];
      if (!f) {
        return;
      }
      try {
        this.customPluginCode = await f.text();
        this.activePluginId = PLUGIN_CUSTOM_JS;
        document.getElementById('custom-plugin-section')?.classList.remove('hidden');
        this.syncInputsFromState();
        await loadTypeScriptCompiler().catch(() => undefined);
        await this.runCurrentPatchAsync();
        this.showToast(`Loaded custom plugin ${f.name}`);
      } finally {
        uploadPluginInput.value = '';
      }
    });

    // Unified JSON/YAML upload (auto-detects full spec vs. service bundle / schema / path patch)
    const uploadJsonInput = document.getElementById('upload-json-input') as HTMLInputElement | null;
    uploadJsonInput?.addEventListener('change', async () => {
      const f = uploadJsonInput.files?.[0];
      if (!f) {
        return;
      }
      try {
        const text = await f.text();
        await this.handleUploadedOrFetchedJsonText(text, f.name);
      } catch (err) {
        this.showToast(`Invalid JSON or YAML: ${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        uploadJsonInput.value = '';
      }
    });
    // Load from URL form (?url=...)
    const loadUrlForm = document.getElementById('load-url-form') as HTMLFormElement | null;
    const loadUrlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
    loadUrlForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const u = loadUrlInput?.value.trim() ?? '';
      if (!u) {
        return;
      }
      const ok = await this.loadFromUrl(u);
      if (ok) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('before');
        nextUrl.searchParams.delete('after');
        nextUrl.searchParams.set('url', u);
        nextUrl.hash = '';
        window.history.replaceState(null, '', nextUrl.toString());
      }
    });

    // File tree filter, delegated click, & progressive scroll
    const fileFilter = document.getElementById('file-filter-input') as HTMLInputElement | null;
    fileFilter?.addEventListener('input', () => {
      this.fileFilterQuery = fileFilter.value;
      this.renderFileTree();
    });
    const fileTreeList = document.getElementById('file-tree-list');
    fileTreeList?.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) {
        return;
      }
      const moreBtn = target.closest<HTMLElement>('[data-tree-more]');
      if (moreBtn) {
        this.appendMoreFileTreeRows();
        return;
      }
      const rowBtn = target.closest<HTMLButtonElement>('button[data-file-path]');
      if (rowBtn) {
        const nextPath = rowBtn.dataset.filePath ?? null;
        if (nextPath === this.selectedFilePath) {
          return;
        }
        this.selectedFilePath = nextPath;
        this.expandedDiffRanges = [];
        if (!this.updateSelectedFileInTree()) {
          this.renderFileTree();
        }
        this.renderViewer();
      }
    });
    fileTreeList?.addEventListener(
      'scroll',
      () => {
        if (
          fileTreeList.scrollTop + fileTreeList.clientHeight >= fileTreeList.scrollHeight - 240 &&
          fileTreeList.querySelector('[data-tree-more]')
        ) {
          this.appendMoreFileTreeRows();
        }
      },
      { passive: true },
    );
    document.getElementById('btn-all-files')?.addEventListener('click', () => {
      this.changedFilesOnly = false;
      this.ensureValidSelectedFile();
      this.renderAll();
    });

    document.getElementById('btn-changed-only')?.addEventListener('click', () => {
      this.changedFilesOnly = !this.changedFilesOnly;
      this.ensureValidSelectedFile();
      this.renderAll();
    });
    // Diff / Code view mode buttons
    document.querySelectorAll<HTMLButtonElement>('.view-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = btn.dataset.mode as 'unified' | 'split' | 'after' | 'before' | 'try-ts' | 'try-cli' | undefined;
        if (m) {
          this.viewMode = m;
          this.autoSwitchedToAfter = false;
          this.renderViewer();
        }
      });
    });

    document.getElementById('btn-expand-all-diff')?.addEventListener('click', () => {
      this.fullContextDiff = !this.fullContextDiff;
      if (!this.fullContextDiff) {
        this.expandedDiffRanges = [];
      }
      this.renderViewer();
    });

    // Edit OpenAPI Source for currently selected SDK file
    document.getElementById('btn-edit-file-source')?.addEventListener('click', () => {
      if (!this.selectedFilePath) {
        return;
      }
      this.extractBaselineNode(`file:${this.selectedFilePath}`);
    });

    // Copy current file / diff content
    document.getElementById('btn-copy-file')?.addEventListener('click', async () => {
      if (!this.currentResult) {
        return;
      }
      const file = this.currentResult.files.find((f) => f.path === this.selectedFilePath);
      if (!file) {
        return;
      }
      if (this.viewMode === 'before' && file.status === 'added') {
        this.showToast(`${file.path} did not exist in Before (added by patch)`, true);
        return;
      }
      if (this.viewMode === 'after' && file.status === 'deleted') {
        this.showToast(`${file.path} was deleted in After`, true);
        return;
      }
      const text =
        this.viewMode === 'before'
          ? file.getBeforeContent()
          : file.status === 'deleted'
            ? file.getBeforeContent()
            : file.getContent();
      if (await this.copyTextToClipboard(text)) {
        this.showToast(`Copied ${file.path} to clipboard`);
      }
    });

    // Share URL & Copy GitHub Markdown buttons
    document.getElementById('btn-share-url')?.addEventListener('click', async () => {
      const { url, omittedLargeBaseline, omittedCustomPluginCode } = await this.buildShareUrl();
      if (!omittedLargeBaseline) {
        window.history.replaceState(null, '', url);
      }
      if (!(await this.copyTextToClipboard(url))) {
        return;
      }
      const notes: string[] = [];
      if (omittedLargeBaseline) {
        notes.push(
          'custom baseline exceeds 48 KB compressed limit and was omitted; use ?baseline=<url> or encode-link.mjs --embed-out to share large baselines',
        );
      }
      if (omittedCustomPluginCode) {
        notes.push('custom plugin code is kept local and omitted from shared URLs');
      }
      if (notes.length > 0) {
        this.showToast(`Copied Share URL (${url.length.toLocaleString()} chars) -- ${notes.join('; ')}`, true);
      } else {
        this.showToast(`Copied compressed Share URL (${url.length.toLocaleString()} chars)`);
      }
    });
    document.getElementById('btn-copy-markdown')?.addEventListener('click', async () => {
      if (!this.currentResult) {
        return;
      }
      const { url, omittedLargeBaseline, omittedCustomPluginCode } = await this.buildShareUrl();
      if (!omittedLargeBaseline) {
        window.history.replaceState(null, '', url);
      }
      const selectedFile = this.currentResult.files.find((f) => f.path === this.selectedFilePath) ?? null;
      const md = formatGitHubMarkdown({
        shareUrl: url,
        pluginId: this.activePluginId,
        result: this.currentResult,
        selectedFile,
      });
      if (!(await this.copyTextToClipboard(md))) {
        return;
      }
      const notes: string[] = [];
      if (omittedLargeBaseline) {
        notes.push('custom baseline exceeds 48 KB compressed limit and was omitted from share link');
      }
      if (omittedCustomPluginCode) {
        notes.push('custom plugin code omitted from share link');
      }
      if (notes.length > 0) {
        this.showToast(`Copied Markdown (${md.length.toLocaleString()} chars) -- ${notes.join('; ')}`, true);
      } else {
        this.showToast(`Copied GitHub PR/Issue Markdown (${md.length.toLocaleString()} chars)`);
      }
    });

    // Baseline Node / Service Bundle Explorer Modal
    document.getElementById('baseline-badge')?.addEventListener('click', () => {
      this.openNodeModal();
    });
    document.getElementById('btn-close-node-modal')?.addEventListener('click', () => {
      this.closeNodeModal();
    });
    document.getElementById('node-modal-backdrop')?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement)?.id === 'node-modal-backdrop') {
        this.closeNodeModal();
      }
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') {
          const modal = document.getElementById('node-modal-backdrop');
          if (modal && !modal.classList.contains('hidden')) {
            e.preventDefault();
            this.closeNodeModal();
          }
        }
      },
      { signal: this.lifecycleAbort.signal },
    );

    const nodeSearchInput = document.getElementById('node-modal-search') as HTMLInputElement | null;
    nodeSearchInput?.addEventListener('input', () => {
      this.nodeModalQuery = nodeSearchInput.value;
      this.renderNodeModalList();
    });

    document.querySelectorAll<HTMLButtonElement>('.node-kind-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.kind as 'all' | 'group' | 'path' | 'schema' | undefined;
        if (k) {
          this.nodeModalFilterKind = k;
          document.querySelectorAll('.node-kind-tab').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          this.renderNodeModalList();
        }
      });
    });
  }

  private async copyTextToClipboard(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall back to execCommand below for restricted/non-HTTPS contexts
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) {
        return true;
      }
    } catch {
      // Clipboard completely unavailable
    }
    this.showToast('Clipboard write blocked by browser — copy manually from the address bar or editor', true);
    return false;
  }
  private async buildShareUrl(): Promise<{
    url: string;
    omittedLargeBaseline: boolean;
    omittedCustomPluginCode: boolean;
  }> {
    const MAX_SHARE_URL_LENGTH = 48_000;
    const hasInlineBaseline = this.baselineMode === 'inline' && Boolean(this.customBaselineJson);
    const shareUrl = new URL(window.location.href);
    const hasQueryBeforeAfter = Boolean(
      shareUrl.searchParams.get('before') && (shareUrl.searchParams.get('after') ?? shareUrl.searchParams.get('url')),
    );
    const buildCandidateUrl = async (
      encodedBaseline: ShareableState['b'],
      bj: string | undefined,
      j: string | undefined,
      keepBeforeAfter: boolean,
    ): Promise<string> => {
      const candidateUrl = new URL(window.location.href);
      const hash = await encodeShareHash({
        p: this.activePluginId,
        b: encodedBaseline,
        bj,
        j,
        h: this.targetHint || undefined,
        f: this.selectedFilePath || undefined,
        v: this.viewMode,
        d: this.changedFilesOnly || undefined,
        cmd: this.viewMode === 'try-cli' ? this.cliSandbox.getCommandText() || undefined : undefined,
      });
      candidateUrl.hash = hash;
      if (!keepBeforeAfter) {
        candidateUrl.searchParams.delete('baseline');
        candidateUrl.searchParams.delete('before');
        candidateUrl.searchParams.delete('after');
        candidateUrl.searchParams.delete('url');
      }
      return candidateUrl.href;
    };

    let url: string;
    let omittedLargeBaseline = false;
    if (hasInlineBaseline) {
      const withInline = await buildCandidateUrl('inline', this.customBaselineJson, this.patchJson, false);
      if (withInline.length <= MAX_SHARE_URL_LENGTH) {
        url = withInline;
      } else {
        omittedLargeBaseline = true;
        if (hasQueryBeforeAfter) {
          url = await buildCandidateUrl('inline', undefined, '', true);
        } else {
          let patchIsStandalone = false;
          try {
            const trimmed = this.patchJson.trim();
            if (trimmed) {
              patchIsStandalone = this.isStandaloneOpenApiSpec(this.parseJsonOrYamlObject(trimmed));
            }
          } catch {
            patchIsStandalone = false;
          }
          url = await buildCandidateUrl(
            patchIsStandalone ? 'none' : undefined,
            undefined,
            patchIsStandalone ? this.patchJson : undefined,
            false,
          );
        }
      }
    } else {
      const encodedBaseline = this.baselineMode !== 'cloudflare' ? this.baselineMode : undefined;
      url = await buildCandidateUrl(encodedBaseline, undefined, this.patchJson, false);
    }
    return {
      url,
      omittedLargeBaseline,
      omittedCustomPluginCode: this.activePluginId === PLUGIN_CUSTOM_JS,
    };
  }
  private openNodeModal(): void {
    const modal = document.getElementById('node-modal-backdrop');
    if (!modal) {
      return;
    }
    modal.classList.remove('hidden');
    const titleEl = modal.querySelector('.modal-title');
    if (titleEl) {
      const label = this.baselineLabel || 'Active Baseline';
      titleEl.textContent = `Extract Node or Service Group from ${label}`;
    }
    this.renderNodeModalList();
    const search = document.getElementById('node-modal-search') as HTMLInputElement | null;
    search?.focus();
  }

  private closeNodeModal(): void {
    document.getElementById('node-modal-backdrop')?.classList.add('hidden');
  }

  private renderNodeModalList(): void {
    const listEl = document.getElementById('node-modal-list');
    const countEl = document.getElementById('node-modal-count');
    if (!listEl || !this.catalog) {
      return;
    }

    const items = this.catalog.search(this.nodeModalQuery, this.nodeModalFilterKind, 300);
    if (countEl) {
      countEl.textContent = `Showing ${items.length} of ${this.catalog.totalNodes.toLocaleString()} baseline nodes (${this.catalog.groupsCount} service groups · ${this.catalog.pathsCount.toLocaleString()} paths · ${this.catalog.schemasCount.toLocaleString()} schemas)`;
    }

    listEl.innerHTML = items
      .map((item: BaselineNodeItem) => {
        const kindBadge =
          item.kind === 'group'
            ? '<span class="node-badge kind-group">SERVICE / GROUP</span>'
            : item.kind === 'path'
              ? '<span class="node-badge kind-path">PATH ITEM</span>'
              : '<span class="node-badge kind-schema">SCHEMA</span>';
        const subMeta =
          item.kind === 'group'
            ? `${item.subCount} operations`
            : item.kind === 'path'
              ? `${item.subCount} method(s) · group: ${this.escapeHtml(item.group || 'root')}`
              : `${item.subCount} prop(s) · prefix: ${this.escapeHtml(item.group || 'shared')}`;
        return `<button class="node-modal-row" data-node-key="${this.escapeHtml(item.key)}">
          <div class="node-row-main">
            ${kindBadge}
            <code class="node-row-key">${this.escapeHtml(item.label)}</code>
          </div>
          <span class="node-row-meta">${subMeta}</span>
        </button>`;
      })
      .join('');

    listEl.querySelectorAll<HTMLButtonElement>('button[data-node-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.nodeKey;
        if (key) {
          this.extractBaselineNode(key);
        }
      });
    });
  }

  private updateBaselineHeaderBadge(wasmMs?: number): void {
    const badge = document.getElementById('baseline-badge') as HTMLButtonElement | null;
    const quickWrap = document.getElementById('quick-search-wrap');
    const hasCatalog = Boolean(this.catalog && this.baselineMode !== 'none');
    quickWrap?.classList.toggle('hidden', !hasCatalog);
    if (!badge) {
      return;
    }
    badge.dataset.mode = this.baselineMode;
    if (!hasCatalog || !this.catalog) {
      badge.disabled = true;
      badge.innerHTML =
        this.baselineMode === 'none'
          ? `<span class="dot-muted"></span> <strong>Standalone Mode</strong> (No Baseline)`
          : `<span class="dot-muted"></span> <strong>Baseline Unavailable</strong>`;
      return;
    }
    badge.disabled = false;
    const timing = wasmMs !== undefined ? ` · ${wasmMs}ms` : '';
    badge.innerHTML = `<span class="dot-online"></span> <strong class="baseline-badge-label">${this.escapeHtml(this.baselineLabel)} ·</strong> <span>${this.catalog.groupsCount} groups · ${this.catalog.pathsCount.toLocaleString()} paths · ${this.catalog.schemasCount.toLocaleString()} schemas${timing}</span> <span class="badge-browse-cue">Browse</span>`;
  }

  private renderAll(): void {
    this.renderPatchDetectionBar();
    this.renderDiagnosticsPanel();
    this.renderPluginTabsAndDiffBar();
    this.renderFileTree();
    this.renderViewer();
  }

  private renderPatchDetectionBar(): void {
    const kindEl = document.getElementById('detected-kind-badge');
    const summaryEl = document.getElementById('detected-target-summary');
    const originChip = document.getElementById('editing-origin-chip');
    const changePill = document.getElementById('btn-jump-openapi-change');
    const r = this.currentResult;
    if (!kindEl || !summaryEl || !r) {
      return;
    }

    if (r.patchedIntoBaseline) {
      kindEl.textContent = r.detectedNodeKindLabel;
      kindEl.className = 'detected-badge active-patch';
    } else {
      kindEl.textContent = 'Full Baseline';
      kindEl.className = 'detected-badge baseline-only';
    }
    summaryEl.textContent = r.targetSummary;

    if (originChip) {
      if (this.targetHint && this.targetHint !== '+') {
        const cleanLabel = this.targetHint
          .split('|')
          .map((s) => s.replace(/^(?:group|file):/, '').replace('->', ' → '))
          .join(', ');
        originChip.textContent = `Editing: ${cleanLabel} ×`;
        originChip.classList.remove('hidden');
      } else {
        originChip.classList.add('hidden');
      }
    }

    // Compute which lines in the left OpenAPI JSON editor changed relative to the baseline
    this.computeOpenApiChangedLines(r.patchedIntoBaseline);
    if (changePill) {
      const count = this.openApiChangedLines.size;
      if (r.patchedIntoBaseline && count > 0) {
        const sorted = Array.from(this.openApiChangedLines).sort((a, b) => a - b);
        const previewLines = sorted
          .slice(0, 3)
          .map((ln) => `L${ln}`)
          .join(', ');
        changePill.textContent = `${count} line${count === 1 ? '' : 's'} changed (${previewLines}${sorted.length > 3 ? '…' : ''}) ▾`;
        changePill.classList.remove('hidden');
      } else {
        changePill.classList.add('hidden');
      }
    }
  }

  private computeOpenApiChangedLines(isPatched: boolean): void {
    this.openApiChangedLines.clear();
    this.openApiErrorLines.clear();
    const rawTrimmed = this.patchJson.trim();
    if (!rawTrimmed) {
      this.renderPatchEditorGutterAndBackdrop();
      return;
    }
    if (isPatched && this.lastCounterpartJson) {
      const isYaml = !rawTrimmed.startsWith('{');
      let parsedPatchObj: unknown = null;
      try {
        parsedPatchObj = this.parseJsonOrYamlObject(rawTrimmed);
      } catch {
        // Keep raw while user is mid-keystroke
      }
      let baseText = this.lastCounterpartJson;
      if (parsedPatchObj !== null) {
        try {
          const baseVal = JSON.parse(baseText) as unknown;
          const aligned = this.alignBaselineWithPatch(baseVal, parsedPatchObj);
          baseText = isYaml
            ? stringifyYaml(aligned, { indent: 2, lineWidth: 0 }).trimEnd()
            : JSON.stringify(aligned, null, 2);
        } catch {
          // Keep raw baseText
        }
      }
      const diff = computeUnifiedDiff(baseText, this.patchJson, 0);
      for (const d of diff) {
        if (d.type === 'add' && d.newLine !== undefined) {
          this.openApiChangedLines.add(d.newLine);
        }
      }
    }

    // Also mark error diagnostic lines in `this.openApiErrorLines`
    for (const d of this.currentResult?.diagnostics ?? []) {
      if (d.severity === 'error') {
        const errLine = this.resolveDiagnosticEditorLine(d);
        if (errLine > 0) {
          this.openApiErrorLines.add(errLine);
        }
      }
    }

    this.renderPatchEditorGutterAndBackdrop();

    // Auto-scroll the OpenAPI editor to the first changed line when a new scenario/MR link loads
    const patchSig = `${this.patchJson.length}:${this.patchJson.slice(0, 120)}`;
    if (this.openApiChangedLines.size > 0 && this.lastAutoScrolledPatchHash !== patchSig) {
      this.lastAutoScrolledPatchHash = patchSig;
      const firstLine = Math.min(...this.openApiChangedLines);
      this.openApiChangeCursor = 0;
      window.requestAnimationFrame(() => this.scrollPatchEditorToLine(firstLine, false));
    }
  }

  private alignBaselineWithPatch(baseVal: unknown, patchVal: unknown): unknown {
    if (!baseVal || !patchVal || typeof baseVal !== 'object' || typeof patchVal !== 'object') {
      return baseVal;
    }
    if (Array.isArray(baseVal) || Array.isArray(patchVal)) {
      return baseVal;
    }
    const bObj = baseVal as Record<string, unknown>;
    const pObj = patchVal as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(pObj)) {
      if (k in bObj) {
        out[k] = this.alignBaselineWithPatch(bObj[k], pObj[k]);
      }
    }
    return out;
  }

  private jumpFromOpenApiToCode(patchEditor: HTMLTextAreaElement): void {
    const pos = patchEditor.selectionStart ?? 0;
    const line1Based = patchEditor.value.slice(0, pos).split('\n').length;
    this.jumpFromOpenApiLineToCode(line1Based);
  }

  private jumpFromOpenApiLineToCode(line1Based: number): void {
    if (!this.currentResult || this.viewMode === 'try-cli' || this.viewMode === 'try-ts') {
      return;
    }
    const lines = this.patchJson.split('\n');
    const clickedLine = lines[line1Based - 1] ?? '';
    const candidateKeys: string[] = [];
    const keyMatch = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./~-]+))\s*:/.exec(clickedLine);
    const valMatch = /:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(clickedLine);
    const structuralKeys = new Set([
      'openapi',
      'info',
      'paths',
      'components',
      'schemas',
      'properties',
      'items',
      'allOf',
      'oneOf',
      'anyOf',
      'responses',
      'content',
      'application/json',
      'schema',
      'parameters',
      'requestBody',
      'type',
      'description',
      'required',
      'enum',
      'example',
      'default',
      'title',
    ]);
    const matchedKey = keyMatch?.[1] ?? keyMatch?.[2] ?? keyMatch?.[3];
    if (matchedKey && !structuralKeys.has(matchedKey)) {
      candidateKeys.push(matchedKey);
    }
    const matchedVal = valMatch?.[1] ?? valMatch?.[2] ?? valMatch?.[3];
    if (matchedVal && matchedVal.length >= 3) {
      const v = matchedVal.replace(/^#\/components\/schemas\//, '');
      candidateKeys.push(v);
    }
    for (let i = line1Based - 2; i >= Math.max(0, line1Based - 60); i--) {
      const m = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./~-]+))\s*:\s*(?:\{|$)/.exec(lines[i] ?? '');
      const ancestorKey = m?.[1] ?? m?.[2] ?? m?.[3];
      if (ancestorKey && !structuralKeys.has(ancestorKey)) {
        candidateKeys.push(ancestorKey);
        if (candidateKeys.length >= 4) {
          break;
        }
      }
    }
    if (candidateKeys.length === 0) {
      return;
    }

    const needles: string[] = [];
    for (const raw of candidateKeys) {
      const clean = raw.replace(/^[a-z0-9-]+_/, '');
      for (const variant of [raw, clean]) {
        const words = variant
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .split(/[^A-Za-z0-9]+/)
          .filter(Boolean)
          .map((w) => w.toLowerCase());
        if (words.length === 0) {
          continue;
        }
        const camel = words.map((w, idx) => (idx === 0 ? w : w[0]!.toUpperCase() + w.slice(1))).join('');
        const pascal = words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
        const kebab = `--${words.join('-')}`;
        if (variant.length >= 3) {
          needles.push(`${variant}:`, `${variant}?:`, variant);
        }
        if (camel.length >= 3) {
          needles.push(kebab, `${camel}:`, `${camel}?:`, pascal, camel);
        }
      }
    }

    const viewerBody = document.getElementById('viewer-body');
    if (!viewerBody) {
      return;
    }

    const highlightRowInViewer = (): boolean => {
      if (this.virtualViewerState) {
        let matchedIdx = -1;
        for (const needle of needles) {
          matchedIdx = this.virtualViewerState.findLineIndex(needle, true);
          if (matchedIdx >= 0) {
            break;
          }
        }
        if (matchedIdx < 0) {
          for (const needle of needles) {
            matchedIdx = this.virtualViewerState.findLineIndex(needle, false);
            if (matchedIdx >= 0) {
              break;
            }
          }
        }
        if (matchedIdx >= 0) {
          const vh = viewerBody.clientHeight || 500;
          viewerBody.scrollTop = Math.max(0, matchedIdx * 20 - Math.max(80, Math.floor(vh * 0.35)));
          this.renderVirtualViewerSlice(viewerBody, true);
          viewerBody.querySelectorAll('.jump-highlight').forEach((el) => el.classList.remove('jump-highlight'));
          const vRow = viewerBody.querySelector<HTMLTableRowElement>(`tr[data-vrow="${matchedIdx}"]`);
          if (vRow) {
            vRow.classList.add('jump-highlight');
            window.setTimeout(() => vRow.classList.remove('jump-highlight'), 1800);
          }
          return true;
        }
        return false;
      }
      const rows = Array.from(viewerBody.querySelectorAll<HTMLTableRowElement>('tr.diff-row:not(.hunk)'));
      for (const needle of needles) {
        const matchedRow =
          rows.find(
            (r) =>
              (r.classList.contains('add') ||
                r.classList.contains('del') ||
                Boolean(r.querySelector('td.add, td.del'))) &&
              r.textContent?.includes(needle),
          ) ?? rows.find((r) => r.textContent?.includes(needle));
        if (matchedRow) {
          viewerBody.querySelectorAll('.jump-highlight').forEach((el) => el.classList.remove('jump-highlight'));
          matchedRow.classList.add('jump-highlight');
          matchedRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
          window.setTimeout(() => matchedRow.classList.remove('jump-highlight'), 1800);
          return true;
        }
      }
      return false;
    };

    if (highlightRowInViewer()) {
      return;
    }

    const changedFiles = this.currentResult.files.filter((f) => f.status !== 'unchanged');
    for (const file of changedFiles) {
      if (file.path === this.selectedFilePath) {
        continue;
      }
      const content = file.getContent();
      if (needles.some((n) => n.length >= 4 && content.includes(n))) {
        this.selectedFilePath = file.path;
        this.renderFileTree();
        this.renderViewer();
        window.requestAnimationFrame(() => {
          highlightRowInViewer();
        });
        return;
      }
    }
  }

  private jumpFromCodeToOpenApi(row: HTMLTableRowElement, clickedCell?: HTMLTableCellElement | null): void {
    if (!this.patchJson.trim()) {
      return;
    }
    const cells = clickedCell ? [clickedCell] : Array.from(row.querySelectorAll('td.code'));
    const codeText = cells
      .map((td) => td.textContent ?? '')
      .join(' ')
      .replace(/^[+-]\s*/, '')
      .trim();
    if (!codeText) {
      return;
    }

    const tokens: string[] = [];
    const flagMatch = /--([a-z0-9-]{2,})/.exec(codeText);
    if (flagMatch) {
      tokens.push(flagMatch[1]!.replace(/-/g, '_'), flagMatch[1]!);
    }
    const propMatch = /^\s*(?:readonly\s+)?([A-Za-z0-9_]{2,})\??\s*:/.exec(codeText);
    if (propMatch) {
      const camel = propMatch[1]!;
      const snake = camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      tokens.push(snake, camel);
    }
    const typeMatch = /export\s+(?:interface|type)\s+([A-Za-z0-9_]+)/.exec(codeText);
    if (typeMatch) {
      tokens.push(typeMatch[1]!);
    }
    for (const m of codeText.matchAll(/'([A-Za-z0-9_/-]{3,})'/g)) {
      tokens.push(m[1]!, m[1]!.replace(/-/g, '_'));
    }
    for (const m of codeText.matchAll(/\b([A-Za-z][A-Za-z0-9_]{3,})\b/g)) {
      const w = m[1]!;
      if (
        ![
          'export',
          'interface',
          'type',
          'const',
          'return',
          'async',
          'Promise',
          'string',
          'number',
          'boolean',
          'Optional',
        ].includes(w)
      ) {
        tokens.push(w.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(), w);
      }
    }

    const norm = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    const lines = this.patchJson.split('\n');
    let matchedLine = 0;

    for (const tok of tokens) {
      const changedIdx = lines.findIndex(
        (ln, idx) => this.openApiChangedLines.has(idx + 1) && this.matchesOpenApiTokenOnLine(ln, tok),
      );
      if (changedIdx >= 0) {
        matchedLine = changedIdx + 1;
        break;
      }
      const anyIdx = lines.findIndex((ln) => this.matchesOpenApiTokenOnLine(ln, tok));
      if (anyIdx >= 0) {
        matchedLine = anyIdx + 1;
        break;
      }
    }

    if (matchedLine === 0) {
      for (const tok of tokens) {
        const nt = norm(tok);
        if (nt.length < 4) {
          continue;
        }
        const idx = lines.findIndex((ln) => {
          const km = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./~-]+))\s*:/.exec(ln);
          const rawKey = km?.[1] ?? km?.[2] ?? km?.[3];
          return rawKey ? norm(rawKey).endsWith(nt) || nt.endsWith(norm(rawKey)) : false;
        });
        if (idx >= 0) {
          matchedLine = idx + 1;
          break;
        }
      }
    }

    if (matchedLine > 0) {
      if (this.fullWidthDiff) {
        this.setFullWidthDiff(false);
      }
      this.scrollPatchEditorToLine(matchedLine, true);
    }
  }

  private renderDiagnosticsPanel(): void {
    const countBadge = document.getElementById('diagnostics-count-badge');
    const listEl = document.getElementById('diagnostics-list');
    const r = this.currentResult;
    if (!countBadge || !listEl || !r) {
      return;
    }

    const diags = r.diagnostics;
    const errors = diags.filter((d) => d.severity === 'error').length;
    const warnings = diags.filter((d) => d.severity === 'warning').length;
    const infos = diags.filter((d) => d.severity === 'info').length;

    if (diags.length === 0) {
      countBadge.className = 'diag-summary-badge clean';
      countBadge.textContent = r.patchedIntoBaseline
        ? `✓ 0 Conflicts in Full Picture (${r.groupsCount.toLocaleString()} groups · ${r.methodsCount.toLocaleString()} methods · ${r.modelsCount.toLocaleString()} models)`
        : `✓ 0 Diagnostics (${r.groupsCount.toLocaleString()} groups · ${r.methodsCount.toLocaleString()} methods · ${r.modelsCount.toLocaleString()} models)`;
      listEl.innerHTML = `<div class="diag-empty">No schema collisions, duplicate SDK method names, broken <code>$ref</code>s, or lint violations detected across the full OpenAPI specification.</div>`;
      return;
    }

    const parts: string[] = [];
    if (errors > 0) {
      parts.push(`${errors} error(s)`);
    }
    if (warnings > 0) {
      parts.push(`${warnings} warning(s)`);
    }
    if (infos > 0) {
      parts.push(`${infos} info`);
    }
    countBadge.className = `diag-summary-badge ${errors > 0 ? 'has-errors' : warnings > 0 ? 'has-warnings' : 'has-info'}`;
    countBadge.textContent = parts.join(' · ');

    listEl.innerHTML = diags
      .map((d) => {
        const existingNodeKey = this.pointerToNodeKey(d.relatedPointer);
        const patchNodeKey = this.pointerToNodeKey(d.jsonPointer);
        const hasBaseline = Boolean(this.currentResult?.baselineLoaded);
        const inspectTarget = !hasBaseline
          ? null
          : d.code === 'MODEL_SCOPE_SHIFT'
            ? patchNodeKey
            : d.code === 'SCHEMA_NAME_CONFLICT' || d.code === 'SDK_METHOD_CONFLICT'
              ? existingNodeKey
              : null;
        const canReplaceExisting =
          hasBaseline &&
          existingNodeKey &&
          patchNodeKey &&
          existingNodeKey !== patchNodeKey &&
          (d.code === 'SCHEMA_NAME_CONFLICT' || d.code === 'SDK_METHOD_CONFLICT');
        const replaceBtn = canReplaceExisting
          ? `<button class="btn-tiny replace-conflict-btn" data-replace-pair="${this.escapeHtml(existingNodeKey)}->${this.escapeHtml(patchNodeKey)}" title="Treat ${this.escapeHtml(patchNodeKey)} as renaming/replacing ${this.escapeHtml(existingNodeKey)} in the baseline">Replace <code>${this.escapeHtml(existingNodeKey)}</code> instead</button>`
          : d.code === 'MIN_DIFF_RENAME'
            ? `<button class="btn-tiny" data-keep-both="1" title="Do not replace ${this.escapeHtml(existingNodeKey ?? 'baseline node')} -- add as a separate node instead">Keep Both (Don't Replace)</button>`
            : '';
        const inspectBtn = inspectTarget
          ? `<button class="btn-tiny" data-extract-key="${this.escapeHtml(inspectTarget)}" title="Load this baseline node into the OpenAPI JSON Editor">Load <code>${this.escapeHtml(inspectTarget)}</code></button>`
          : '';
        const diagLine = this.resolveDiagnosticEditorLine(d);
        const clickable = Boolean(d.jsonPointer) || diagLine > 0;
        return `<div class="diag-item sev-${d.severity} ${clickable ? 'clickable-diag' : ''}" data-diag-ptr="${this.escapeHtml(d.jsonPointer)}" data-diag-line="${diagLine > 0 ? String(diagLine) : ''}" title="${clickable ? 'Click to jump to this location in the OpenAPI editor' : ''}">
          <div class="diag-header">
            <span class="sev-pill sev-${d.severity}">${d.severity.toUpperCase()}</span>
            <code class="diag-code">${this.escapeHtml(d.code)}</code>
            ${d.jsonPointer ? `<code class="diag-ptr">${this.escapeHtml(this.formatPointerForDisplay(d.jsonPointer))}</code>` : ''}
            <span class="diag-actions">${replaceBtn}${inspectBtn}</span>
          </div>
          <div class="diag-msg">${this.escapeHtml(d.message)}</div>
          ${
            d.relatedPointer
              ? `<div class="diag-related">${hasBaseline && d.message.includes('existing baseline') ? 'Conflicting baseline location' : 'Conflicting location'}: <code>${this.escapeHtml(this.formatPointerForDisplay(d.relatedPointer))}</code></div>`
              : ''
          }
        </div>`;
      })
      .join('');

    // Click on a diagnostic item -> jump to and focus the offending line in `#patch-editor`
    listEl.querySelectorAll<HTMLElement>('.diag-item.clickable-diag').forEach((itemEl) => {
      itemEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement | null)?.closest('button')) {
          return;
        }
        const ptr = itemEl.dataset.diagPtr ?? '';
        const explicitLine = Number(itemEl.dataset.diagLine ?? '0');
        const line = ptr ? this.resolvePointerToEditorLine(ptr) : explicitLine;
        const resolvedLine = line > 0 ? line : explicitLine;
        if (resolvedLine > 0) {
          if (this.fullWidthDiff) {
            this.setFullWidthDiff(false);
          }
          this.scrollPatchEditorToLine(resolvedLine, true, true);
        }
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('button[data-replace-pair]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pair = btn.dataset.replacePair;
        if (!pair) {
          return;
        }
        const parts = this.targetHint ? this.targetHint.split('|').filter((p) => p.length > 0 && p !== '+') : [];
        if (!parts.includes(pair)) {
          parts.push(pair);
        }
        this.targetHint = parts.join('|');
        this.runCurrentPatch();
        this.showToast(`Replaced ${pair.replace('->', ' with ')} in baseline`);
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('button[data-extract-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.extractKey;
        if (k) {
          this.extractBaselineNode(k);
        }
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('button[data-keep-both]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.targetHint = '+';
        this.runCurrentPatch();
        this.showToast('Kept both nodes in baseline (disabled rename replacement)');
      });
    });
  }

  private matchesOpenApiTokenOnLine(ln: string, tok: string): boolean {
    if (!tok) {
      return false;
    }
    if (ln.includes(`"${tok}"`) || ln.includes(`'${tok}'`)) {
      return true;
    }
    const trimmed = ln.trimStart().replace(/^-\s+/, '');
    if (trimmed === `${tok}:` || trimmed.startsWith(`${tok}: `)) {
      return true;
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx >= 0) {
      const keyPart = trimmed
        .slice(0, colonIdx)
        .trim()
        .replace(/^["']|["']$/g, '');
      const valPart = trimmed
        .slice(colonIdx + 1)
        .replace(/\s+#.*$/, '')
        .trim()
        .replace(/,$/, '')
        .trim()
        .replace(/^["']|["']$/g, '');
      if (valPart === tok) {
        return true;
      }
      if (keyPart === 'operationId' && (valPart.endsWith(`.${tok}`) || valPart.endsWith(`_${tok}`))) {
        return true;
      }
    }
    return false;
  }

  private resolveDiagnosticEditorLine(d: PlaygroundDiagnostic): number {
    if (d.jsonPointer) {
      const ptrLine = this.resolvePointerToEditorLine(d.jsonPointer);
      if (ptrLine > 0) {
        return ptrLine;
      }
    }
    const lineMatch = /\bat line (\d+)\b/i.exec(d.message);
    if (lineMatch) {
      const parsed = Number(lineMatch[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        const totalLines = this.patchJson.split('\n').length;
        return Math.min(parsed, Math.max(1, totalLines));
      }
    }
    return 0;
  }

  private resolvePointerToEditorLine(ptr: string): number {
    if (!ptr || !this.patchJson.trim()) {
      return 0;
    }
    const segments = ptr.split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const lines = this.patchJson.split('\n');
    // Walk from the most specific segment backward to find the deepest matching line in `#patch-editor`
    let minLineIdx = 0;
    let matchedAny = false;
    for (const seg of segments) {
      if (seg === 'paths' || seg === 'components' || seg === 'schemas' || seg === 'properties' || /^\d+$/.test(seg)) {
        continue;
      }
      const cleanSeg = seg.replace(/^[a-z0-9-]+_/, '');
      const foundIdx = lines.findIndex((ln, idx) => {
        if (idx < minLineIdx) {
          return false;
        }
        return (
          this.matchesOpenApiTokenOnLine(ln, seg) || (cleanSeg !== seg && this.matchesOpenApiTokenOnLine(ln, cleanSeg))
        );
      });
      if (foundIdx >= 0) {
        minLineIdx = foundIdx;
        matchedAny = true;
      }
    }
    return matchedAny ? minLineIdx + 1 : 1;
  }

  private updatePatchAutocomplete(editor: HTMLTextAreaElement, typedChar: string, force = false): void {
    const popup = document.getElementById('patch-ac-popup');
    if (!popup) {
      return;
    }
    const isPopupOpen = !popup.classList.contains('hidden');
    // Trigger on identifier/path/quote/colon characters, or on Backspace when popup is already open
    if (!force && !isPopupOpen && !/^[A-Za-z0-9_$/#:"'-]$/.test(typedChar)) {
      popup.classList.add('hidden');
      this.patchAcItems = [];
      return;
    }

    const pos = editor.selectionStart ?? 0;
    const val = editor.value;
    const lineStart = pos > 0 ? val.lastIndexOf('\n', pos - 1) + 1 : 0;
    const curLine = val.slice(lineStart, pos);
    const items: Array<{ insert: string; label: string; kind: string; detail: string; isRef: boolean }> = [];

    // Case 1: Typing a `$ref` schema target (`"$ref": "#/components/schemas/...` or `$ref: '#/components/schemas/...`)
    const refMatch = /(?:"\$ref"|'\$ref'|\$ref)\s*:\s*["']?(?:#\/components\/schemas\/)?([A-Za-z0-9_./~-]*)$/.exec(
      curLine,
    );
    if (refMatch) {
      const escapeRefSegment = (seg: string): string => seg.replace(/~/g, '~0').replace(/\//g, '~1');
      const unescapeRefSegment = (seg: string): string => seg.replace(/~1/g, '/').replace(/~0/g, '~');
      const rawQuery = refMatch[1] ?? '';
      const query = unescapeRefSegment(rawQuery);
      const queryLower = query.toLowerCase();
      const rawQueryLower = rawQuery.toLowerCase();
      const seen = new Set<string>();
      if (this.catalog) {
        const matches = this.catalog.search(query, 'schema', 20);
        for (const m of matches) {
          seen.add(m.key);
          items.push({
            insert: `#/components/schemas/${escapeRefSegment(m.key)}`,
            label: m.key,
            kind: 'schema $ref',
            detail: `${m.subCount} prop(s) · ${m.group || 'shared'}`,
            isRef: true,
          });
        }
      }
      // Also suggest schemas defined inline in the current editor document (works in Standalone Mode too)
      let inlineNames = this.editorSchemaNames;
      const tryExtractInlineSchemas = (src: string): string[] | null => {
        try {
          const parsed = this.parseJsonOrYamlObject(src);
          const schemas = (parsed.components as Record<string, unknown> | undefined)?.schemas;
          if (schemas && typeof schemas === 'object' && !Array.isArray(schemas)) {
            return Object.keys(schemas as Record<string, unknown>);
          }
        } catch {
          return null;
        }
        return null;
      };
      if (val.length <= 32_768) {
        const lineEndIdx = val.indexOf('\n', pos);
        const withoutCurLine = `${lineStart > 0 ? val.slice(0, lineStart - 1) : ''}\n${lineEndIdx >= 0 ? val.slice(lineEndIdx + 1) : ''}`;
        const parsedNames = tryExtractInlineSchemas(val) ?? tryExtractInlineSchemas(withoutCurLine);
        if (parsedNames) {
          inlineNames = parsedNames;
          this.editorSchemaNames = parsedNames;
        }
      }
      for (const name of inlineNames) {
        const escaped = escapeRefSegment(name);
        if (
          !seen.has(name) &&
          (!queryLower || name.toLowerCase().includes(queryLower) || escaped.toLowerCase().includes(rawQueryLower))
        ) {
          seen.add(name);
          items.push({
            insert: `#/components/schemas/${escaped}`,
            label: name,
            kind: 'schema $ref',
            detail: 'inline schema',
            isRef: true,
          });
        }
      }
    } else {
      // Case 2: Typing an OpenAPI / `x-forge-*` property key (including YAML sequence items like `- x-forge-*`)
      const keyMatch = /^\s*(?:-\s+)?["']?([A-Za-z0-9_$-]*)$/.exec(curLine);
      const prefix = keyMatch ? keyMatch[1]!.toLowerCase() : '';
      if (force || (keyMatch && prefix.length >= 1)) {
        const catalogKeys: Array<{ key: string; kind: string; detail: string }> = [
          {
            key: 'x-forge-group-name',
            kind: 'extension',
            detail: 'SDK & CLI command group path (string or string[])',
          },
          {
            key: 'x-forge-method-name',
            kind: 'extension',
            detail: 'SDK method & CLI subcommand name (e.g. "list", "create")',
          },
          {
            key: 'x-forge-model-name',
            kind: 'extension',
            detail: 'Override generated SDK model/type name to resolve collisions',
          },
          {
            key: 'x-forge-skip',
            kind: 'extension',
            detail: 'Exclude operation, schema, or property from SDK & CLI generation (boolean)',
          },
          {
            key: 'x-forge-hidden',
            kind: 'extension',
            detail: 'Hide operation from CLI help listings while keeping it callable (boolean)',
          },
          {
            key: 'x-forge-availability',
            kind: 'extension',
            detail: 'Lifecycle stage: alpha, beta, preview, generally-available, or deprecated',
          },
          {
            key: 'x-forge-parameter-name',
            kind: 'extension',
            detail: 'Override SDK parameter/flag name',
          },
          {
            key: 'x-forge-property-name',
            kind: 'extension',
            detail: 'Override SDK object property field name',
          },
          {
            key: 'x-forge-commands',
            kind: 'extension',
            detail: 'Top-level CLI command group aliases, descriptions & ordering',
          },
          {
            key: 'x-forge-require-confirmation',
            kind: 'extension',
            detail: 'Prompt message before running destructive CLI command (--force)',
          },
          {
            key: 'x-forge-sensitive',
            kind: 'extension',
            detail: 'Mark field as a secret/token (boolean)',
          },
          {
            key: 'x-forge-aliases',
            kind: 'extension',
            detail: 'Expose one operation under multiple SDK/CLI methods (array)',
          },
          {
            key: 'x-public-prefix',
            kind: 'extension',
            detail: 'Service bundle schema prefix in info block',
          },
          {
            key: '$ref',
            kind: 'openapi',
            detail: 'Reference a schema in #/components/schemas/<Name>',
          },
          {
            key: 'operationId',
            kind: 'openapi',
            detail: 'Unique operation identifier',
          },
          {
            key: 'description',
            kind: 'openapi',
            detail: 'Markdown description for SDK JSDoc and CLI --help',
          },
          {
            key: 'properties',
            kind: 'openapi',
            detail: 'Object schema properties map',
          },
          {
            key: 'required',
            kind: 'openapi',
            detail: 'Array of required property names',
          },
        ];
        for (const c of catalogKeys) {
          if (!prefix || c.key.toLowerCase().includes(prefix)) {
            items.push({
              insert: c.key,
              label: c.key,
              kind: c.kind,
              detail: c.detail,
              isRef: false,
            });
          }
        }
      }
    }

    this.patchAcItems = items.slice(0, 16);
    this.patchAcIndex = 0;
    if (this.patchAcItems.length === 0) {
      popup.classList.add('hidden');
      return;
    }

    const curLineIdx = lineStart > 0 ? this.countLinesFast(val.slice(0, lineStart - 1)) : 0;
    const curCol = curLine.length;
    const topPx = Math.min(200, Math.max(24, (curLineIdx + 1) * 18 - editor.scrollTop + 8));
    const leftPx = Math.min(240, Math.max(12, curCol * 7.2));
    popup.style.top = `${topPx}px`;
    popup.style.left = `${leftPx}px`;
    this.renderPatchAcMenu(editor, popup);
  }

  private renderPatchAcMenu(editor: HTMLTextAreaElement, popup: HTMLElement): void {
    if (this.patchAcItems.length === 0) {
      popup.classList.add('hidden');
      return;
    }
    popup.innerHTML = this.patchAcItems
      .map(
        (item, idx) =>
          `<button class="ts-ac-item ${idx === this.patchAcIndex ? 'selected' : ''}" type="button" data-idx="${idx}">
            <span><strong>${this.escapeHtml(item.label)}</strong> <small>(${this.escapeHtml(item.kind)})</small></span>
            <span class="ts-ac-detail">${this.escapeHtml(item.detail)}</span>
          </button>`,
      )
      .join('');
    popup.classList.remove('hidden');
    popup.querySelector<HTMLElement>('.ts-ac-item.selected')?.scrollIntoView({ block: 'nearest' });
    popup.querySelectorAll<HTMLButtonElement>('button.ts-ac-item').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const idx = Number(btn.dataset.idx ?? '0');
        const chosen = this.patchAcItems[idx];
        if (chosen) {
          this.applyPatchCompletion(editor, popup, chosen);
        }
      });
    });
  }

  private applyPatchCompletion(
    editor: HTMLTextAreaElement,
    popup: HTMLElement,
    chosen: { insert: string; isRef: boolean },
  ): void {
    const pos = editor.selectionStart ?? 0;
    const before = editor.value.slice(0, pos);
    const after = editor.value.slice(pos);
    const tokenMatch = chosen.isRef ? /[A-Za-z0-9_./#~%-]*$/.exec(before) : /[A-Za-z0-9_$-]*$/.exec(before);
    const replaceStart = pos - (tokenMatch ? tokenMatch[0].length : 0);
    const trailingMatch = chosen.isRef ? /^[A-Za-z0-9_./#~%-]*/.exec(after) : /^[A-Za-z0-9_$-]*/.exec(after);
    const replaceEnd = pos + (trailingMatch ? trailingMatch[0].length : 0);
    editor.value = editor.value.slice(0, replaceStart) + chosen.insert + editor.value.slice(replaceEnd);
    const nextCursor = replaceStart + chosen.insert.length;
    editor.setSelectionRange(nextCursor, nextCursor);
    this.patchJson = editor.value;
    popup.classList.add('hidden');
    this.patchAcItems = [];
    this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
    clearTimeout(this.patchDebounceTimer);
    this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(true), 180);
  }

  private handlePatchAutocompleteKeydown(editor: HTMLTextAreaElement, e: KeyboardEvent): boolean {
    const popup = document.getElementById('patch-ac-popup');
    if (!popup || popup.classList.contains('hidden') || this.patchAcItems.length === 0) {
      return false;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.patchAcIndex = (this.patchAcIndex + 1) % this.patchAcItems.length;
      this.renderPatchAcMenu(editor, popup);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.patchAcIndex = (this.patchAcIndex - 1 + this.patchAcItems.length) % this.patchAcItems.length;
      this.renderPatchAcMenu(editor, popup);
      return true;
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      const chosen = this.patchAcItems[this.patchAcIndex];
      if (chosen) {
        this.applyPatchCompletion(editor, popup, chosen);
      }
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      popup.classList.add('hidden');
      this.patchAcItems = [];
      return true;
    }
    return false;
  }

  private formatPointerForDisplay(ptr: string): string {
    if (!ptr) {
      return '';
    }
    if (ptr.startsWith('/paths/')) {
      const rest = ptr.slice('/paths/'.length);
      const slashIdx = rest.indexOf('/');
      const rawPath = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      const decodedPath = rawPath.replace(/~1/g, '/').replace(/~0/g, '~');
      const tail =
        slashIdx >= 0
          ? rest
              .slice(slashIdx + 1)
              .replace(/~1/g, '/')
              .replace(/~0/g, '~')
          : '';
      return tail ? `${decodedPath} → ${tail}` : decodedPath;
    }
    return ptr.replace(/~1/g, '/').replace(/~0/g, '~');
  }

  private pointerToNodeKey(ptr: string): string | null {
    if (!ptr) {
      return null;
    }
    if (ptr.startsWith('/components/schemas/')) {
      const rest = ptr.slice('/components/schemas/'.length);
      const schemaKey = rest.split('/')[0];
      return schemaKey ? schemaKey.replace(/~1/g, '/').replace(/~0/g, '~') : null;
    }
    if (ptr.startsWith('/paths/')) {
      const rest = ptr.slice('/paths/'.length);
      const encodedPath = rest.split('/')[0];
      return encodedPath ? encodedPath.replace(/~1/g, '/').replace(/~0/g, '~') : null;
    }
    return null;
  }

  private normalizeViewModeForPlugin(): void {
    if (this.activePluginId === PLUGIN_CF_CLI) {
      if (this.viewMode === 'try-ts') {
        this.viewMode = 'try-cli';
      }
    } else if (this.activePluginId === 0) {
      if (this.viewMode === 'try-cli') {
        this.viewMode = 'try-ts';
      }
    } else if (this.viewMode === 'try-ts' || this.viewMode === 'try-cli') {
      this.viewMode = this.currentResult && !this.currentResult.patchedIntoBaseline ? 'after' : 'unified';
    }
  }

  private renderPluginTabsAndDiffBar(): void {
    document.querySelectorAll<HTMLButtonElement>('.plugin-tab').forEach((tab) => {
      const pid = Number(tab.dataset.plugin ?? '0');
      tab.classList.toggle('active', pid === this.activePluginId);
    });
    const morePluginSelect = document.getElementById('more-plugin-select') as HTMLSelectElement | null;
    if (morePluginSelect) {
      const isSecondary = this.activePluginId === 1 || this.activePluginId === 2 || this.activePluginId === 3;
      morePluginSelect.value = isSecondary ? String(this.activePluginId) : '';
      morePluginSelect.classList.toggle('active', isSecondary);
    }
    const tryBtn = document.getElementById('btn-try-mode') as HTMLButtonElement | null;
    if (tryBtn) {
      if (this.activePluginId === PLUGIN_CF_CLI) {
        tryBtn.classList.remove('hidden');
        tryBtn.dataset.mode = 'try-cli';
        tryBtn.innerHTML = '&#9889; Try cf CLI';
        tryBtn.title =
          'Interactive dry-run simulator for cf CLI commands (flags, --help, and synthesized HTTP request)';
      } else if (this.activePluginId === 0) {
        tryBtn.classList.remove('hidden');
        tryBtn.dataset.mode = 'try-ts';
        tryBtn.innerHTML = '&#9889; Try in TS';
        tryBtn.title =
          'Open an interactive TypeScript scratchpad with live typechecking and autocomplete against the generated SDK types';
      } else {
        tryBtn.classList.add('hidden');
      }
    }
    const r = this.currentResult;
    if (!r) {
      return;
    }

    const statsEl = document.getElementById('diff-summary-stats');
    const allFilesBtn = document.getElementById('btn-all-files');
    const changedBtn = document.getElementById('btn-changed-only');
    const { addedFiles, modifiedFiles, deletedFiles, totalAddedLines, totalRemovedLines } = r.diffStats;
    const totalChanged = addedFiles + modifiedFiles + deletedFiles;
    if (statsEl) {
      if (r.patchedIntoBaseline) {
        statsEl.innerHTML = `
          <span class="stat-item"><strong>${r.files.length.toLocaleString()}</strong> total files</span>
          <span class="stat-sep">·</span>
          <span class="stat-added">+${addedFiles} added</span>
          <span class="stat-modified">~${modifiedFiles} modified</span>
          <span class="stat-deleted">-${deletedFiles} deleted</span>
          <span class="stat-sep">·</span>
          <span class="stat-lines"><span class="line-add">+${totalAddedLines}</span> / <span class="line-del">-${totalRemovedLines}</span> lines</span>
          <span class="stat-sep">·</span>
          <span class="stat-ms">${r.generateMs} ms</span>
        `;
      } else {
        statsEl.innerHTML = `
          <span class="stat-item"><strong>${r.files.length.toLocaleString()}</strong> generated files</span>
          <span class="stat-sep">·</span>
          <span class="stat-item">${r.groupsCount.toLocaleString()} groups · ${r.methodsCount.toLocaleString()} methods · ${r.modelsCount.toLocaleString()} models</span>
          <span class="stat-sep">·</span>
          <span class="stat-ms">${r.generateMs} ms</span>
        `;
      }
    }

    if (allFilesBtn) {
      allFilesBtn.classList.toggle('active', !this.changedFilesOnly);
      allFilesBtn.textContent = `All (${r.files.length.toLocaleString()})`;
    }
    if (changedBtn) {
      changedBtn.classList.toggle('active', this.changedFilesOnly);
      changedBtn.textContent = `Changed (${totalChanged})`;
    }
  }

  private formatFileTreeRowHtml(f: PlaygroundFileEntry): string {
    const isSelected = f.path === this.selectedFilePath;
    const badge =
      f.status === 'modified'
        ? `<span class="file-status-badge mod" title="Modified">+${f.addedLines} -${f.removedLines}</span>`
        : f.status === 'added'
          ? `<span class="file-status-badge add" title="Added">+${f.addedLines}</span>`
          : f.status === 'deleted'
            ? `<span class="file-status-badge del" title="Deleted">-${f.removedLines}</span>`
            : '';
    const escPath = this.escapeHtml(f.path);
    return `<button class="file-tree-row ${isSelected ? 'selected' : ''} status-${f.status}" data-file-path="${escPath}"><span class="file-row-path" title="${escPath}">${escPath}</span>${badge}</button>`;
  }

  private updateSelectedFileInTree(): boolean {
    const treeEl = document.getElementById('file-tree-list');
    if (!treeEl || !treeEl.querySelector('.file-tree-row')) {
      return false;
    }
    let foundSelected = false;
    treeEl.querySelectorAll<HTMLButtonElement>('button.file-tree-row.selected').forEach((el) => {
      if (el.dataset.filePath === this.selectedFilePath) {
        foundSelected = true;
      } else {
        el.classList.remove('selected');
      }
    });
    if (!foundSelected && this.selectedFilePath !== null) {
      const buttons = treeEl.querySelectorAll<HTMLButtonElement>('button.file-tree-row');
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i]!;
        if (btn.dataset.filePath === this.selectedFilePath) {
          btn.classList.add('selected');
          foundSelected = true;
          break;
        }
      }
      if (!foundSelected) {
        return false;
      }
    }
    return true;
  }

  private appendMoreFileTreeRows(): void {
    const treeEl = document.getElementById('file-tree-list');
    if (!treeEl || !this.currentResult) {
      return;
    }
    const files = this.getFilteredFiles();
    const prevLimit = this.fileTreeVisibleLimit;
    if (prevLimit >= files.length) {
      treeEl.querySelector('[data-tree-more]')?.remove();
      return;
    }
    const nextLimit = Math.min(files.length, prevLimit + 400);
    this.fileTreeVisibleLimit = nextLimit;
    const moreEl = treeEl.querySelector('[data-tree-more]');
    const chunkHtml = files
      .slice(prevLimit, nextLimit)
      .map((f) => this.formatFileTreeRowHtml(f))
      .join('');
    if (moreEl) {
      moreEl.insertAdjacentHTML('beforebegin', chunkHtml);
      if (nextLimit >= files.length) {
        moreEl.remove();
      } else {
        moreEl.textContent = `+ ${(files.length - nextLimit).toLocaleString()} more files (scroll or click to load more)`;
      }
    } else {
      treeEl.insertAdjacentHTML('beforeend', chunkHtml);
    }
  }

  private renderFileTree(): void {
    const treeEl = document.getElementById('file-tree-list');
    if (!treeEl || !this.currentResult) {
      return;
    }

    const files = this.getFilteredFiles();
    const contextKey = `${this.activePluginId}|${this.changedFilesOnly}|${this.fileFilterQuery.trim().toLowerCase()}|${files.length}`;
    if (contextKey !== this.fileTreeLastContextKey) {
      this.fileTreeLastContextKey = contextKey;
      this.fileTreeVisibleLimit = 300;
      treeEl.scrollTop = 0;
    }

    if (files.length === 0) {
      treeEl.innerHTML = `<div class="tree-empty">No matching files${this.changedFilesOnly ? ' (try turning off "Changed Files Only")' : ''}.</div>`;
      return;
    }

    const displayFiles = files.slice(0, this.fileTreeVisibleLimit);
    const rowsHtml = displayFiles.map((f) => this.formatFileTreeRowHtml(f)).join('');
    const moreHtml =
      files.length > displayFiles.length
        ? `<button type="button" class="tree-more" data-tree-more="1">+ ${(files.length - displayFiles.length).toLocaleString()} more files (scroll or click to load more)</button>`
        : '';
    treeEl.innerHTML = rowsHtml + moreHtml;
  }

  private renderViewer(): void {
    this.virtualViewerState = null;
    const pathEl = document.getElementById('viewer-file-path');
    const metaEl = document.getElementById('viewer-file-meta');
    const bodyEl = document.getElementById('viewer-body');
    if (!pathEl || !metaEl || !bodyEl || !this.currentResult) {
      return;
    }

    document.querySelectorAll<HTMLButtonElement>('.view-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === this.viewMode);
    });

    const file = this.currentResult.files.find((f) => f.path === this.selectedFilePath);
    if (this.viewMode === 'try-cli') {
      this.viewerLastFilePath = null;
      pathEl.textContent = file ? file.path : 'cf CLI Dry-Run';
      if (file) {
        const isChanged = file.status !== 'unchanged';
        metaEl.innerHTML = isChanged
          ? `<span class="file-status-badge ${file.status === 'modified' ? 'mod' : file.status === 'added' ? 'add' : 'del'}">${file.status.toUpperCase()} (+${file.addedLines} / -${file.removedLines})</span>`
          : `<span class="file-unchanged-label">Unchanged (${(file.contentByteLen / 1024).toFixed(1)} KB)</span>`;
      } else {
        metaEl.textContent = '';
      }
      document.getElementById('btn-expand-all-diff')?.classList.add('hidden');
      this.renderCliSandboxView(bodyEl);
      return;
    }

    if (!file) {
      this.viewerLastFilePath = null;
      pathEl.textContent = 'No file selected';
      metaEl.textContent = '';
      bodyEl.innerHTML = '<div class="viewer-empty">Select a generated SDK file from the tree on the left.</div>';
      return;
    }

    if (this.viewerLastFilePath !== file.path) {
      this.viewerLastFilePath = file.path;
      bodyEl.scrollTop = 0;
    }

    pathEl.textContent = file.path;
    const isChanged = file.status !== 'unchanged';
    metaEl.innerHTML = isChanged
      ? `<span class="file-status-badge ${file.status === 'modified' ? 'mod' : file.status === 'added' ? 'add' : 'del'}">${file.status.toUpperCase()} (+${file.addedLines} / -${file.removedLines})</span>`
      : `<span class="file-unchanged-label">Unchanged (${(file.contentByteLen / 1024).toFixed(1)} KB)</span>`;

    // Choose effective render mode
    const effectiveMode =
      this.viewMode === 'try-ts'
        ? 'try-ts'
        : !isChanged && (this.viewMode === 'unified' || this.viewMode === 'split')
          ? 'after'
          : this.viewMode;

    const expandAllBtn = document.getElementById('btn-expand-all-diff');
    if (expandAllBtn) {
      expandAllBtn.classList.toggle('hidden', effectiveMode !== 'unified' && effectiveMode !== 'split');
      expandAllBtn.classList.toggle('active', this.fullContextDiff);
      expandAllBtn.textContent = this.fullContextDiff ? 'Collapse Context' : 'Expand All Lines';
    }

    if (effectiveMode === 'try-ts') {
      void this.renderTsScratchpadView(bodyEl);
      return;
    }

    const contextLines = this.fullContextDiff ? 999_999 : 4;
    const renderHunkActions = (
      hiddenCount?: number,
      gapStart?: number,
      gapEnd?: number,
      isTrailing?: boolean,
    ): string => {
      if (!hiddenCount || hiddenCount <= 0 || gapStart === undefined || gapEnd === undefined) {
        return '';
      }
      const trailingAttr = isTrailing ? ' data-trailing="1"' : '';
      const stepBtn =
        hiddenCount > 20
          ? `<button class="hunk-expand-btn" type="button" data-gap-start="${gapStart}" data-gap-end="${gapEnd}" data-step="20"${trailingAttr} title="Expand 20 hidden lines">+20 lines</button>`
          : '';
      const hiddenLabel = hiddenCount === 1 ? '1 line' : `${hiddenCount} lines`;
      const allBtn = `<button class="hunk-expand-btn" type="button" data-gap-start="${gapStart}" data-gap-end="${gapEnd}" data-step="0"${trailingAttr} title="Expand all ${hiddenCount} hidden ${hiddenCount === 1 ? 'line' : 'lines'} in this section">Expand all (${hiddenLabel})</button>`;
      return `${stepBtn}${allBtn}`;
    };

    if (effectiveMode === 'unified') {
      const beforeText = file.status === 'added' ? '' : file.getBeforeContent();
      const afterText = file.status === 'deleted' ? '' : file.getContent();
      const diffLines = computeUnifiedDiff(beforeText, afterText, contextLines, this.expandedDiffRanges);
      if (diffLines.length === 0) {
        this.renderCodeLines(bodyEl, afterText);
        return;
      }
      if (diffLines.length > 350) {
        this.mountVirtualViewer(bodyEl, {
          tableClass: 'diff-table unified-diff',
          colCount: 3,
          totalRows: diffLines.length,
          renderRowHtml: (idx) => {
            const d = diffLines[idx]!;
            if (d.type === 'hunk') {
              const btns = renderHunkActions(d.hiddenCount, d.gapStart, d.gapEnd, d.isTrailing);
              return `<tr class="diff-row hunk" data-vrow="${idx}"><td class="ln">...</td><td class="ln">...</td><td class="code"><div class="hunk-bar">${btns}<span>${this.escapeHtml(d.text)}</span></div></td></tr>`;
            }
            const sign = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
            return `<tr class="diff-row ${d.type}" data-vrow="${idx}"><td class="ln">${d.oldLine ?? ''}</td><td class="ln">${d.newLine ?? ''}</td><td class="code" data-hl="1" data-sign="${sign}"><span class="diff-sign">${sign}</span>${highlightCodeLine(d.text)}</td></tr>`;
          },
          findLineIndex: (needle, changedOnly) => {
            for (let i = 0; i < diffLines.length; i++) {
              const d = diffLines[i]!;
              if (d.type === 'hunk') {
                continue;
              }
              if (changedOnly && d.type !== 'add' && d.type !== 'del') {
                continue;
              }
              if (d.text.includes(needle)) {
                return i;
              }
            }
            return -1;
          },
        });
        return;
      }
      bodyEl.innerHTML = `<table class="diff-table unified-diff"><tbody>${diffLines
        .map((d) => {
          if (d.type === 'hunk') {
            const btns = renderHunkActions(d.hiddenCount, d.gapStart, d.gapEnd, d.isTrailing);
            return `<tr class="diff-row hunk"><td class="ln">...</td><td class="ln">...</td><td class="code"><div class="hunk-bar">${btns}<span>${this.escapeHtml(d.text)}</span></div></td></tr>`;
          }
          const sign = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
          return `<tr class="diff-row ${d.type}">
            <td class="ln">${d.oldLine ?? ''}</td>
            <td class="ln">${d.newLine ?? ''}</td>
            <td class="code" data-hl="0" data-sign="${sign}">${this.escapeHtml(d.text)}</td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
      this.bindHunkExpandButtons(bodyEl);
      this.highlightVisibleRows(bodyEl);
    } else if (effectiveMode === 'split') {
      const beforeText = file.status === 'added' ? '' : file.getBeforeContent();
      const afterText = file.status === 'deleted' ? '' : file.getContent();
      const unified = computeUnifiedDiff(beforeText, afterText, contextLines, this.expandedDiffRanges);
      if (unified.length === 0) {
        this.renderCodeLines(bodyEl, afterText);
        return;
      }
      const splitRows = toSplitDiffRows(unified);
      if (splitRows.length > 350) {
        this.mountVirtualViewer(bodyEl, {
          tableClass: 'diff-table split-diff',
          colCount: 4,
          totalRows: splitRows.length,
          renderRowHtml: (idx) => {
            const r = splitRows[idx]!;
            if (r.isHunk) {
              const btns = renderHunkActions(r.hiddenCount, r.gapStart, r.gapEnd, r.isTrailing);
              return `<tr class="diff-row hunk" data-vrow="${idx}"><td colspan="4" class="code"><div class="hunk-bar">${btns}<span>${this.escapeHtml(r.hunkText ?? '')}</span></div></td></tr>`;
            }
            return `<tr class="diff-row" data-vrow="${idx}"><td class="ln ${r.leftType ?? ''}">${r.leftLine ?? ''}</td><td class="code split-col ${r.leftType ?? ''}" data-hl="1">${highlightCodeLine(r.leftText ?? '')}</td><td class="ln ${r.rightType ?? ''}">${r.rightLine ?? ''}</td><td class="code split-col ${r.rightType ?? ''}" data-hl="1">${highlightCodeLine(r.rightText ?? '')}</td></tr>`;
          },
          findLineIndex: (needle, changedOnly) => {
            for (let i = 0; i < splitRows.length; i++) {
              const r = splitRows[i]!;
              if (r.isHunk) {
                continue;
              }
              const isChg = r.leftType === 'del' || r.rightType === 'add';
              if (changedOnly && !isChg) {
                continue;
              }
              if ((r.leftText && r.leftText.includes(needle)) || (r.rightText && r.rightText.includes(needle))) {
                return i;
              }
            }
            return -1;
          },
        });
        return;
      }
      bodyEl.innerHTML = `<table class="diff-table split-diff"><tbody>${splitRows
        .map((r) => {
          if (r.isHunk) {
            const btns = renderHunkActions(r.hiddenCount, r.gapStart, r.gapEnd, r.isTrailing);
            return `<tr class="diff-row hunk"><td colspan="4" class="code"><div class="hunk-bar">${btns}<span>${this.escapeHtml(r.hunkText ?? '')}</span></div></td></tr>`;
          }
          return `<tr class="diff-row">
            <td class="ln ${r.leftType ?? ''}">${r.leftLine ?? ''}</td>
            <td class="code split-col ${r.leftType ?? ''}" data-hl="0">${this.escapeHtml(r.leftText ?? '')}</td>
            <td class="ln ${r.rightType ?? ''}">${r.rightLine ?? ''}</td>
            <td class="code split-col ${r.rightType ?? ''}" data-hl="0">${this.escapeHtml(r.rightText ?? '')}</td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
      this.bindHunkExpandButtons(bodyEl);
      this.highlightVisibleRows(bodyEl);
    } else if (effectiveMode === 'before') {
      if (file.status === 'added') {
        bodyEl.innerHTML = `<div class="viewer-empty"><code>${this.escapeHtml(file.path)}</code> was added by this patch and did not exist in the baseline (Before). Switch to <strong>After</strong> or <strong>Unified</strong> to inspect it.</div>`;
        return;
      }
      this.renderCodeLines(bodyEl, file.getBeforeContent());
    } else {
      if (file.status === 'deleted') {
        bodyEl.innerHTML = `<div class="viewer-empty"><code>${this.escapeHtml(file.path)}</code> was deleted by this patch and no longer exists in After. Switch to <strong>Before</strong> or <strong>Unified</strong> to inspect the removed file.</div>`;
        return;
      }
      this.renderCodeLines(bodyEl, file.getContent());
    }
  }
  private bindHunkExpandButtons(container: HTMLElement): void {
    container.querySelectorAll<HTMLButtonElement>('button.hunk-expand-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gapStart = Number(btn.dataset.gapStart ?? '0');
        const gapEnd = Number(btn.dataset.gapEnd ?? '0');
        const step = Number(btn.dataset.step ?? '0');
        const isTrailing = btn.dataset.trailing === '1';
        if (step <= 0 || gapEnd - gapStart + 1 <= step) {
          this.expandedDiffRanges.push([gapStart, gapEnd]);
        } else if (isTrailing) {
          // Expand `step` lines downward from the top of the trailing hunk
          this.expandedDiffRanges.push([gapStart, Math.min(gapEnd, gapStart + step - 1)]);
        } else {
          // Expand `step` lines upward adjacent to the hunk
          this.expandedDiffRanges.push([Math.max(gapStart, gapEnd - step + 1), gapEnd]);
        }
        this.renderViewer();
      });
    });
  }

  private mountVirtualViewer(
    container: HTMLElement,
    spec: {
      tableClass: string;
      colCount: number;
      totalRows: number;
      renderRowHtml: (idx: number) => string;
      findLineIndex: (needle: string, changedOnly: boolean) => number;
    },
  ): void {
    this.virtualViewerState = {
      ...spec,
      renderedStart: -1,
      renderedEnd: -1,
    };
    container.innerHTML = `<table class="${spec.tableClass}"><tbody></tbody></table>`;
    this.renderVirtualViewerSlice(container, true);
  }

  private updateVirtualViewerOnScroll(container: HTMLElement): void {
    this.renderVirtualViewerSlice(container, false);
  }

  private renderVirtualViewerSlice(container: HTMLElement, force: boolean): void {
    const state = this.virtualViewerState;
    if (!state) {
      return;
    }
    const tbody = container.querySelector('tbody');
    if (!tbody) {
      return;
    }
    const rowHeight = 20;
    const overscan = 60;
    const scrollTop = container.scrollTop;
    const viewportHeight = container.clientHeight || 700;
    const visFirst = Math.max(0, Math.floor(scrollTop / rowHeight));
    const visLast = Math.min(state.totalRows - 1, Math.ceil((scrollTop + viewportHeight) / rowHeight));
    if (
      !force &&
      state.renderedStart >= 0 &&
      visFirst >= state.renderedStart + 20 &&
      visLast <= state.renderedEnd - 20
    ) {
      return;
    }
    const start = Math.max(0, visFirst - overscan);
    const end = Math.min(state.totalRows - 1, visLast + overscan);
    state.renderedStart = start;
    state.renderedEnd = end;

    const parts: string[] = [];
    if (start > 0) {
      parts.push(
        `<tr class="diff-spacer"><td colspan="${state.colCount}" style="height:${start * rowHeight}px"></td></tr>`,
      );
    }
    for (let i = start; i <= end; i++) {
      parts.push(state.renderRowHtml(i));
    }
    const trailingRows = state.totalRows - 1 - end;
    if (trailingRows > 0) {
      parts.push(
        `<tr class="diff-spacer"><td colspan="${state.colCount}" style="height:${trailingRows * rowHeight}px"></td></tr>`,
      );
    }
    tbody.innerHTML = parts.join('');
    this.bindHunkExpandButtons(tbody);
  }

  private renderCodeLines(container: HTMLElement, text: string): void {
    const lines = text.split('\n');
    if (lines.length > 350) {
      this.mountVirtualViewer(container, {
        tableClass: 'diff-table code-only',
        colCount: 2,
        totalRows: lines.length,
        renderRowHtml: (idx) =>
          `<tr class="diff-row context" data-vrow="${idx}"><td class="ln">${idx + 1}</td><td class="code" data-hl="1">${highlightCodeLine(lines[idx]!)}</td></tr>`,
        findLineIndex: (needle) => {
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]!.includes(needle)) {
              return i;
            }
          }
          return -1;
        },
      });
      return;
    }
    container.innerHTML = `<table class="diff-table code-only"><tbody>${lines
      .map(
        (line, idx) =>
          `<tr class="diff-row context"><td class="ln">${idx + 1}</td><td class="code" data-hl="0">${this.escapeHtml(line)}</td></tr>`,
      )
      .join('')}</tbody></table>`;
    this.highlightVisibleRows(container);
  }
  /**
   * Highlights only the table rows currently visible in the scroll viewport (+ overscan buffer),
   * leaving off-screen rows as plain text until scrolled into view.
   */
  private highlightVisibleRows(container: HTMLElement): void {
    const tbody = container.querySelector('tbody');
    if (!tbody) {
      return;
    }
    const rows = tbody.children;
    const totalRows = rows.length;
    if (totalRows === 0) {
      return;
    }
    const rowHeight = 19;
    const overscan = 35;
    const scrollTop = container.scrollTop;
    const viewportHeight = container.clientHeight || 700;
    const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const endRow = Math.min(totalRows - 1, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);

    for (let i = startRow; i <= endRow; i++) {
      const row = rows[i] as HTMLElement | undefined;
      if (!row) {
        continue;
      }
      const cells = row.querySelectorAll<HTMLElement>('td.code[data-hl="0"]');
      for (let c = 0; c < cells.length; c++) {
        const cell = cells[c]!;
        const raw = cell.textContent ?? '';
        const sign = cell.dataset.sign;
        cell.innerHTML =
          sign !== undefined
            ? `<span class="diff-sign">${sign}</span>${highlightCodeLine(raw)}`
            : highlightCodeLine(raw);
        cell.dataset.hl = '1';
      }
    }
  }

  private async collectTsSdkFilesForScratchpad(): Promise<TsScratchpadContext> {
    const entries: LazySdkFileEntry[] = [];
    const changedPaths = new Set<string>();
    if (!this.currentResult) {
      return { entries, changedPaths };
    }
    const populateFromEntries = (fileEntries: readonly PlaygroundFileEntry[]) => {
      for (const f of fileEntries) {
        entries.push({
          path: f.path,
          status: f.status,
          getContent: () => f.getContent(),
          getBeforeContent: () => f.getBeforeContent(),
        });
        if (f.status === 'modified' || f.status === 'added') {
          changedPaths.add(f.path);
        }
      }
    };
    if (this.activePluginId === 0) {
      populateFromEntries(this.currentResult.files);
      return { entries, changedPaths };
    }
    // Run PLUGIN_TS = 0 in the Worker (hits patched_arena_cache or baseline_arena_cache in ~1ms)
    let effectivePatchJson = this.patchJson;
    const trimmedPatch = effectivePatchJson.trim();
    if (trimmedPatch.length > 0 && !trimmedPatch.startsWith('{')) {
      try {
        effectivePatchJson = JSON.stringify(this.parseJsonOrYamlObject(trimmedPatch));
      } catch {
        // Keep raw
      }
    }
    const tsWorkerRes = await this.wasmWorker.runPatch({
      patchJson: effectivePatchJson,
      targetHint: this.targetHint,
      pluginId: 0,
      coalesce: false,
    });
    if (tsWorkerRes.superseded) {
      return { entries, changedPaths };
    }
    const tsRes = readResultArena(
      tsWorkerRes.resultBuffer,
      0,
      tsWorkerRes.resultBuffer.byteLength,
      tsWorkerRes.elapsedMs,
      0,
      true,
    );
    populateFromEntries(tsRes.files);
    return { entries, changedPaths };
  }

  private async renderTsScratchpadView(container: HTMLElement): Promise<void> {
    if (!this.tsScratchpad) {
      container.innerHTML = `<div class="viewer-empty"><span class="spinner"></span> Loading in-browser TypeScript 5.9 LanguageService (<code>ts-compiler.js</code>)...</div>`;
      try {
        const tsApi = await loadTypeScriptCompiler();
        this.tsScratchpad = new TsScratchpadService(tsApi);
      } catch (err) {
        if (this.viewMode === 'try-ts') {
          container.innerHTML = `<div class="viewer-empty">Failed to load TypeScript compiler: ${this.escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
        }
        return;
      }
      if (this.viewMode !== 'try-ts' || this.lifecycleAbort.signal.aborted) {
        return;
      }
    }
    let tsCtx: TsScratchpadContext;
    try {
      tsCtx = await this.collectTsSdkFilesForScratchpad();
    } catch (err) {
      if (this.viewMode === 'try-ts') {
        container.innerHTML = `<div class="viewer-empty">Failed to load TypeScript SDK files: ${this.escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
      }
      return;
    }
    if (this.viewMode !== 'try-ts' || this.lifecycleAbort.signal.aborted) {
      return;
    }
    const baselineIdentity = this.currentResult?.baselineLoaded ? this.catalog : Symbol('standalone');
    this.tsScratchpad.updateSdkEntries(tsCtx.entries ?? [], baselineIdentity);

    const cleanSel = this.selectedFilePath?.replace(/^\/?(?:src\/)?/, '') ?? '';
    const selSlash = cleanSel.lastIndexOf('/');
    const rawDir = selSlash > 0 ? cleanSel.slice(0, selSlash) : '';
    const groupDirKey =
      !cleanSel || rawDir === '_' || rawDir.startsWith('_/') || rawDir === 'commands' ? 'abuse_reports' : rawDir;
    const existingCode = this.tsScratchpad.getCode();
    const isUntouchedStarter = !existingCode.trim() || existingCode === this.tsScratchpadLastAutoCode;
    if (isUntouchedStarter || this.tsScratchpadGroupKey !== groupDirKey) {
      this.tsScratchpadGroupKey = groupDirKey;
      const starter = buildDefaultScratchpadCode(this.selectedFilePath, tsCtx);
      this.tsScratchpadLastAutoCode = starter;
      this.tsScratchpad.setPlaygroundCode(starter);
    }

    const code = this.tsScratchpad.getCode();
    const { diagnostics, elapsedMs } = this.tsScratchpad.check();
    const lineCount = Math.max(1, code.split('\n').length);
    const gutterLines = Array.from({ length: lineCount }, (_, i) => String(i + 1)).join('\n');

    container.innerHTML = `
      <div class="ts-scratchpad-wrap">
        <div class="ts-scratchpad-toolbar">
          <div class="ts-toolbar-left">
            <strong>TypeScript SDK Sandbox</strong>
            <span id="ts-status-pill" class="ts-status-pill ${diagnostics.length === 0 ? 'ok' : 'err'}">
              ${diagnostics.length === 0 ? `✓ 0 Type Errors (${elapsedMs} ms)` : `✗ ${diagnostics.length} Type Error(s) (${elapsedMs} ms)`}
            </span>
          </div>
          <div class="ts-toolbar-right">
            <button id="btn-ts-trigger-ac" class="btn small-btn primary-outline" type="button" title="Trigger TypeScript Autocomplete at cursor (Ctrl+Space)">Autocomplete (Ctrl+Space)</button>
            <button id="btn-ts-reset-snippet" class="btn small-btn" type="button" title="Regenerate starter snippet for the current service group">Reset Snippet</button>
          </div>
        </div>
        <div class="ts-editor-box">
          <pre id="ts-scratchpad-gutter" class="editor-gutter" aria-hidden="true">${gutterLines}</pre>
          <div class="ts-editor-stage">
            <pre id="ts-scratchpad-highlight" class="ts-highlight-layer" aria-hidden="true"></pre>
            <textarea id="ts-scratchpad-editor" class="code-textarea" spellcheck="false" autocomplete="off" autocapitalize="off">${this.escapeHtml(code)}</textarea>
            <div id="ts-ac-popup" class="ts-autocomplete-popup hidden"></div>
          </div>
        </div>
        <div id="ts-quickinfo-bar" class="ts-quickinfo-bar">Move cursor over any identifier or press Ctrl+Space to inspect its TypeScript type.</div>
        <div id="ts-diagnostics-box" class="ts-diagnostics-box ${diagnostics.length === 0 ? 'hidden' : ''}">
          ${diagnostics
            .map(
              (d) =>
                `<div class="ts-diag-row">Line ${d.line}:${d.col} -- <strong>TS${d.code}</strong>: ${this.escapeHtml(d.message)}</div>`,
            )
            .join('')}
        </div>
      </div>
    `;

    const editor = document.getElementById('ts-scratchpad-editor') as HTMLTextAreaElement | null;
    const highlightEl = document.getElementById('ts-scratchpad-highlight');
    const gutter = document.getElementById('ts-scratchpad-gutter');
    const pill = document.getElementById('ts-status-pill');
    const diagBox = document.getElementById('ts-diagnostics-box');
    const quickBar = document.getElementById('ts-quickinfo-bar');
    const acPopup = document.getElementById('ts-ac-popup');

    if (!editor || !this.tsScratchpad) {
      return;
    }
    const svc = this.tsScratchpad;
    let activeAcIndex = 0;
    let activeAcItems: TsCompletionItem[] = [];

    let lastErrorLines = new Set<number>();

    const renderHighlightLayer = (errorLines: Set<number>) => {
      lastErrorLines = errorLines;
      if (!highlightEl) {
        return;
      }
      const rawLines = editor.value.split('\n');
      const lineHeight = 19.4;
      const overscan = 35;
      const firstVisible = Math.max(0, Math.floor(editor.scrollTop / lineHeight) - overscan);
      const lastVisible = Math.min(
        rawLines.length - 1,
        Math.ceil((editor.scrollTop + (editor.clientHeight || 500)) / lineHeight) + overscan,
      );
      highlightEl.innerHTML = `${rawLines
        .map((ln, idx) => {
          const html = idx >= firstVisible && idx <= lastVisible ? highlightCodeLine(ln) : this.escapeHtml(ln);
          return errorLines.has(idx + 1) ? `<span class="ts-line-err">${html || ' '}</span>` : html;
        })
        .join('\n')}\n`;
    };

    const refreshDiagnostics = () => {
      svc.setPlaygroundCode(editor.value);
      if (gutter) {
        const cnt = Math.max(1, editor.value.split('\n').length);
        gutter.textContent = Array.from({ length: cnt }, (_, i) => String(i + 1)).join('\n');
      }
      const res = svc.check();
      const errLines = new Set<number>(res.diagnostics.map((d) => d.line));
      renderHighlightLayer(errLines);
      if (pill) {
        pill.className = `ts-status-pill ${res.diagnostics.length === 0 ? 'ok' : 'err'}`;
        pill.textContent =
          res.diagnostics.length === 0
            ? `✓ 0 Type Errors (${res.elapsedMs} ms)`
            : `✗ ${res.diagnostics.length} Type Error(s) (${res.elapsedMs} ms)`;
      }
      if (diagBox) {
        diagBox.classList.toggle('hidden', res.diagnostics.length === 0);
        diagBox.innerHTML = res.diagnostics
          .map(
            (d) =>
              `<div class="ts-diag-row">Line ${d.line}:${d.col} -- <strong>TS${d.code}</strong>: ${this.escapeHtml(d.message)}</div>`,
          )
          .join('');
      }
    };

    refreshDiagnostics();

    editor.addEventListener('scroll', () => {
      if (highlightEl) {
        highlightEl.scrollTop = editor.scrollTop;
        highlightEl.scrollLeft = editor.scrollLeft;
        renderHighlightLayer(lastErrorLines);
      }
      if (gutter) {
        gutter.scrollTop = editor.scrollTop;
      }
    });

    const updateQuickInfo = () => {
      if (!quickBar) {
        return;
      }
      svc.setPlaygroundCode(editor.value);
      const info = svc.getQuickInfo(editor.selectionStart ?? 0);
      quickBar.textContent = info || 'Move cursor over any symbol or property to inspect its TypeScript type.';
    };

    const applyCompletion = (insertText: string) => {
      if (!acPopup) {
        return;
      }
      const curPos = editor.selectionStart ?? 0;
      const before = editor.value.slice(0, curPos);
      const after = editor.value.slice(curPos);
      const wordMatch = /[A-Za-z0-9_$]*$/.exec(before);
      const replaceStart = curPos - (wordMatch ? wordMatch[0].length : 0);
      const trailingMatch = /^[A-Za-z0-9_$]*/.exec(after);
      const replaceEnd = curPos + (trailingMatch ? trailingMatch[0].length : 0);
      editor.value = editor.value.slice(0, replaceStart) + insertText + editor.value.slice(replaceEnd);
      const nextCursor = replaceStart + insertText.length;
      editor.setSelectionRange(nextCursor, nextCursor);
      acPopup.classList.add('hidden');
      activeAcItems = [];
      refreshDiagnostics();
      updateQuickInfo();
    };

    const renderAcMenu = () => {
      if (!acPopup) {
        return;
      }
      if (activeAcItems.length === 0) {
        acPopup.classList.add('hidden');
        return;
      }
      acPopup.innerHTML = activeAcItems
        .map(
          (item, idx) =>
            `<button class="ts-ac-item ${idx === activeAcIndex ? 'selected' : ''}" type="button" data-insert="${this.escapeHtml(item.name)}">
              <span><strong>${this.escapeHtml(item.name)}</strong> <small>(${this.escapeHtml(item.kind)})</small></span>
              <span class="ts-ac-detail">${this.escapeHtml(item.detail ?? '')}</span>
            </button>`,
        )
        .join('');
      acPopup.classList.remove('hidden');
      acPopup.querySelector<HTMLElement>('.ts-ac-item.selected')?.scrollIntoView({ block: 'nearest' });
      acPopup.querySelectorAll<HTMLButtonElement>('button.ts-ac-item').forEach((btn) => {
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          applyCompletion(btn.dataset.insert ?? '');
        });
      });
    };

    let acTriggerSeq = 0;

    const showCompletions = () => {
      if (!acPopup) {
        return;
      }
      acTriggerSeq++;
      svc.setPlaygroundCode(editor.value);
      const pos = editor.selectionStart ?? 0;
      const before = editor.value.slice(0, pos);
      const wordMatch = /[A-Za-z0-9_$]*$/.exec(before);
      const prefix = wordMatch ? wordMatch[0] : '';
      activeAcItems = svc.getCompletions(pos, prefix).slice(0, 18);
      activeAcIndex = 0;

      // Position popup right below the active cursor line
      const linesBefore = before.split('\n');
      const curLineIdx = linesBefore.length - 1;
      const curCol = (linesBefore[curLineIdx] ?? '').length;
      const topPx = Math.min(180, Math.max(24, (curLineIdx + 1) * 19 - editor.scrollTop + 10));
      const leftPx = Math.min(260, Math.max(12, curCol * 7.4));
      acPopup.style.top = `${topPx}px`;
      acPopup.style.left = `${leftPx}px`;

      renderAcMenu();
    };

    editor.addEventListener('input', (e) => {
      const inputEvent = e as InputEvent;
      const ch = inputEvent.data ?? '';
      const isDelete = inputEvent.inputType?.startsWith('delete') ?? false;
      const isPopupOpen = Boolean(acPopup && !acPopup.classList.contains('hidden'));
      const seqAtInput = acTriggerSeq;
      // Sync scratchpad code immediately so quick view switches never lose keystrokes,
      // and update syntax highlight synchronously before debouncing typechecks.
      svc.setPlaygroundCode(editor.value);
      renderHighlightLayer(new Set());
      clearTimeout(this.tsScratchpadDebounce);
      this.tsScratchpadDebounce = window.setTimeout(() => {
        refreshDiagnostics();
        updateQuickInfo();
        if (/^[A-Za-z0-9_.$'"]$/.test(ch) || (isDelete && isPopupOpen)) {
          showCompletions();
        } else if (seqAtInput === acTriggerSeq) {
          // Only close popup if the user did not explicitly trigger Ctrl+Space during the debounce
          acPopup?.classList.add('hidden');
          activeAcItems = [];
        }
      }, 50);
    });

    editor.addEventListener('keydown', (e) => {
      const isPopupOpen = acPopup && !acPopup.classList.contains('hidden') && activeAcItems.length > 0;
      if (isPopupOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          activeAcIndex = (activeAcIndex + 1) % activeAcItems.length;
          renderAcMenu();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          activeAcIndex = (activeAcIndex - 1 + activeAcItems.length) % activeAcItems.length;
          renderAcMenu();
          return;
        }
        if (e.key === 'Tab' || e.key === 'Enter') {
          e.preventDefault();
          const chosen = activeAcItems[activeAcIndex];
          if (chosen) {
            applyCompletion(chosen.name);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          acPopup.classList.add('hidden');
          activeAcItems = [];
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
        e.preventDefault();
        showCompletions();
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const pos = editor.selectionStart ?? 0;
        const end = editor.selectionEnd ?? pos;
        editor.value = `${editor.value.slice(0, pos)}  ${editor.value.slice(end)}`;
        editor.setSelectionRange(pos + 2, pos + 2);
        svc.setPlaygroundCode(editor.value);
        refreshDiagnostics();
      }
    });
    editor.addEventListener('click', () => {
      acPopup?.classList.add('hidden');
      updateQuickInfo();
    });
    editor.addEventListener('keyup', (e) => {
      if (e.key.startsWith('Arrow') && (!acPopup || acPopup.classList.contains('hidden'))) {
        updateQuickInfo();
      }
    });

    document.getElementById('btn-ts-trigger-ac')?.addEventListener('click', () => {
      editor.focus();
      showCompletions();
    });

    document.getElementById('btn-ts-reset-snippet')?.addEventListener('click', () => {
      this.tsScratchpadGroupKey = '';
      this.tsScratchpadLastAutoCode = '';
      svc.setPlaygroundCode('');
      void this.renderTsScratchpadView(container);
    });
  }

  private extractPatchedApiPaths(): ReadonlySet<string> {
    const out = new Set<string>();
    if (this.targetHint.startsWith('/')) {
      out.add(this.targetHint);
    }
    const trimmed = this.patchJson.trim();
    if (!trimmed) {
      return out;
    }
    try {
      const parsed = this.parseJsonOrYamlObject(trimmed);
      const paths = parsed['paths'];
      if (paths && typeof paths === 'object' && !Array.isArray(paths)) {
        for (const p of Object.keys(paths)) {
          if (p.startsWith('/')) {
            out.add(p);
          }
        }
      }
      const repPaths = parsed['x-forge-replace-paths'];
      if (repPaths && typeof repPaths === 'object' && !Array.isArray(repPaths)) {
        for (const [oldP, newP] of Object.entries(repPaths)) {
          if (oldP.startsWith('/')) {
            out.add(oldP);
          }
          if (typeof newP === 'string' && newP.startsWith('/')) {
            out.add(newP);
          }
        }
      }
    } catch {
      // Ignore partial OpenAPI edits mid-keystroke
    }
    return out;
  }

  private renderCliSandboxView(container: HTMLElement): void {
    if (this.currentResult?.okForge) {
      this.cliSandbox.updateFromArena(this.currentResult.view);
    }
    const changedPaths = new Set<string>();
    for (const f of this.currentResult?.files ?? []) {
      if (f.status === 'modified' || f.status === 'added') {
        changedPaths.add(f.path);
      }
    }
    const patchedApiPaths = this.extractPatchedApiPaths();
    const initialCmd = this.cliSandbox.syncStarterForSelection(
      this.selectedFilePath,
      this.targetHint,
      changedPaths,
      patchedApiPaths,
    );
    const quickCommands = this.cliSandbox.getQuickCommandsForContext(
      this.selectedFilePath,
      this.targetHint,
      patchedApiPaths,
      changedPaths,
    );
    const quickBarHtml =
      quickCommands.length > 0
        ? `<div class="cli-quick-bar">
            <div class="cli-quick-chips">
              <span class="cli-quick-label">Quick Commands:</span>
              ${quickCommands
                .map((cmd, idx) => {
                  const isPatched = patchedApiPaths.has(cmd.pathTemplate);
                  const shortLabel =
                    cmd.groupTokens.length > 0
                      ? `${cmd.groupTokens[cmd.groupTokens.length - 1]} ${cmd.subCommand}`
                      : cmd.subCommand;
                  return `<button type="button" class="cli-quick-chip ${isPatched ? 'patched' : ''}" data-qcmd-idx="${idx}" title="${this.escapeHtml(`${cmd.fullCommand} (${cmd.httpMethod} ${cmd.pathTemplate})`)}">${this.escapeHtml(shortLabel)}</button>`;
                })
                .join('')}
            </div>
            <span class="cli-dryrun-note">Browser Dry-Run &middot; No network requests sent</span>
          </div>`
        : '';

    container.innerHTML = `
      <div class="cli-sandbox-wrap">
        <div class="ts-scratchpad-toolbar">
          <div class="ts-toolbar-left">
            <strong>cf CLI Dry-Run</strong>
            <span id="cli-status-pill" class="ts-status-pill ok">Ready</span>
          </div>
          <div class="ts-toolbar-right">
            <button id="btn-cli-trigger-ac" class="btn small-btn primary-outline" type="button" title="Trigger CLI subcommand &amp; flag autocomplete (Tab or Ctrl+Space)">Autocomplete</button>
            <button id="btn-cli-toggle-help" class="btn small-btn" type="button" title="Toggle --help output for the current command">--help</button>
            <button id="btn-cli-copy-cmd" class="btn small-btn" type="button" title="Copy cf command to clipboard">Copy command</button>
            <button id="btn-cli-reset-cmd" class="btn small-btn" type="button" title="Reset command for the selected service group">Reset</button>
          </div>
        </div>
        ${quickBarHtml}
        <div class="cli-prompt-stage">
          <span class="cli-prompt-sigil">$</span>
          <input
            id="cli-sandbox-input"
            class="cli-prompt-input"
            type="text"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            placeholder="Type a cf command (Tab / Ctrl+Space to autocomplete, --help for usage)..."
            value="${this.escapeHtml(initialCmd)}"
          />
          <div id="cli-ac-popup" class="ts-autocomplete-popup cli-ac-popup hidden"></div>
        </div>
        <div id="cli-sandbox-output" class="cli-output-scroll"></div>
      </div>
    `;

    const inputEl = document.getElementById('cli-sandbox-input') as HTMLInputElement | null;
    const outEl = document.getElementById('cli-sandbox-output');
    const pillEl = document.getElementById('cli-status-pill');
    const acPopup = document.getElementById('cli-ac-popup');
    const toggleHelpBtn = document.getElementById('btn-cli-toggle-help');
    const copyCmdBtn = document.getElementById('btn-cli-copy-cmd') as HTMLButtonElement | null;
    if (!inputEl || !outEl) {
      return;
    }

    let activeAcItems: ReadonlyArray<CliCompletionItem> = [];
    let activeAcIndex = 0;
    let acUserNavigated = false;
    const stripHelpFlags = (raw: string): { cleaned: string; hadHelp: boolean } => {
      const cur = raw.trim();
      const { tokens } = tokenizeCommandLine(cur);
      const helpTokens: Array<{ start: number; end: number }> = [];
      for (const tok of tokens) {
        if (!tok.quotedStart && tok.value === '--') {
          break;
        }
        if (!tok.quotedStart && (tok.value === '--help' || tok.value === '-h')) {
          helpTokens.push({ start: tok.start, end: tok.end });
        }
      }
      if (helpTokens.length === 0) {
        return { cleaned: cur, hadHelp: false };
      }
      let out = cur;
      for (let idx = helpTokens.length - 1; idx >= 0; idx--) {
        const span = helpTokens[idx]!;
        out = `${out.slice(0, span.start).trimEnd()} ${out.slice(span.end).trimStart()}`.trim();
      }
      return { cleaned: out, hadHelp: true };
    };

    const renderEval = (res: CliEvalResult) => {
      const isExplicitHelp = res.kind === 'command-help' || (res.kind === 'group-help' && res.explicitHelp);
      if (toggleHelpBtn) {
        toggleHelpBtn.classList.toggle('active', isExplicitHelp);
        toggleHelpBtn.setAttribute('aria-pressed', String(isExplicitHelp));
      }
      if (copyCmdBtn) {
        const hasCommandText = inputEl.value.trim().length > 0;
        copyCmdBtn.disabled = !hasCommandText;
        copyCmdBtn.title = hasCommandText ? 'Copy cf command to clipboard' : 'Type a cf command to copy';
      }
      if (pillEl) {
        if (res.kind === 'empty') {
          pillEl.className = 'ts-status-pill err';
          pillEl.textContent = 'No Linked Spec';
        } else if (res.kind === 'unknown-command') {
          pillEl.className = 'ts-status-pill err';
          pillEl.textContent = '\u2717 Unknown Command';
        } else if (res.kind === 'group-help' || res.kind === 'command-help') {
          pillEl.className = 'ts-status-pill info';
          pillEl.textContent = '--help Output';
        } else if (res.errors.length > 0) {
          pillEl.className = 'ts-status-pill err';
          pillEl.textContent = `\u2717 ${res.errors.length} Argument Error${res.errors.length === 1 ? '' : 's'}`;
        } else if (res.confirmationPrompt !== null && !res.forceBypassed) {
          pillEl.className = 'ts-status-pill warn';
          pillEl.textContent = `\u26A0 Confirmation Gate (${res.http.method})`;
        } else {
          pillEl.className = 'ts-status-pill ok';
          pillEl.textContent = `\u2713 Valid Dry-Run (${res.http.method})`;
        }
      }

      if (res.kind === 'empty') {
        outEl.innerHTML = `<div class="cli-banner err"><strong>${this.escapeHtml(res.message)}</strong></div>`;
        return;
      }

      if (res.kind === 'group-help') {
        outEl.innerHTML = `
          <div class="cli-card">
            <div class="cli-card-header">
              <span>Group Help (${this.escapeHtml(res.group.kebabName ? `cf ${res.group.groupTokens.join(' ')}` : 'cf')})</span>
            </div>
            <div class="cli-card-body">
              <pre class="cli-code-pre cli-help-pre">${this.escapeHtml(res.helpText)}</pre>
            </div>
          </div>
        `;
        return;
      }

      if (res.kind === 'command-help') {
        outEl.innerHTML = `
          <div class="cli-card">
            <div class="cli-card-header">
              <span>Command Help (${this.escapeHtml(res.command.fullCommand)})</span>
              <button id="btn-cli-run-sample" type="button" class="btn small-btn primary-outline">Run Sample Dry-Run</button>
            </div>
            <div class="cli-card-body">
              <pre class="cli-code-pre cli-help-pre">${this.escapeHtml(res.helpText)}</pre>
            </div>
          </div>
        `;
        document.getElementById('btn-cli-run-sample')?.addEventListener('click', () => {
          const sample = buildSampleCommandString(res.command);
          this.cliSandbox.setCommandText(sample);
          inputEl.value = sample;
          renderEval(this.cliSandbox.evaluate(sample));
        });
        return;
      }

      if (res.kind === 'unknown-command') {
        const prefix = res.group.groupTokens.length === 0 ? 'cf' : `cf ${res.group.groupTokens.join(' ')}`;
        const suggestChips =
          res.suggestions.length > 0
            ? `<div class="cli-quick-chips">
                <span class="cli-quick-label">Did you mean:</span>
                ${res.suggestions
                  .map((s, idx) => {
                    const label = s.startsWith(`${prefix} `) ? s : `${prefix} ${s}`;
                    return `<button type="button" class="cli-quick-chip" data-suggest-idx="${idx}">${this.escapeHtml(label)}</button>`;
                  })
                  .join('')}
              </div>`
            : '';
        outEl.innerHTML = `
          <div class="cli-banner err">
            <strong>${this.escapeHtml(res.message)}</strong>
            ${suggestChips}
          </div>
          <div class="cli-card">
            <div class="cli-card-header">
              <span>Available Commands in ${this.escapeHtml(prefix)}</span>
            </div>
            <div class="cli-card-body">
              <pre class="cli-code-pre cli-help-pre">${this.escapeHtml(renderGroupHelpText(res.group))}</pre>
            </div>
          </div>
        `;
        outEl.querySelectorAll<HTMLButtonElement>('button[data-suggest-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.suggestIdx ?? '-1');
            const sug = res.suggestions[idx];
            if (!sug) {
              return;
            }
            const nextCmd = sug.startsWith(`${prefix} `) ? sug : `${prefix} ${sug}`;
            this.cliSandbox.setCommandText(nextCmd);
            inputEl.value = nextCmd;
            renderEval(this.cliSandbox.evaluate(nextCmd));
            inputEl.focus();
          });
        });
        return;
      }

      const banners: string[] = [];
      if (res.errors.length > 0) {
        banners.push(
          `<div class="cli-banner err">${res.errors.map((e) => `<div>\u2717 ${this.escapeHtml(e)}</div>`).join('')}</div>`,
        );
      }
      if (res.warnings.length > 0) {
        banners.push(
          `<div class="cli-banner warn">${res.warnings.map((w) => `<div>\u26A0 ${this.escapeHtml(w)}</div>`).join('')}</div>`,
        );
      }
      if (res.confirmationPrompt !== null) {
        if (!res.forceBypassed) {
          banners.push(`
            <div class="cli-banner warn">
              <div class="cli-banner-row">
                <span>\u26A0 Interactive Confirmation Gate: &ldquo;${this.escapeHtml(res.confirmationPrompt)}&rdquo; (CLI prompts before sending unless <code>--force</code> is passed)</span>
                <button id="btn-cli-add-force" type="button" class="btn small-btn">Add --force</button>
              </div>
            </div>
          `);
        } else {
          banners.push(`
            <div class="cli-banner ok">
              <span>\u2713 Confirmation gate (&ldquo;${this.escapeHtml(res.confirmationPrompt)}&rdquo;) bypassed via <code>--force</code></span>
            </div>
          `);
        }
      }

      const posRows = res.boundPositionals
        .map(
          ({ spec, value }) => `
            <div class="cli-kv-row">
              <span class="cli-kv-key">&lt;${this.escapeHtml(spec.kebabName)}&gt;</span>
              <span class="cli-kv-origin">path:${this.escapeHtml(spec.wireName)}</span>
              <span>= ${value !== undefined ? `<code>${this.escapeHtml(JSON.stringify(value))}</code>` : '<strong style="color:var(--danger)">&lt;missing&gt;</strong>'}</span>
            </div>
          `,
        )
        .join('');

      const optRows = res.boundOptions
        .map(
          ({ spec, value }) => `
            <div class="cli-kv-row">
              <span class="cli-kv-key">--${this.escapeHtml(spec.kebabName)}</span>
              <span class="cli-kv-origin">${this.escapeHtml(spec.origin)}:${this.escapeHtml(spec.wireName)}</span>
              <span>= <code>${spec.sensitive ? '&quot;&lt;redacted&gt;&quot;' : this.escapeHtml(JSON.stringify(value))}</code></span>
            </div>
          `,
        )
        .join('');

      const builtinRows: string[] = [];
      if (res.jsonFlag) {
        builtinRows.push(`
          <div class="cli-kv-row">
            <span class="cli-kv-key">--json</span>
            <span class="cli-kv-origin">output</span>
            <span>= <code>true</code> (raw JSON stdout)</span>
          </div>
        `);
      }
      if (res.jqExpr !== null) {
        builtinRows.push(`
          <div class="cli-kv-row">
            <span class="cli-kv-key">--jq</span>
            <span class="cli-kv-origin">filter</span>
            <span>= <code>${this.escapeHtml(JSON.stringify(res.jqExpr))}</code></span>
          </div>
        `);
      }

      const argsContent =
        posRows || optRows || builtinRows.length > 0
          ? `<div class="cli-kv-list">${posRows}${optRows}${builtinRows.join('')}</div>`
          : `<div class="cli-terminal-hint">No positionals or flags passed${res.command.options.length > 0 ? ` (${res.command.options.length} optional flag${res.command.options.length === 1 ? '' : 's'} available -- press Ctrl+Space or click --help)` : ''}.</div>`;
      const headersText = res.http.headers.map((h) => `${h.name}: ${h.value}`).join('\n');
      const bodySection =
        res.http.bodyJson !== null
          ? `<div class="cli-sub-label">Request Body (${this.escapeHtml(res.command.bodyMediaType ?? 'application/json')})</div>
             <pre class="cli-code-pre">${this.escapeHtml(res.http.bodyJson)}</pre>`
          : '';
      const availBadge = res.command.availability
        ? `<span class="cli-kv-origin">${this.escapeHtml(res.command.availability)}</span>`
        : '';

      outEl.innerHTML = `
        ${banners.join('')}
        <div class="cli-card">
          <div class="cli-card-header">
            <span>Synthesized HTTP Request &middot; <code>${this.escapeHtml(res.command.fullCommand)}</code></span>
            ${availBadge}
          </div>
          <div class="cli-card-body">
            <div class="cli-http-line">
              <span class="cli-method-badge cli-method-${this.escapeHtml(res.http.method)}">${this.escapeHtml(res.http.method)}</span>
              <span>${this.escapeHtml(res.http.url)}</span>
            </div>
            <div class="cli-sub-label">Headers</div>
            <pre class="cli-code-pre">${this.escapeHtml(headersText)}</pre>
            ${bodySection}
            <div class="cli-sub-label-row">
              <span class="cli-sub-label">Equivalent curl</span>
              <button id="btn-cli-copy-curl" type="button" class="btn btn-tiny" title="Copy equivalent curl command to clipboard">Copy curl</button>
            </div>
            <pre class="cli-code-pre">${this.escapeHtml(res.http.curlSnippet)}</pre>
          </div>
        </div>
        <div class="cli-card">
          <div class="cli-card-header">
            <span>Parsed CLI Arguments</span>
            <span class="cli-dryrun-note">${this.escapeHtml(res.command.pathTemplate)}</span>
          </div>
          <div class="cli-card-body">
            ${argsContent}
          </div>
        </div>
      `;

      document.getElementById('btn-cli-copy-curl')?.addEventListener('click', () => {
        void this.copyTextToClipboard(res.http.curlSnippet).then((copied) => {
          if (copied) {
            this.showToast('Copied curl snippet to clipboard');
          }
        });
      });

      document.getElementById('btn-cli-add-force')?.addEventListener('click', () => {
        const raw = inputEl.value.trimEnd();
        const { tokens } = tokenizeCommandLine(raw);
        const dashDash = tokens.find((t) => !t.quotedStart && t.value === '--');
        const nextCmd = dashDash
          ? `${raw.slice(0, dashDash.start).trimEnd()} --force ${raw.slice(dashDash.start).trimStart()}`
          : `${raw} --force`;
        this.cliSandbox.setCommandText(nextCmd);
        inputEl.value = nextCmd;
        renderEval(this.cliSandbox.evaluate(nextCmd));
      });
    };

    const renderAcMenu = () => {
      if (!acPopup || activeAcItems.length === 0) {
        acPopup?.classList.add('hidden');
        return;
      }
      acPopup.innerHTML = activeAcItems
        .map(
          (item, idx) => `
            <button class="ts-ac-item ${idx === activeAcIndex ? 'selected' : ''}" type="button" data-cli-ac-idx="${idx}">
              <span><strong>${this.escapeHtml(item.label)}</strong> <small>(${this.escapeHtml(item.kind)})</small></span>
              <span class="ts-ac-detail">${this.escapeHtml(item.detail)}</span>
            </button>
          `,
        )
        .join('');
      acPopup.classList.remove('hidden');
      acPopup.querySelector('.ts-ac-item.selected')?.scrollIntoView({ block: 'nearest' });

      acPopup.querySelectorAll<HTMLButtonElement>('button.ts-ac-item').forEach((btn) => {
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          const idx = Number(btn.dataset.cliAcIdx ?? '-1');
          const chosen = activeAcItems[idx];
          if (chosen) {
            applyCompletion(chosen);
          }
        });
      });
    };

    const applyCompletion = (chosen: CliCompletionItem) => {
      const before = inputEl.value.slice(0, chosen.replaceStart);
      const after = inputEl.value.slice(chosen.replaceEnd);
      const needsSpace =
        !chosen.insertText.endsWith('=') &&
        !chosen.insertText.endsWith(' ') &&
        (after.length === 0 || !/^\s/.test(after));
      const inserted = `${chosen.insertText}${needsSpace ? ' ' : ''}`;
      const nextVal = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      inputEl.value = nextVal;
      this.cliSandbox.setCommandText(nextVal);
      inputEl.focus();
      inputEl.setSelectionRange(nextCursor, nextCursor);
      acPopup?.classList.add('hidden');
      activeAcItems = [];
      acUserNavigated = false;
      renderEval(this.cliSandbox.evaluate(nextVal));
    };

    let acBlurTimer: number | undefined;
    const showCompletions = (autoTriggered = false) => {
      clearTimeout(acBlurTimer);
      const pos = inputEl.selectionStart ?? inputEl.value.length;
      const items = this.cliSandbox.getCompletions(inputEl.value, pos);
      if (autoTriggered && items.length === 1) {
        const only = items[0]!;
        const currentToken = inputEl.value.slice(only.replaceStart, only.replaceEnd).trim();
        if (currentToken === only.insertText.trim()) {
          activeAcItems = [];
          acUserNavigated = false;
          acPopup?.classList.add('hidden');
          return;
        }
      }
      activeAcItems = items;
      activeAcIndex = 0;
      acUserNavigated = !autoTriggered;
      renderAcMenu();
    };

    inputEl.addEventListener('input', (e) => {
      const val = inputEl.value;
      this.cliSandbox.setCommandText(val);
      renderEval(this.cliSandbox.evaluate(val));
      const ev = e as InputEvent;
      const isDelete = ev.inputType?.startsWith('delete') ?? false;
      if (!isDelete && val.trim() !== '') {
        showCompletions(true);
      } else {
        activeAcItems = [];
        acUserNavigated = false;
        acPopup?.classList.add('hidden');
      }
    });

    inputEl.addEventListener('keydown', (e) => {
      const isPopupOpen = Boolean(acPopup && !acPopup.classList.contains('hidden') && activeAcItems.length > 0);
      if (isPopupOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          acUserNavigated = true;
          activeAcIndex = (activeAcIndex + 1) % activeAcItems.length;
          renderAcMenu();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          acUserNavigated = true;
          activeAcIndex = (activeAcIndex - 1 + activeAcItems.length) % activeAcItems.length;
          renderAcMenu();
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && acUserNavigated)) {
          const chosen = activeAcItems[activeAcIndex];
          if (chosen) {
            e.preventDefault();
            applyCompletion(chosen);
          }
          return;
        }
        if (e.key === 'Enter') {
          acPopup?.classList.add('hidden');
          activeAcItems = [];
          acUserNavigated = false;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          acPopup?.classList.add('hidden');
          activeAcItems = [];
          acUserNavigated = false;
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
        e.preventDefault();
        showCompletions();
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        showCompletions();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        this.cliSandbox.recordHistory(inputEl.value);
        renderEval(this.cliSandbox.evaluate(inputEl.value));
        return;
      }
      if (e.key === 'ArrowUp') {
        const prev = this.cliSandbox.navigateHistory(-1, inputEl.value);
        if (prev !== null) {
          e.preventDefault();
          inputEl.value = prev;
          inputEl.setSelectionRange(prev.length, prev.length);
          renderEval(this.cliSandbox.evaluate(prev));
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        const next = this.cliSandbox.navigateHistory(1, inputEl.value);
        if (next !== null) {
          e.preventDefault();
          inputEl.value = next;
          inputEl.setSelectionRange(next.length, next.length);
          renderEval(this.cliSandbox.evaluate(next));
        }
      }
    });

    inputEl.addEventListener('focus', () => {
      clearTimeout(acBlurTimer);
    });

    inputEl.addEventListener('blur', () => {
      clearTimeout(acBlurTimer);
      acBlurTimer = window.setTimeout(() => {
        acPopup?.classList.add('hidden');
      }, 120);
    });

    container.querySelectorAll<HTMLButtonElement>('button[data-qcmd-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.qcmdIdx ?? '-1');
        const cmd = quickCommands[idx];
        if (!cmd) {
          return;
        }
        const sample = buildSampleCommandString(cmd);
        this.cliSandbox.setCommandText(sample);
        this.cliSandbox.recordHistory(sample);
        inputEl.value = sample;
        acPopup?.classList.add('hidden');
        renderEval(this.cliSandbox.evaluate(sample));
      });
    });

    const triggerAcBtn = document.getElementById('btn-cli-trigger-ac');
    triggerAcBtn?.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    triggerAcBtn?.addEventListener('click', () => {
      const wasFocused = document.activeElement === inputEl;
      inputEl.focus();
      if (!wasFocused) {
        const end = inputEl.value.length;
        inputEl.setSelectionRange(end, end);
      }
      const pos = inputEl.selectionStart ?? inputEl.value.length;
      if (pos === inputEl.value.length && inputEl.value.length > 0 && !/\s$/.test(inputEl.value)) {
        const currentItems = this.cliSandbox.getCompletions(inputEl.value, pos);
        const onlyExact =
          currentItems.length === 1 &&
          inputEl.value.slice(currentItems[0]!.replaceStart, currentItems[0]!.replaceEnd).trim() ===
            currentItems[0]!.insertText.trim();
        if (currentItems.length === 0 || onlyExact) {
          const withSpace = `${inputEl.value} `;
          inputEl.value = withSpace;
          this.cliSandbox.setCommandText(withSpace);
          inputEl.setSelectionRange(withSpace.length, withSpace.length);
        }
      }
      showCompletions();
    });

    toggleHelpBtn?.addEventListener('click', () => {
      const cur = inputEl.value.trim();
      const { cleaned, hadHelp } = stripHelpFlags(cur);
      const { tokens } = tokenizeCommandLine(cur);
      const dashDash = tokens.find((t) => !t.quotedStart && t.value === '--');
      let nextCmd: string;
      if (hadHelp) {
        nextCmd = cleaned || 'cf';
      } else if (!cur) {
        nextCmd = 'cf --help';
      } else if (dashDash) {
        nextCmd = `${cur.slice(0, dashDash.start).trimEnd()} --help ${cur.slice(dashDash.start).trimStart()}`;
      } else {
        nextCmd = `${cur} --help`;
      }
      this.cliSandbox.setCommandText(nextCmd);
      inputEl.value = nextCmd;
      acPopup?.classList.add('hidden');
      renderEval(this.cliSandbox.evaluate(nextCmd));
      inputEl.focus();
    });

    copyCmdBtn?.addEventListener('click', () => {
      const cmdText = inputEl.value.trim();
      if (!cmdText) {
        return;
      }
      void this.copyTextToClipboard(cmdText).then((copied) => {
        if (copied) {
          this.showToast('Copied cf command to clipboard');
        }
      });
    });

    document.getElementById('btn-cli-reset-cmd')?.addEventListener('click', () => {
      const resetCmd = this.cliSandbox.syncStarterForSelection(
        this.selectedFilePath,
        this.targetHint,
        changedPaths,
        patchedApiPaths,
        true,
      );
      inputEl.value = resetCmd;
      acPopup?.classList.add('hidden');
      renderEval(this.cliSandbox.evaluate(resetCmd));
      inputEl.focus();
    });

    renderEval(this.cliSandbox.evaluate(inputEl.value));
  }

  private setStatus(msg: string, busy: boolean, isError = false): void {
    const el = document.getElementById('status-banner');
    if (!el) {
      return;
    }
    if (!msg || (!busy && !isError)) {
      el.className = 'status-banner hidden';
      el.innerHTML = '';
      return;
    }
    el.className = `status-banner ${busy ? 'busy' : ''} ${isError ? 'error' : ''}`;
    el.innerHTML = busy
      ? `<span class="spinner"></span> <span>${this.escapeHtml(msg)}</span>`
      : `<span>${this.escapeHtml(msg)}</span>`;
  }

  private showToast(msg: string, isError = false): void {
    const toast = document.getElementById('toast-notification');
    if (!toast) {
      return;
    }
    toast.textContent = msg;
    toast.className = `toast show ${isError ? 'error' : ''}`;
    setTimeout(() => {
      toast.classList.remove('show');
    }, 2800);
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

let activePlaygroundApp: PlaygroundApp | null = null;

function mountPlaygroundIfPresent(): void {
  const marker = document.getElementById('baseline-mode-select');
  if (!marker || marker.dataset.playgroundMounted === '1') {
    return;
  }
  marker.dataset.playgroundMounted = '1';
  activePlaygroundApp?.destroy();
  const app = new PlaygroundApp();
  activePlaygroundApp = app;
  void app.init();
}

function teardownPlaygroundOnSwap(): void {
  if (activePlaygroundApp) {
    activePlaygroundApp.destroy();
    activePlaygroundApp = null;
  }
}

const winWithRegistry = window as unknown as { __forgePlaygroundLifecycleBound?: boolean };
if (!winWithRegistry.__forgePlaygroundLifecycleBound) {
  winWithRegistry.__forgePlaygroundLifecycleBound = true;
  document.addEventListener('astro:before-swap', teardownPlaygroundOnSwap);
  document.addEventListener('astro:page-load', mountPlaygroundIfPresent);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', mountPlaygroundIfPresent, { once: true });
} else {
  mountPlaygroundIfPresent();
}
