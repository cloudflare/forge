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
  type WorkerCustomPluginSpec,
} from './arena.ts';
import { computeUnifiedDiff, toSplitDiffRows } from './diff.ts';
import { CUSTOM_PLUGIN_PRESETS, PATCH_SCENARIOS } from './presets.ts';
import { formatGitHubMarkdown } from './share.ts';
import {
  buildAuthLoginHref,
  claimPlaygroundAuthToken,
  EMPTY_PLAYGROUND_CONFIG,
  fetchPlaygroundAuthStatus,
  fetchPlaygroundConfig,
  isProtectedAuthUrl,
  type PlaygroundAuthStatus,
  type PlaygroundConfig,
  type PlaygroundExampleConfig,
  type PlaygroundPluginConfig,
  resolvePluginQueryParam,
} from './config.ts';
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
import { CLI_MANIFEST_PATH, resolvePluginSandbox, type ResolvedPluginSandbox } from './sandbox.ts';
import { CliSandboxService, type CliCompletionItem, type CliEvalResult } from './cli_sandbox.ts';
import {
  buildIrExplorerSnapshot,
  renderIrExplorerHtml,
  renderFilePreviewHtml,
  selectPreviewFile,
  type PreviewSandboxTab,
} from './preview_sandbox.ts';
import {
  type CoalescedRunPatchResult,
  getSharedWasmWorkerClient,
  type LoadWasmPluginResponse,
  type WasmWorkerClient,
} from './wasm_client.ts';
import type { WorkerEventMessage } from './wasm_worker.ts';
const PLUGIN_CUSTOM_JS = 3;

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

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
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
  private activePluginId = 0;
  private baselineMode: 'none' | 'inline' | string = 'none';
  private customBaselineJson = '';
  private baselineLabel = 'No Baseline (Standalone Spec)';
  private patchJson = STANDALONE_STARTER_SPEC;
  private targetHint = '';
  private customPluginCode = CUSTOM_PLUGIN_PRESETS[0]!.code;
  private customPluginMode: 'ts' | 'wasm' = 'ts';
  private loadedWasmPlugin: LoadWasmPluginResponse | null = null;
  private wasmPluginError: string | null = null;
  private wasmPluginLoading = false;
  private wasmPluginSeq = 0;
  private playgroundConfig: PlaygroundConfig = EMPTY_PLAYGROUND_CONFIG;
  private authStatus: PlaygroundAuthStatus = { authenticated: false };
  private authToken: string | null = null;
  private authPromptVisible = false;
  private activeConfigPluginId: string | null = null;
  private pluginAutoResetFromId: string | null = null;
  private readonly loadedConfigPlugins = new Map<string, LoadWasmPluginResponse>();
  private readonly loadingConfigPlugins = new Map<string, Promise<LoadWasmPluginResponse | null>>();
  private pendingExternalWasmUrl: { url: string; origin: string } | null = null;
  private currentResult: PlaygroundResult | null = null;
  private selectedFilePath: string | null = null;
  private viewMode: 'unified' | 'split' | 'after' | 'before' | 'try' = 'after';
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
  private tsScratchpadSandboxKey = '';
  private tsScratchpadLastAutoCode = '';
  private tsScratchpadDebounce: number | undefined;
  private patchDebounceTimer: number | undefined;
  private viewerScrollRaf = 0;
  private previousPatchState: { patchJson: string; targetHint: string } | null = null;
  private changedFilesOnly = false;
  private fileFilterQuery = '';
  private nodeModalFilterKind: 'all' | 'group' | 'path' | 'schema' = 'all';
  private nodeModalQuery = '';
  private cliSandbox: CliSandboxService = new CliSandboxService();
  private cliSandboxKey = '';
  private previewActiveTab: PreviewSandboxTab | null = null;
  private previewSandboxKey = '';
  private previewIrQuery = '';
  private previewIrDebounce: number | undefined;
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
    if (this.previewIrDebounce !== undefined) {
      clearTimeout(this.previewIrDebounce);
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
  }

  async init(): Promise<void> {
    this.bindDomEvents();
    this.wasmWorker.setEventHandler((ev) => this.handleWorkerEvent(ev));
    // Start WASM streaming compilation in the background Worker immediately at t=0
    // so it overlaps with remote spec/plugin fetching.
    void this.wasmWorker.ensureReady().catch(() => undefined);
    this.setStatus('Loading Forge WASM engine...', true);

    try {
      const urlParams = new URLSearchParams(window.location.search);
      const urlBaselineParam = urlParams.get('baseline');
      const urlPluginParam = urlParams.get('plugin')?.trim() ?? '';
      if (urlBaselineParam) {
        this.baselineMode = urlBaselineParam === 'none' ? 'none' : urlBaselineParam;
        if (this.baselineMode !== 'none') {
          this.patchJson = '';
          this.syncInputsFromState();
        }
      } else {
        this.baselineMode = 'none';
      }
      this.viewMode = this.baselineMode === 'none' ? 'after' : 'unified';
      this.syncBaselineSelectUi();

      this.playgroundConfig = await fetchPlaygroundConfig(
        resolvePlaygroundAssetUrl('playground.config.json'),
        window.location.href,
        this.lifecycleAbort.signal,
      );
      const hasUrlSpecOverride = Boolean(
        urlBaselineParam || urlParams.get('before') || urlParams.get('after') || urlParams.get('url'),
      );
      if (!hasUrlSpecOverride && this.playgroundConfig.baseline) {
        this.baselineMode = this.playgroundConfig.baseline.url;
        this.baselineLabel = this.playgroundConfig.baseline.label ?? 'Configured Baseline';
        this.patchJson = '';
        this.syncInputsFromState();
        this.viewMode = 'unified';
      }
      this.syncBaselineSelectUi();
      this.populateExamplesSelect();
      this.authToken = null;
      this.authPromptVisible = false;
      if (this.playgroundConfig.auth) {
        if (this.playgroundConfig.auth.claimUrl) {
          const claimed = await claimPlaygroundAuthToken(this.playgroundConfig.auth, this.lifecycleAbort.signal);
          if (claimed.authenticated && claimed.token) {
            this.authToken = claimed.token;
            this.authStatus = {
              authenticated: true,
              ...(claimed.user ? { user: claimed.user } : {}),
            };
          } else if (this.playgroundConfig.auth.statusUrl && !this.playgroundConfig.auth.onDemand) {
            this.authStatus = await fetchPlaygroundAuthStatus(this.playgroundConfig.auth, this.lifecycleAbort.signal);
          } else {
            this.authStatus = { authenticated: false };
          }
        } else if (this.playgroundConfig.auth.statusUrl) {
          this.authStatus = await fetchPlaygroundAuthStatus(this.playgroundConfig.auth, this.lifecycleAbort.signal);
        } else {
          this.authStatus = { authenticated: false };
        }
      } else {
        this.authStatus = { authenticated: false };
      }
      this.syncAuthUi();
      this.renderConfigPluginTabs();
      if (urlPluginParam) {
        const resolution = resolvePluginQueryParam(urlPluginParam, window.location.href, this.playgroundConfig);
        if (resolution.kind === 'config') {
          await this.activateConfigPlugin(resolution.plugin.id, { skipRun: true });
        } else if (resolution.kind === 'same-origin') {
          this.activeConfigPluginId = null;
          this.activePluginId = PLUGIN_CUSTOM_JS;
          this.customPluginMode = 'wasm';
          const wasmUrlInput = document.getElementById('wasm-plugin-url-input') as HTMLInputElement | null;
          if (wasmUrlInput) {
            wasmUrlInput.value = urlPluginParam;
          }
          await this.loadWasmPluginFromUrl(urlPluginParam, true);
        } else if (resolution.kind === 'cross-origin') {
          this.showExternalWasmConfirmation(resolution.url, resolution.origin);
        } else {
          this.activeConfigPluginId = null;
          this.activePluginId = PLUGIN_CUSTOM_JS;
          this.customPluginMode = 'wasm';
          const wasmUrlInput = document.getElementById('wasm-plugin-url-input') as HTMLInputElement | null;
          if (wasmUrlInput) {
            wasmUrlInput.value = urlPluginParam;
          }
          this.wasmPluginError = resolution.message;
          document.getElementById('custom-plugin-section')?.classList.remove('hidden');
          this.syncCustomPluginModeUi();
          this.renderPluginTabsAndDiffBar();
        }
      } else {
        const defaultConfigPlugin = this.playgroundConfig.plugins.find((p) => p.default);
        if (defaultConfigPlugin) {
          await this.activateConfigPlugin(defaultConfigPlugin.id, { skipRun: true });
        }
      }

      await this.loadConfiguredBaseline(true, false);
    } catch (err) {
      this.setStatus(`Initialization error: ${err instanceof Error ? err.message : String(err)}`, false, true);
      this.updateBaselineHeaderBadge();
    }
  }
  private clearUndoState(): void {
    this.previousPatchState = null;
    document.getElementById('btn-undo-load')?.classList.add('hidden');
  }

  private extractSpecTitle(doc: Record<string, unknown>): string {
    const infoObj = typeof doc.info === 'object' && doc.info !== null ? (doc.info as Record<string, unknown>) : null;
    return typeof infoObj?.title === 'string' && infoObj.title.trim() ? infoObj.title.trim() : '';
  }

  private isStandaloneOpenApiSpec(doc: Record<string, unknown>): boolean {
    const hasOpenApi = typeof doc.openapi === 'string' && doc.openapi.length > 0;
    const hasPaths = Boolean(doc.paths && typeof doc.paths === 'object' && !Array.isArray(doc.paths));
    return hasOpenApi && hasPaths;
  }
  private hasPatchDelta(patch: Record<string, unknown>): boolean {
    const infoObj =
      patch.info && typeof patch.info === 'object' && !Array.isArray(patch.info)
        ? (patch.info as Record<string, unknown>)
        : undefined;
    return Boolean(
      Object.hasOwn(patch, 'paths') ||
      Object.hasOwn(patch, 'components') ||
      Object.hasOwn(patch, 'x-forge-commands') ||
      Object.hasOwn(patch, 'x-forge-delete-commands') ||
      Object.hasOwn(patch, 'x-forge-replace-paths') ||
      Object.hasOwn(patch, 'x-forge-delete-paths') ||
      Object.hasOwn(patch, 'x-forge-replace-schemas') ||
      Object.hasOwn(patch, 'x-forge-delete-schemas') ||
      (infoObj !== undefined && Object.keys(infoObj).length > 0),
    );
  }
  private async fetchAndLoadRemoteBaseline(seq: number): Promise<boolean> {
    const configuredBaseline = this.playgroundConfig.baseline;
    const isConfiguredDefault = Boolean(configuredBaseline && this.baselineMode === configuredBaseline.url);
    const loadingName = isConfiguredDefault && configuredBaseline?.label ? configuredBaseline.label : this.baselineMode;
    this.setStatus(`Loading baseline (${loadingName})...`, true);
    const t0 = performance.now();
    const baselineAuthHeaders = this.getProtectedFetchHeaders(this.baselineMode);
    const resp = await fetch(this.baselineMode, {
      signal: this.lifecycleAbort.signal,
      credentials: 'same-origin',
      ...(baselineAuthHeaders ? { headers: baselineAuthHeaders } : {}),
    });
    if (resp.status === 401 && this.handleAuthRequired('Sign in to load this private baseline artifact.')) {
      return false;
    }
    if (!resp.ok) {
      throw new Error(`Could not fetch baseline from ${this.baselineMode} (${resp.status})`);
    }
    const text = await this.readResponseTextMaybeGzip(resp);
    if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
      return false;
    }
    const parsed = this.parseJsonOrYamlObject(text);
    const normalized = JSON.stringify(parsed);
    const title = this.extractSpecTitle(parsed);
    if (isConfiguredDefault && configuredBaseline?.label) {
      this.baselineLabel = configuredBaseline.label;
    } else {
      this.baselineLabel = title ? `Custom Baseline (${title})` : `Custom Baseline (${this.baselineMode})`;
    }
    const fetchMs = Math.round(performance.now() - t0);
    return this.loadBaselineBytes(utf8Encoder.encode(normalized), fetchMs, true, seq);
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
    const protectedStartupUrls = [
      explicitBaselineParam && explicitBaselineParam !== 'none' && explicitBaselineParam !== 'inline'
        ? explicitBaselineParam
        : '',
      beforeParam ?? '',
      afterParam ?? '',
    ].filter(Boolean);
    if (
      applyQueryUrlParams &&
      this.playgroundConfig.auth &&
      !this.authStatus.authenticated &&
      protectedStartupUrls.some((u) => isProtectedAuthUrl(u, window.location.href, this.playgroundConfig.auth))
    ) {
      this.handleAuthRequired('Sign in to load the private OpenAPI artifacts linked in this URL.');
      return false;
    }
    if (
      applyQueryUrlParams &&
      (!explicitBaselineParam || (explicitBaselineParam === 'inline' && !this.customBaselineJson))
    ) {
      if (beforeParam && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput && afterParam) {
          urlInput.value = afterParam;
        }
        return this.loadBeforeAndAfterFromUrls(beforeParam, afterParam, preserveStatePatch);
      }
      if (afterParam && !beforeParam) {
        return this.loadFromUrl(afterParam);
      }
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
      }
      if (applyQueryUrlParams && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadFromUrl(afterParam);
      }
      if (!this.patchJson.trim()) {
        this.patchJson = STANDALONE_STARTER_SPEC;
        this.targetHint = '';
      }
      this.syncInputsFromState();
      await this.runCurrentPatchAsync(false);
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
      const ok = await this.fetchAndLoadRemoteBaseline(seq);
      if (!ok || seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (applyQueryUrlParams && beforeParam && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadBeforeAndAfterFromUrls(beforeParam, afterParam, preserveStatePatch);
      }
      if (applyQueryUrlParams && afterParam) {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        if (urlInput) {
          urlInput.value = afterParam;
        }
        return this.loadFromUrl(afterParam);
      }
      if (this.patchJson.trim()) {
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
    this.updateBaselineHeaderBadge(0);
    return res.ok;
  }
  private syncBaselineSelectUi(): void {
    const sel = document.getElementById('baseline-mode-select') as HTMLSelectElement | null;
    if (!sel) {
      return;
    }
    const configuredBaseline = this.playgroundConfig.baseline;
    let configuredOpt = sel.querySelector<HTMLOptionElement>('option[value="configured-baseline"]');
    if (configuredBaseline) {
      const label = configuredBaseline.label ? `Baseline: ${configuredBaseline.label}` : 'Baseline: Configured Default';
      if (!configuredOpt) {
        configuredOpt = document.createElement('option');
        configuredOpt.value = 'configured-baseline';
        sel.insertBefore(configuredOpt, sel.firstChild);
      }
      configuredOpt.textContent = label;
      configuredOpt.hidden = false;
    } else if (configuredOpt) {
      configuredOpt.remove();
    }

    const inlineOpt = sel.querySelector<HTMLOptionElement>('option[value="inline"]');
    if (this.baselineMode === 'none') {
      sel.value = 'none';
      if (inlineOpt) {
        inlineOpt.hidden = true;
      }
    } else if (this.baselineMode === 'inline') {
      if (inlineOpt) {
        inlineOpt.hidden = false;
      }
      sel.value = 'inline';
    } else if (configuredBaseline && this.baselineMode === configuredBaseline.url) {
      sel.value = 'configured-baseline';
      if (inlineOpt) {
        inlineOpt.hidden = true;
      }
    } else {
      sel.value = 'custom-url';
      if (inlineOpt) {
        inlineOpt.hidden = true;
      }
    }
  }

  private async readResponseTextMaybeGzip(resp: Response): Promise<string> {
    const rawBytes = new Uint8Array(await resp.arrayBuffer());
    if (
      rawBytes.length >= 2 &&
      rawBytes[0] === 0x1f &&
      rawBytes[1] === 0x8b &&
      typeof DecompressionStream === 'function'
    ) {
      const decompressed = await new Response(
        new Blob([rawBytes]).stream().pipeThrough(new DecompressionStream('gzip')),
      ).arrayBuffer();
      return utf8Decoder.decode(decompressed);
    }
    return utf8Decoder.decode(rawBytes);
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
      const beforeHeaders = this.getProtectedFetchHeaders(beforeUrl.trim());
      const afterHeaders = this.getProtectedFetchHeaders(afterUrl.trim());
      const [bResp, aResp] = await Promise.all([
        fetch(beforeUrl.trim(), {
          signal: this.lifecycleAbort.signal,
          credentials: 'same-origin',
          ...(beforeHeaders ? { headers: beforeHeaders } : {}),
        }),
        fetch(afterUrl.trim(), {
          signal: this.lifecycleAbort.signal,
          credentials: 'same-origin',
          ...(afterHeaders ? { headers: afterHeaders } : {}),
        }),
      ]);
      if (
        (bResp.status === 401 || aResp.status === 401) &&
        this.handleAuthRequired('Sign in to load these private OpenAPI artifacts.')
      ) {
        return false;
      }
      if (!bResp.ok) {
        throw new Error(`Before URL HTTP ${bResp.status} ${bResp.statusText}`);
      }
      if (!aResp.ok) {
        throw new Error(`After URL HTTP ${aResp.status} ${aResp.statusText}`);
      }
      const [bText, aText] = await Promise.all([
        this.readResponseTextMaybeGzip(bResp),
        this.readResponseTextMaybeGzip(aResp),
      ]);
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
        const hintParts: string[] = [];
        for (const [o, n] of Object.entries(repSchemas ?? {})) {
          hintParts.push(`${o}->${n}`);
        }
        for (const [o, n] of Object.entries(repPaths ?? {})) {
          hintParts.push(`${o}->${n}`);
        }
        if (budgetExceeded || infoFieldRemoved || unsupportedSectionChanged) {
          this.patchJson = JSON.stringify(afterObj, null, 2);
        } else if (hasDelta) {
          this.patchJson = JSON.stringify(delta, null, 2);
        } else if (isIdentical || useInlineBeforeBaseline) {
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
        this.baselineLabel = title ? `Before (${title})` : 'Custom In-Memory Baseline';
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
        if (this.baselineMode === 'none' && explicitBaseline !== 'none' && this.playgroundConfig.baseline) {
          this.baselineMode = this.playgroundConfig.baseline.url;
          this.baselineLabel = this.playgroundConfig.baseline.label ?? 'Configured Baseline';
          this.customBaselineJson = '';
          this.viewMode = 'unified';
          this.autoSwitchedToAfter = false;
          this.syncBaselineSelectUi();
        }
        if (this.baselineMode !== 'none' && !this.currentResult?.baselineLoaded) {
          const ok = await this.fetchAndLoadRemoteBaseline(seq);
          if (!ok) {
            return false;
          }
        } else if (this.baselineMode === 'none' && !this.catalog) {
          await this.clearBaselineInWasm(seq);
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
  private hasUnsupportedPatchSections(
    beforeDoc: Record<string, unknown>,
    afterDoc: Record<string, unknown>,
    hasExtractedDelta = true,
  ): boolean {
    const supportedTop = new Set(['openapi', 'info', 'paths', 'components', 'x-forge-commands']);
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
    const copiedInfo = new Set(['title', 'version', 'summary', 'description']);
    const ignoredInfo = new Set(['contact', 'license', 'termsOfService']);
    for (const k of new Set([...Object.keys(bInfo), ...Object.keys(aInfo)])) {
      if (ignoredInfo.has(k)) {
        continue;
      }
      if (copiedInfo.has(k)) {
        if (bInfo[k] !== undefined && typeof aInfo[k] !== 'string') {
          return true;
        }
        continue;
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
    if (infoChanged) {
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

  private async loadFromUrl(url: string): Promise<boolean> {
    const trimmed = url.trim();
    if (!trimmed) {
      return false;
    }
    const seq = ++this.asyncLoadSeq;
    this.setStatus(`Fetching ${trimmed}...`, true);
    try {
      const urlAuthHeaders = this.getProtectedFetchHeaders(trimmed);
      const resp = await fetch(trimmed, {
        signal: this.lifecycleAbort.signal,
        credentials: 'same-origin',
        ...(urlAuthHeaders ? { headers: urlAuthHeaders } : {}),
      });
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (resp.status === 401 && this.handleAuthRequired('Sign in to load this private OpenAPI artifact.')) {
        return false;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      const text = await this.readResponseTextMaybeGzip(resp);
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return false;
      }
      await this.handleUploadedOrFetchedJsonText(text, trimmed);
      return true;
    } catch (err) {
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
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
  private formatRemoteFetchError(err: unknown, resource: 'spec' | 'wasm' = 'spec'): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed|cors/i.test(msg)) {
      const hint = resource === 'wasm' ? 'upload the .wasm file directly' : 'upload or paste the OpenAPI spec directly';
      return `${msg} (browser blocked cross-origin request due to CORS or private-repo auth; ${hint})`;
    }
    return msg;
  }
  private async handleUploadedOrFetchedJsonText(text: string, sourceLabel: string): Promise<void> {
    const opSeq = ++this.asyncLoadSeq;
    this.nodeExtractSeq++;
    this.clearUndoState();
    const parsed = this.parseJsonOrYamlObject(text);
    const isStandaloneSpec = this.isStandaloneOpenApiSpec(parsed);
    const pathCount = isStandaloneSpec ? Object.keys(parsed.paths as Record<string, unknown>).length : 0;
    const formattedPatch = text.trim().startsWith('{') ? JSON.stringify(parsed, null, 2) : text.trim();
    const explicitBaselineParam = new URLSearchParams(window.location.search).get('baseline');
    const hasExplicitRemoteBaseline = Boolean(
      explicitBaselineParam && explicitBaselineParam !== 'none' && explicitBaselineParam !== 'inline',
    );
    if (isStandaloneSpec && !hasExplicitRemoteBaseline) {
      const title = this.extractSpecTitle(parsed);
      if (formattedPatch.length > 250_000 && explicitBaselineParam !== 'none') {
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
        this.showToast(
          `Loaded ${sourceLabel} (${pathCount.toLocaleString()} paths) as active baseline — edit any group or upload another spec to diff`,
        );
        return;
      }
      // Standalone OpenAPI spec -> switch to Standalone Spec Mode for immediate preview
      this.resetToBuiltinSdk();
      this.baselineMode = 'none';
      this.customBaselineJson = '';
      this.baselineLabel = 'No Baseline (Standalone Spec)';
      this.patchJson = formattedPatch;
      this.targetHint = '';
      this.viewMode = 'after';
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
    // Partial OpenAPI, path item, operation, schema, or diff against active custom baseline
    if (this.baselineMode === 'none' && explicitBaselineParam !== 'none' && this.playgroundConfig.baseline) {
      this.baselineMode = this.playgroundConfig.baseline.url;
      this.baselineLabel = this.playgroundConfig.baseline.label ?? 'Configured Baseline';
      this.customBaselineJson = '';
      this.viewMode = 'unified';
      this.autoSwitchedToAfter = false;
      this.syncBaselineSelectUi();
      await this.restoreAutoResetConfigPlugin();
    }
    if (this.baselineMode !== 'none' && !this.currentResult?.baselineLoaded) {
      const ok = await this.fetchAndLoadRemoteBaseline(opSeq);
      if (!ok) {
        return;
      }
    } else if (this.baselineMode === 'none' && !this.catalog) {
      await this.clearBaselineInWasm(opSeq);
    }
    this.patchJson = formattedPatch;
    this.targetHint = '';
    this.syncInputsFromState();
    await this.runCurrentPatchAsync(false);
    this.setStatus('', false);
    this.showToast(`Auto-detected & patched ${sourceLabel} into baseline`);
  }

  private getActiveConfigPlugin(): PlaygroundPluginConfig | null {
    if (!this.activeConfigPluginId) {
      return null;
    }
    return this.playgroundConfig.plugins.find((p) => p.id === this.activeConfigPluginId) ?? null;
  }

  private isCustomPanelActive(): boolean {
    return this.activePluginId === PLUGIN_CUSTOM_JS && this.activeConfigPluginId === null;
  }

  private renderConfigPluginTabs(): void {
    const tabsBar = document.querySelector<HTMLElement>('.plugin-tabs');
    if (!tabsBar) {
      return;
    }
    tabsBar.querySelectorAll<HTMLButtonElement>('.plugin-tab[data-config-plugin-id]').forEach((el) => {
      el.remove();
    });
    const customTab = tabsBar.querySelector<HTMLButtonElement>(`.plugin-tab[data-plugin="${PLUGIN_CUSTOM_JS}"]`);
    for (const plugin of this.playgroundConfig.plugins) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'plugin-tab';
      btn.dataset.configPluginId = plugin.id;
      btn.textContent = plugin.label;
      btn.addEventListener('click', () => {
        void this.activateConfigPlugin(plugin.id);
      });
      if (customTab) {
        tabsBar.insertBefore(btn, customTab);
      } else {
        tabsBar.appendChild(btn);
      }
    }
    this.renderPluginTabsAndDiffBar();
  }

  private async ensureConfigPluginLoaded(plugin: PlaygroundPluginConfig): Promise<LoadWasmPluginResponse | null> {
    const existing = this.loadedConfigPlugins.get(plugin.id);
    if (existing) {
      return existing;
    }
    const inflight = this.loadingConfigPlugins.get(plugin.id);
    if (inflight) {
      return await inflight;
    }
    const promise = (async (): Promise<LoadWasmPluginResponse | null> => {
      const parsed = new URL(plugin.url, window.location.href);
      const fileName = parsed.pathname.split('/').filter(Boolean).pop() || `${plugin.id}.wasm`;
      this.setStatus(`Loading ${plugin.label} plugin...`, true);
      try {
        const pluginHeaders = this.getProtectedFetchHeaders(parsed.href);
        const resp = await fetch(parsed.href, {
          signal: this.lifecycleAbort.signal,
          credentials: 'same-origin',
          ...(pluginHeaders ? { headers: pluginHeaders } : {}),
        });
        if (this.lifecycleAbort.signal.aborted) {
          return null;
        }
        if (resp.status === 401 && this.handleAuthRequired(`Sign in to load the ${plugin.label} plugin.`)) {
          return null;
        }
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status} (${resp.statusText || 'Fetch failed'})`);
        }
        const buf = await resp.arrayBuffer();
        if (this.lifecycleAbort.signal.aborted) {
          return null;
        }
        this.setStatus(`Transpiling ${plugin.label} plugin...`, true);
        const loaded = await this.wasmWorker.loadWasmPlugin({
          wasmPluginId: `config-${plugin.id}`,
          wasmBytes: new Uint8Array(buf),
          fileName,
        });
        if (this.lifecycleAbort.signal.aborted) {
          return null;
        }
        this.loadedConfigPlugins.set(plugin.id, loaded);
        return loaded;
      } catch (err) {
        if (this.lifecycleAbort.signal.aborted) {
          return null;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.setStatus(`Failed to load ${plugin.label}`, false);
        this.showToast(`Failed to load ${plugin.label} plugin: ${msg}`);
        return null;
      } finally {
        this.loadingConfigPlugins.delete(plugin.id);
      }
    })();
    this.loadingConfigPlugins.set(plugin.id, promise);
    return await promise;
  }

  private async activateConfigPlugin(pluginId: string, opts?: { skipRun?: boolean }): Promise<void> {
    const plugin = this.playgroundConfig.plugins.find((p) => p.id === pluginId);
    if (!plugin) {
      return;
    }
    this.clearExternalWasmConfirmation();
    this.pluginAutoResetFromId = null;
    this.activeConfigPluginId = plugin.id;
    this.activePluginId = PLUGIN_CUSTOM_JS;
    this.normalizeViewModeForPlugin();
    document.getElementById('custom-plugin-section')?.classList.add('hidden');
    this.renderPluginTabsAndDiffBar();

    const loaded = await this.ensureConfigPluginLoaded(plugin);
    if (!loaded || this.activeConfigPluginId !== plugin.id || this.lifecycleAbort.signal.aborted) {
      return;
    }
    if (!opts?.skipRun) {
      await this.runCurrentPatchAsync(false);
    }
  }

  private showExternalWasmConfirmation(url: string, origin: string): void {
    this.pluginAutoResetFromId = null;
    this.activeConfigPluginId = null;
    this.activePluginId = PLUGIN_CUSTOM_JS;
    this.customPluginMode = 'wasm';
    this.pendingExternalWasmUrl = { url, origin };
    this.wasmPluginError = null;
    this.normalizeViewModeForPlugin();
    const wasmUrlInput = document.getElementById('wasm-plugin-url-input') as HTMLInputElement | null;
    if (wasmUrlInput) {
      wasmUrlInput.value = url;
    }
    document.getElementById('custom-plugin-section')?.classList.remove('hidden');
    this.syncCustomPluginModeUi();
    this.renderPluginTabsAndDiffBar();
  }

  private clearExternalWasmConfirmation(): void {
    if (!this.pendingExternalWasmUrl) {
      return;
    }
    this.pendingExternalWasmUrl = null;
    this.syncCustomPluginModeUi();
  }

  private async confirmExternalWasmUrl(): Promise<void> {
    const pending = this.pendingExternalWasmUrl;
    if (!pending) {
      return;
    }
    this.pendingExternalWasmUrl = null;
    this.syncCustomPluginModeUi();
    await this.loadWasmPluginFromUrl(pending.url, false);
  }

  private async cancelExternalWasmUrl(): Promise<void> {
    this.pendingExternalWasmUrl = null;
    this.wasmPluginError = null;
    const wasmUrlInput = document.getElementById('wasm-plugin-url-input') as HTMLInputElement | null;
    if (wasmUrlInput) {
      wasmUrlInput.value = '';
    }
    const nextUrl = new URL(window.location.href);
    if (nextUrl.searchParams.has('plugin')) {
      nextUrl.searchParams.delete('plugin');
      window.history.replaceState(null, '', nextUrl.toString());
    }
    this.syncCustomPluginModeUi();
    const defaultConfigPlugin = this.playgroundConfig.plugins.find((p) => p.default);
    if (defaultConfigPlugin) {
      await this.activateConfigPlugin(defaultConfigPlugin.id);
      return;
    }
    this.activeConfigPluginId = null;
    this.activePluginId = 0;
    this.normalizeViewModeForPlugin();
    document.getElementById('custom-plugin-section')?.classList.add('hidden');
    this.renderPluginTabsAndDiffBar();
    await this.runCurrentPatchAsync(false);
  }

  private getAuthProviderLabel(): string {
    return this.playgroundConfig.auth?.label || 'host account';
  }

  private getProtectedFetchHeaders(url: string): Record<string, string> | undefined {
    const auth = this.playgroundConfig.auth;
    if (!auth || !this.authToken) {
      return undefined;
    }
    if (!isProtectedAuthUrl(url, window.location.href, auth)) {
      return undefined;
    }
    return { [auth.tokenHeader ?? 'X-Playground-Auth']: this.authToken };
  }

  private revokeTabAuthOnClose(): void {
    const auth = this.playgroundConfig.auth;
    const token = this.authToken;
    if (!auth?.logoutUrl || !token) {
      return;
    }
    this.authToken = null;
    void fetch(auth.logoutUrl, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { [auth.tokenHeader ?? 'X-Playground-Auth']: token },
    }).catch(() => undefined);
  }

  private syncAuthUi(): void {
    const controls = document.getElementById('auth-controls');
    const userPill = document.getElementById('auth-user-pill');
    const loginLink = document.getElementById('btn-auth-login') as HTMLAnchorElement | null;
    const logoutBtn = document.getElementById('btn-auth-logout');
    const auth = this.playgroundConfig.auth;
    if (!auth) {
      controls?.classList.add('hidden');
      this.hideAuthPrompt();
      return;
    }
    if (auth.onDemand && !this.authStatus.authenticated && !this.authPromptVisible) {
      controls?.classList.add('hidden');
      this.hideAuthPrompt();
      return;
    }
    controls?.classList.remove('hidden');
    const loginHref = buildAuthLoginHref(auth, window.location.href);
    const providerLabel = this.getAuthProviderLabel();
    if (loginLink) {
      loginLink.href = loginHref;
      loginLink.textContent = `Sign in with ${providerLabel}`;
    }
    if (this.authStatus.authenticated) {
      this.authPromptVisible = false;
      const display = this.authStatus.user?.username
        ? `@${this.authStatus.user.username}`
        : this.authStatus.user?.name || `Signed in (${providerLabel})`;
      if (userPill) {
        userPill.textContent = display;
        userPill.classList.remove('hidden');
      }
      loginLink?.classList.add('hidden');
      if (logoutBtn) {
        logoutBtn.classList.toggle('hidden', !auth.logoutUrl);
      }
      this.hideAuthPrompt();
    } else {
      userPill?.classList.add('hidden');
      loginLink?.classList.remove('hidden');
      logoutBtn?.classList.add('hidden');
    }
  }

  private hideAuthPrompt(): void {
    this.authPromptVisible = false;
    document.getElementById('auth-prompt-banner')?.classList.add('hidden');
  }

  private handleAuthRequired(message: string): boolean {
    const auth = this.playgroundConfig.auth;
    if (!auth) {
      return false;
    }
    this.authToken = null;
    this.authStatus = { authenticated: false };
    this.authPromptVisible = true;
    this.syncAuthUi();
    const banner = document.getElementById('auth-prompt-banner');
    const msgEl = document.getElementById('auth-prompt-message');
    const loginBtn = document.getElementById('btn-auth-prompt-login') as HTMLAnchorElement | null;
    const providerLabel = this.getAuthProviderLabel();
    if (msgEl) {
      msgEl.textContent = message;
    }
    if (loginBtn) {
      loginBtn.href = buildAuthLoginHref(auth, window.location.href);
      loginBtn.textContent = `Sign in with ${providerLabel}`;
    }
    banner?.classList.remove('hidden');
    if (!this.catalog) {
      this.updateBaselineHeaderBadge();
    }
    this.setStatus(`Authentication required (${providerLabel})`, false, false);
    return true;
  }

  private async handleAuthLogout(): Promise<void> {
    const auth = this.playgroundConfig.auth;
    const token = this.authToken;
    this.authToken = null;
    if (!auth?.logoutUrl) {
      this.authStatus = { authenticated: false };
      this.authPromptVisible = false;
      this.syncAuthUi();
      return;
    }
    try {
      const headers = token ? { [auth.tokenHeader ?? 'X-Playground-Auth']: token } : undefined;
      await fetch(auth.logoutUrl, {
        method: 'POST',
        credentials: 'same-origin',
        ...(headers ? { headers } : {}),
      });
    } catch {
      // Clear local UI state even if network request fails.
    }
    this.authStatus = { authenticated: false };
    this.authPromptVisible = false;
    this.syncAuthUi();
    this.showToast('Signed out', false);
  }

  private getPreparedCustomPlugin(): WorkerCustomPluginSpec | undefined {
    if (this.activeConfigPluginId !== null) {
      const loaded = this.loadedConfigPlugins.get(this.activeConfigPluginId);
      if (!loaded) {
        return undefined;
      }
      return {
        kind: 'wasm',
        wasmPluginId: loaded.wasmPluginId,
      };
    }
    if (this.customPluginMode === 'wasm') {
      if (!this.loadedWasmPlugin) {
        return undefined;
      }
      return {
        kind: 'wasm',
        wasmPluginId: this.loadedWasmPlugin.wasmPluginId,
      };
    }
    const forgeTs = (globalThis as Record<string, unknown>).__forgeTs;
    const hasTs = Boolean(forgeTs);
    if (
      this.cachedPreparedCustomPlugin &&
      this.cachedPreparedCustomPlugin.code === this.customPluginCode &&
      this.cachedPreparedCustomPlugin.usedTs === hasTs
    ) {
      return this.cachedPreparedCustomPlugin.prepared;
    }
    const prepared = prepareCustomPluginForWorker(this.customPluginCode);
    this.cachedPreparedCustomPlugin = {
      code: this.customPluginCode,
      usedTs: hasTs,
      prepared,
    };
    return prepared;
  }

  private setCustomPluginMode(mode: 'ts' | 'wasm', rerun = true): void {
    this.customPluginMode = mode;
    this.syncCustomPluginModeUi();
    if (
      mode === 'ts' &&
      this.activePluginId === PLUGIN_CUSTOM_JS &&
      !(globalThis as Record<string, unknown>).__forgeTs
    ) {
      this.setStatus('Loading TypeScript compiler...', true);
      void loadTypeScriptCompiler()
        .catch(() => undefined)
        .then(() => {
          this.cachedPreparedCustomPlugin = null;
          if (this.activePluginId === PLUGIN_CUSTOM_JS && this.customPluginMode === 'ts') {
            this.runCurrentPatch(true);
          }
        });
      return;
    }
    if (rerun && this.activePluginId === PLUGIN_CUSTOM_JS) {
      this.runCurrentPatch(true);
    }
  }

  private syncCustomPluginModeUi(): void {
    const isWasm = this.customPluginMode === 'wasm';
    const tsTab = document.getElementById('custom-plugin-mode-ts');
    const wasmTab = document.getElementById('custom-plugin-mode-wasm');
    tsTab?.classList.toggle('active', !isWasm);
    tsTab?.setAttribute('aria-selected', String(!isWasm));
    wasmTab?.classList.toggle('active', isWasm);
    wasmTab?.setAttribute('aria-selected', String(isWasm));
    document.getElementById('custom-plugin-ts-wrap')?.classList.toggle('hidden', isWasm);
    document.getElementById('custom-plugin-wasm-wrap')?.classList.toggle('hidden', !isWasm);
    document.getElementById('custom-plugin-preset')?.classList.toggle('hidden', isWasm);
    if (!isWasm && this.activePluginId === PLUGIN_CUSTOM_JS) {
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
    }
    const dropzone = document.getElementById('wasm-plugin-dropzone');
    const statusCard = document.getElementById('wasm-plugin-status-card');
    const nameEl = document.getElementById('wasm-plugin-name');
    const metaEl = document.getElementById('wasm-plugin-meta');
    const errEl = document.getElementById('wasm-plugin-error');
    if (this.loadedWasmPlugin) {
      dropzone?.classList.add('hidden');
      statusCard?.classList.remove('hidden');
      if (nameEl) {
        nameEl.textContent = this.loadedWasmPlugin.fileName;
      }
      if (metaEl) {
        const kb = (this.loadedWasmPlugin.byteLength / 1024).toFixed(1);
        const coreLabel =
          this.loadedWasmPlugin.coreModuleCount === 1
            ? '1 core module'
            : `${this.loadedWasmPlugin.coreModuleCount} core modules`;
        metaEl.textContent = `${kb} KB · ${coreLabel} · transpiled in ${this.loadedWasmPlugin.transpileMs} ms`;
      }
    } else if (this.pendingExternalWasmUrl) {
      dropzone?.classList.add('hidden');
      statusCard?.classList.add('hidden');
    } else {
      dropzone?.classList.remove('hidden');
      statusCard?.classList.add('hidden');
    }
    if (errEl) {
      if (this.wasmPluginError) {
        errEl.textContent = this.wasmPluginError;
        errEl.classList.remove('hidden');
      } else {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
    }
    const confirmEl = document.getElementById('wasm-plugin-confirm');
    const confirmOriginEl = document.getElementById('wasm-plugin-confirm-origin');
    const confirmUrlEl = document.getElementById('wasm-plugin-confirm-url');
    if (confirmEl) {
      confirmEl.classList.toggle('hidden', !this.pendingExternalWasmUrl);
    }
    if (confirmOriginEl) {
      confirmOriginEl.textContent = this.pendingExternalWasmUrl?.origin ?? '';
    }
    if (confirmUrlEl) {
      confirmUrlEl.textContent = this.pendingExternalWasmUrl?.url ?? '';
    }
  }

  private async loadWasmPluginBytes(
    bytes: Uint8Array,
    fileName: string,
    ownBuffer = false,
    skipRun = false,
  ): Promise<boolean> {
    const loadSeq = ++this.wasmPluginSeq;
    this.clearExternalWasmConfirmation();
    this.pluginAutoResetFromId = null;
    this.activeConfigPluginId = null;
    this.wasmPluginLoading = true;
    this.wasmPluginError = null;
    this.activePluginId = PLUGIN_CUSTOM_JS;
    this.customPluginMode = 'wasm';
    this.normalizeViewModeForPlugin();
    document.getElementById('custom-plugin-section')?.classList.remove('hidden');
    this.renderPluginTabsAndDiffBar();
    this.setStatus(`Transpiling WIT Component ${fileName} in browser...`, true);
    const previousId = this.loadedWasmPlugin?.wasmPluginId;
    const nextId = `wasm-plugin-${loadSeq}-${Date.now()}`;
    try {
      const loaded = await this.wasmWorker.loadWasmPlugin({
        wasmPluginId: nextId,
        wasmBytes: bytes,
        fileName,
        ownBuffer,
      });
      if (this.lifecycleAbort.signal.aborted || loadSeq !== this.wasmPluginSeq) {
        void this.wasmWorker.unloadWasmPlugin(nextId).catch(() => undefined);
        return false;
      }
      if (previousId) {
        void this.wasmWorker.unloadWasmPlugin(previousId).catch(() => undefined);
      }
      this.loadedWasmPlugin = loaded;
      this.wasmPluginError = null;
      this.syncCustomPluginModeUi();
      if (!skipRun) {
        await this.runCurrentPatchAsync();
      }
      this.showToast(`Loaded .wasm plugin ${fileName} (${(loaded.byteLength / 1024).toFixed(1)} KB)`);
      return true;
    } catch (err) {
      if (this.lifecycleAbort.signal.aborted || loadSeq !== this.wasmPluginSeq) {
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.wasmPluginError = msg;
      this.syncCustomPluginModeUi();
      this.setStatus('', false);
      this.showToast(`Failed to load ${fileName}`, true);
      return false;
    } finally {
      if (loadSeq === this.wasmPluginSeq) {
        this.wasmPluginLoading = false;
      }
    }
  }

  private async handleUploadedWasmPluginFile(file: File): Promise<void> {
    const buf = await file.arrayBuffer();
    await this.loadWasmPluginBytes(new Uint8Array(buf), file.name, true);
  }
  private async loadWasmPluginFromUrl(rawUrl: string, skipRun = false): Promise<boolean> {
    const trimmed = rawUrl.trim();
    this.pendingExternalWasmUrl = null;
    this.pluginAutoResetFromId = null;
    this.activeConfigPluginId = null;
    this.activePluginId = PLUGIN_CUSTOM_JS;
    this.customPluginMode = 'wasm';
    this.normalizeViewModeForPlugin();
    document.getElementById('custom-plugin-section')?.classList.remove('hidden');
    this.renderPluginTabsAndDiffBar();
    if (!trimmed) {
      this.wasmPluginError = 'Enter a CORS-enabled .wasm component URL or relative path.';
      this.syncCustomPluginModeUi();
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed, window.location.href);
    } catch {
      this.wasmPluginError = `Invalid URL: ${trimmed}`;
      this.syncCustomPluginModeUi();
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      this.wasmPluginError = 'Only http:// and https:// URLs or relative paths are supported for .wasm plugins.';
      this.syncCustomPluginModeUi();
      return false;
    }
    const nameFromPath = parsed.pathname.split('/').filter(Boolean).pop() || 'plugin.wasm';
    this.wasmPluginError = null;
    this.syncCustomPluginModeUi();
    this.setStatus(`Fetching ${nameFromPath}...`, true);
    try {
      const wasmAuthHeaders = this.getProtectedFetchHeaders(parsed.href);
      const resp = await fetch(parsed.href, {
        signal: this.lifecycleAbort.signal,
        ...(wasmAuthHeaders ? { credentials: 'same-origin', headers: wasmAuthHeaders } : {}),
      });
      if (this.lifecycleAbort.signal.aborted) {
        return false;
      }
      if (resp.status === 401 && this.handleAuthRequired('Sign in to load this private plugin artifact.')) {
        return false;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} (${resp.statusText || 'request failed'})`);
      }
      const buf = await resp.arrayBuffer();
      if (this.lifecycleAbort.signal.aborted) {
        return false;
      }
      const ok = await this.loadWasmPluginBytes(new Uint8Array(buf), nameFromPath, true, skipRun);
      if (ok && !skipRun) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set('plugin', trimmed);
        window.history.replaceState(null, '', nextUrl.toString());
      }
      return ok;
    } catch (err) {
      if (this.lifecycleAbort.signal.aborted) {
        return false;
      }
      const msg = this.formatRemoteFetchError(err, 'wasm');
      this.wasmPluginError = `Could not fetch ${parsed.href}: ${msg}`;
      this.syncCustomPluginModeUi();
      this.setStatus('', false);
      this.showToast(`Could not load .wasm URL`, true);
      return false;
    }
  }

  private async clearWasmPlugin(): Promise<void> {
    const prevId = this.loadedWasmPlugin?.wasmPluginId;
    this.wasmPluginSeq++;
    this.loadedWasmPlugin = null;
    this.wasmPluginError = null;
    this.syncCustomPluginModeUi();
    const nextUrl = new URL(window.location.href);
    if (nextUrl.searchParams.has('plugin')) {
      nextUrl.searchParams.delete('plugin');
      window.history.replaceState(null, '', nextUrl.toString());
    }
    if (prevId) {
      await this.wasmWorker.unloadWasmPlugin(prevId).catch(() => undefined);
    }
    if (this.activePluginId === PLUGIN_CUSTOM_JS) {
      await this.runCurrentPatchAsync();
    }
    this.showToast('Cleared uploaded .wasm plugin');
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
    if (!result.patchedIntoBaseline && result.baselineLoaded && result.targetSummary === 'Full Baseline Loaded') {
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
  private resetToBuiltinSdk(toastMessage?: string): void {
    if (this.activeConfigPluginId === null) {
      return;
    }
    this.pluginAutoResetFromId = this.activeConfigPluginId;
    this.activeConfigPluginId = null;
    this.activePluginId = 0;
    this.normalizeViewModeForPlugin();
    const customSection = document.getElementById('custom-plugin-section');
    if (customSection) {
      customSection.classList.add('hidden');
    }
    this.renderPluginTabsAndDiffBar();
    if (toastMessage) {
      this.showToast(toastMessage);
    }
  }
  private async restoreAutoResetConfigPlugin(): Promise<void> {
    const pluginId = this.pluginAutoResetFromId;
    if (!pluginId) {
      return;
    }
    this.pluginAutoResetFromId = null;
    await this.activateConfigPlugin(pluginId, { skipRun: true });
  }
  private applyScenario(scenario: (typeof PATCH_SCENARIOS)[number]): void {
    this.asyncLoadSeq++;
    this.nodeExtractSeq++;
    this.clearUndoState();
    this.resetToBuiltinSdk('Switched to TypeScript SDK for built-in Petstore example');
    this.patchJson = scenario.json;
    this.targetHint = scenario.hint;
    this.syncInputsFromState();
    if (scenario.baselineJson) {
      this.baselineMode = 'inline';
      this.customBaselineJson = scenario.baselineJson;
      this.viewMode = 'unified';
      this.autoSwitchedToAfter = false;
      this.syncBaselineSelectUi();
      void this.loadConfiguredBaseline(false).catch((err) => {
        this.setStatus(err instanceof Error ? err.message : String(err), false, true);
      });
      return;
    }
    this.baselineMode = 'none';
    this.customBaselineJson = '';
    this.viewMode = 'after';
    this.syncBaselineSelectUi();
    void this.loadConfiguredBaseline(false).catch((err) => {
      this.setStatus(err instanceof Error ? err.message : String(err), false, true);
    });
  }
  private populateExamplesSelect(): void {
    const exampleSelect = document.getElementById('example-select') as HTMLSelectElement | null;
    if (!exampleSelect) {
      return;
    }
    const configuredExamples = this.playgroundConfig.examples;
    const optionsHtml =
      configuredExamples && configuredExamples.length > 0
        ? configuredExamples
            .map((e) => `<option value="${this.escapeHtml(e.id)}">${this.escapeHtml(e.label)}</option>`)
            .join('')
        : PATCH_SCENARIOS.map((s) => `<option value="${s.id}">${this.escapeHtml(s.label)}</option>`).join('');
    exampleSelect.innerHTML = `<option value="">Examples...</option>${optionsHtml}`;
  }

  private async applyConfiguredExample(example: PlaygroundExampleConfig): Promise<void> {
    const seq = ++this.asyncLoadSeq;
    this.patchRunSeq++;
    this.nodeExtractSeq++;
    this.setStatus(`Loading example (${example.label})...`, true);
    try {
      const authHeaders = this.getProtectedFetchHeaders(example.url);
      const resp = await fetch(example.url, {
        signal: this.lifecycleAbort.signal,
        credentials: 'same-origin',
        ...(authHeaders ? { headers: authHeaders } : {}),
      });
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return;
      }
      if (resp.status === 401 && this.handleAuthRequired('Sign in to load this private example.')) {
        return;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} (${resp.statusText || 'request failed'})`);
      }
      const text = await this.readResponseTextMaybeGzip(resp);
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return;
      }
      this.patchJson = text.trim();
      this.targetHint = example.hint ?? '';
      this.syncInputsFromState();
      const configuredBaseline = this.playgroundConfig.baseline;
      if (example.useBaseline !== false && configuredBaseline) {
        const alreadyLoaded =
          this.baselineMode === configuredBaseline.url && Boolean(this.currentResult?.baselineLoaded);
        this.baselineMode = configuredBaseline.url;
        this.baselineLabel = configuredBaseline.label ?? 'Configured Baseline';
        this.customBaselineJson = '';
        this.viewMode = 'unified';
        this.autoSwitchedToAfter = false;
        this.syncBaselineSelectUi();
        await this.restoreAutoResetConfigPlugin();
        if (alreadyLoaded) {
          await this.runCurrentPatchAsync(false);
        } else {
          await this.loadConfiguredBaseline(false, true, seq);
        }
      } else {
        this.resetToBuiltinSdk();
        this.baselineMode = 'none';
        this.customBaselineJson = '';
        this.viewMode = 'after';
        this.syncBaselineSelectUi();
        await this.loadConfiguredBaseline(false, true, seq);
      }
      if (seq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
        this.showToast(`Loaded example: ${example.label}`, false);
      }
    } catch (err) {
      if (seq !== this.asyncLoadSeq || this.lifecycleAbort.signal.aborted) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`Failed to load example: ${msg}`, false, true);
      this.showToast(`Could not load example: ${example.label}`, true);
    }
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
    this.syncOriginChipUi();
    const customInput = document.getElementById('custom-plugin-editor') as HTMLTextAreaElement | null;
    if (customInput && customInput.value !== this.customPluginCode) {
      customInput.value = this.customPluginCode;
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
    }
    const customSection = document.getElementById('custom-plugin-section');
    if (customSection) {
      customSection.classList.toggle('hidden', !this.isCustomPanelActive());
    }
    this.syncCustomPluginModeUi();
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
            if (file.name.toLowerCase().endsWith('.wasm')) {
              await this.handleUploadedWasmPluginFile(file);
            } else {
              const text = await file.text();
              await this.handleUploadedOrFetchedJsonText(text, file.name);
            }
          } catch (err) {
            this.showToast(`Invalid file ${file.name}: ${err instanceof Error ? err.message : String(err)}`, true);
          }
        });
      };
      // Drag & drop JSON/YAML file onto editor, upload label, or left pane
      bindFileDropTarget(patchEditor);
      bindFileDropTarget(document.getElementById('upload-json-label'));
      bindFileDropTarget(document.querySelector<HTMLElement>('.left-pane'), patchEditor);
    }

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
      this.syncOriginChipUi();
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
      if (val === 'none') {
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
          this.resetToBuiltinSdk();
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
      } else if (val === 'configured-baseline' && this.playgroundConfig.baseline) {
        const configuredBaseline = this.playgroundConfig.baseline;
        const opSeq = ++this.asyncLoadSeq;
        this.clearUndoState();
        const prevBaselineMode = this.baselineMode;
        const prevBaselineLabel = this.baselineLabel;
        const prevCustomBaselineJson = this.customBaselineJson;
        const prevPatchJson = this.patchJson;
        const prevTargetHint = this.targetHint;
        const prevActiveConfigPluginId = this.activeConfigPluginId;
        const prevActivePluginId = this.activePluginId;
        const prevPluginAutoResetFromId = this.pluginAutoResetFromId;
        this.baselineMode = configuredBaseline.url;
        this.customBaselineJson = '';
        if (this.patchJson.trim()) {
          try {
            if (this.isStandaloneOpenApiSpec(this.parseJsonOrYamlObject(this.patchJson))) {
              this.patchJson = '';
              this.targetHint = '';
              this.syncInputsFromState();
            }
          } catch {
            // Keep unparseable draft untouched
          }
        }
        try {
          await this.restoreAutoResetConfigPlugin();
          const ok = await this.loadConfiguredBaseline(false, false, opSeq);
          if (ok && opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.showToast(`Loaded ${configuredBaseline.label ?? 'configured'} baseline`);
          }
        } catch (err) {
          if (opSeq === this.asyncLoadSeq && !this.lifecycleAbort.signal.aborted) {
            this.baselineMode = prevBaselineMode;
            this.baselineLabel = prevBaselineLabel;
            this.customBaselineJson = prevCustomBaselineJson;
            this.patchJson = prevPatchJson;
            this.targetHint = prevTargetHint;
            this.activeConfigPluginId = prevActiveConfigPluginId;
            this.activePluginId = prevActivePluginId;
            this.pluginAutoResetFromId = prevPluginAutoResetFromId;
            this.syncInputsFromState();
            this.setStatus('', false);
            this.syncBaselineSelectUi();
            this.updateBaselineHeaderBadge();
            this.renderPluginTabsAndDiffBar();
            this.showToast(
              `Could not load configured baseline: ${err instanceof Error ? err.message : String(err)}`,
              true,
            );
          }
        }
      } else if (val === 'custom-url') {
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

    document.getElementById('btn-format-json')?.addEventListener('click', () => {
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
    // Best-effort revocation of tab-scoped auth tokens when closing or navigating away.
    window.addEventListener('pagehide', () => this.revokeTabAuthOnClose(), { signal: this.lifecycleAbort.signal });

    // Examples dropdown (configured host examples when present, otherwise built-in Petstore presets)
    const exampleSelect = document.getElementById('example-select') as HTMLSelectElement | null;
    if (exampleSelect) {
      this.populateExamplesSelect();
      exampleSelect.addEventListener('change', () => {
        const chosenId = exampleSelect.value;
        exampleSelect.value = '';
        if (!chosenId) {
          return;
        }
        const configured = this.playgroundConfig.examples?.find((e) => e.id === chosenId);
        if (configured) {
          void this.applyConfiguredExample(configured);
          return;
        }
        const sc = PATCH_SCENARIOS.find((s) => s.id === chosenId);
        if (sc) {
          this.applyScenario(sc);
        }
      });
    }

    // Primary plugin tabs
    const activatePlugin = (pid: number): void => {
      this.pluginAutoResetFromId = null;
      this.activeConfigPluginId = null;
      this.activePluginId = pid;
      if (pid !== PLUGIN_CUSTOM_JS) {
        this.clearExternalWasmConfirmation();
      }
      this.normalizeViewModeForPlugin();
      const customSection = document.getElementById('custom-plugin-section');
      if (customSection) {
        customSection.classList.toggle('hidden', !this.isCustomPanelActive());
        if (this.isCustomPanelActive()) {
          this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
          this.syncCustomPluginModeUi();
        }
      }
      if (
        pid === PLUGIN_CUSTOM_JS &&
        this.customPluginMode === 'ts' &&
        !(globalThis as Record<string, unknown>).__forgeTs
      ) {
        this.setStatus('Loading TypeScript compiler...', true);
        void loadTypeScriptCompiler()
          .catch(() => undefined)
          .then(() => {
            this.cachedPreparedCustomPlugin = null;
            if (this.activePluginId === PLUGIN_CUSTOM_JS && this.customPluginMode === 'ts') {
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
    document.getElementById('custom-plugin-mode-ts')?.addEventListener('click', () => {
      this.setCustomPluginMode('ts');
    });
    document.getElementById('custom-plugin-mode-wasm')?.addEventListener('click', () => {
      this.setCustomPluginMode('wasm');
    });
    uploadPluginInput?.addEventListener('change', async () => {
      const f = uploadPluginInput.files?.[0];
      if (!f) {
        return;
      }
      try {
        if (f.name.toLowerCase().endsWith('.wasm')) {
          await this.handleUploadedWasmPluginFile(f);
        } else {
          this.customPluginCode = await f.text();
          this.activePluginId = PLUGIN_CUSTOM_JS;
          this.customPluginMode = 'ts';
          document.getElementById('custom-plugin-section')?.classList.remove('hidden');
          this.renderPluginTabsAndDiffBar();
          this.syncInputsFromState();
          await loadTypeScriptCompiler().catch(() => undefined);
          await this.runCurrentPatchAsync();
          this.showToast(`Loaded custom plugin ${f.name}`);
        }
      } finally {
        uploadPluginInput.value = '';
      }
    });
    const bindWasmInput = (id: string) => {
      const input = document.getElementById(id) as HTMLInputElement | null;
      input?.addEventListener('change', async () => {
        const f = input.files?.[0];
        if (!f) {
          return;
        }
        try {
          await this.handleUploadedWasmPluginFile(f);
        } finally {
          input.value = '';
        }
      });
    };
    bindWasmInput('upload-wasm-plugin-input');
    bindWasmInput('replace-wasm-plugin-input');
    const wasmDropzone = document.getElementById('wasm-plugin-dropzone');
    if (wasmDropzone) {
      wasmDropzone.addEventListener('dragover', (e) => {
        if (e.dataTransfer && !Array.from(e.dataTransfer.types).includes('Files')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        wasmDropzone.classList.add('drag-over');
      });
      wasmDropzone.addEventListener('dragleave', (e) => {
        if (e.relatedTarget && wasmDropzone.contains(e.relatedTarget as Node)) {
          return;
        }
        wasmDropzone.classList.remove('drag-over');
      });
      wasmDropzone.addEventListener('drop', async (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (!file) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        wasmDropzone.classList.remove('drag-over');
        await this.handleUploadedWasmPluginFile(file);
      });
    }
    const wasmUrlInput = document.getElementById('wasm-plugin-url-input') as HTMLInputElement | null;
    document.getElementById('btn-load-wasm-url')?.addEventListener('click', () => {
      void this.loadWasmPluginFromUrl(wasmUrlInput?.value ?? '');
    });
    wasmUrlInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.loadWasmPluginFromUrl(wasmUrlInput.value);
      }
    });
    document.getElementById('btn-clear-wasm-plugin')?.addEventListener('click', () => {
      void this.clearWasmPlugin();
    });
    document.getElementById('btn-confirm-wasm-url')?.addEventListener('click', () => {
      void this.confirmExternalWasmUrl();
    });
    document.getElementById('btn-cancel-wasm-url')?.addEventListener('click', () => {
      void this.cancelExternalWasmUrl();
    });
    document.getElementById('btn-auth-logout')?.addEventListener('click', () => {
      void this.handleAuthLogout();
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
        const m = btn.dataset.mode as 'unified' | 'split' | 'after' | 'before' | 'try' | undefined;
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

    // Copy GitHub Markdown summary button
    document.getElementById('btn-copy-markdown')?.addEventListener('click', async () => {
      if (!this.currentResult) {
        return;
      }
      const shareUrl = new URL(window.location.href);
      shareUrl.hash = '';
      const selectedFile = this.currentResult.files.find((f) => f.path === this.selectedFilePath) ?? null;
      const md = formatGitHubMarkdown({
        shareUrl: shareUrl.href,
        pluginId: this.activePluginId,
        pluginLabel: this.getActiveConfigPlugin()?.label,
        result: this.currentResult,
        selectedFile,
      });
      if (!(await this.copyTextToClipboard(md))) {
        return;
      }
      this.showToast(`Copied Markdown summary (${md.length.toLocaleString()} chars)`);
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

  private syncOriginChipUi(): void {
    const originChip = document.getElementById('editing-origin-chip');
    if (!originChip) {
      return;
    }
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

  private renderPatchDetectionBar(): void {
    const kindEl = document.getElementById('detected-kind-badge');
    const summaryEl = document.getElementById('detected-target-summary');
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
    this.syncOriginChipUi();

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
    if (!this.currentResult || this.viewMode === 'try') {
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

  private getActiveSandbox(): ResolvedPluginSandbox | null {
    const r = this.currentResult;
    const activeConfigPlugin = this.activeConfigPluginId
      ? this.playgroundConfig.plugins.find((p) => p.id === this.activeConfigPluginId)
      : undefined;
    const isCustom = this.activePluginId === PLUGIN_CUSTOM_JS && this.activeConfigPluginId === null;
    return resolvePluginSandbox({
      pluginId: this.activePluginId,
      configPluginId: this.activeConfigPluginId,
      configSandbox: activeConfigPlugin?.sandbox,
      exportedSandbox: isCustom ? r?.customSandbox : undefined,
      files: r?.files ?? [],
      hasForgeIr: Boolean(r?.okForge),
    });
  }
  private normalizeViewModeForPlugin(): void {
    if (this.viewMode === 'try' && !this.getActiveSandbox()) {
      this.viewMode = this.currentResult && !this.currentResult.patchedIntoBaseline ? 'after' : 'unified';
    }
  }

  private renderPluginTabsAndDiffBar(): void {
    document.querySelectorAll<HTMLButtonElement>('.plugin-tab').forEach((tab) => {
      if (tab.dataset.configPluginId) {
        tab.classList.toggle('active', this.activeConfigPluginId === tab.dataset.configPluginId);
      } else {
        const pid = Number(tab.dataset.plugin ?? '0');
        tab.classList.toggle('active', this.activeConfigPluginId === null && pid === this.activePluginId);
      }
    });

    const tryBtn = document.getElementById('btn-try-mode') as HTMLButtonElement | null;
    if (tryBtn) {
      const sandbox = this.getActiveSandbox();
      if (sandbox) {
        tryBtn.classList.remove('hidden');
        tryBtn.dataset.mode = 'try';
        tryBtn.innerHTML = `&#9889; ${this.escapeHtml(sandbox.label)}`;
        tryBtn.title = sandbox.title;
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
    const contextKey = `${this.activePluginId}|${this.activeConfigPluginId ?? ''}|${this.changedFilesOnly}|${this.fileFilterQuery.trim().toLowerCase()}|${files.length}`;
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
    const file = this.currentResult.files.find((f) => f.path === this.selectedFilePath) ?? null;
    if (this.viewMode === 'try') {
      const sandbox = this.getActiveSandbox();
      if (sandbox) {
        this.viewerLastFilePath = null;
        document.getElementById('btn-expand-all-diff')?.classList.add('hidden');
        if (sandbox.kind === 'typescript') {
          pathEl.textContent = file ? `${file.path} · ${sandbox.label}` : sandbox.label;
          const isChanged =
            file && (file.status === 'modified' || file.status === 'added' || file.status === 'deleted');
          metaEl.innerHTML = isChanged
            ? `<span class="file-status-badge ${file.status === 'modified' ? 'mod' : file.status === 'added' ? 'add' : 'del'}">${file.status.toUpperCase()}</span>`
            : `<span class="file-unchanged-label">${this.escapeHtml(sandbox.title)}</span>`;
          void this.renderTsScratchpadView(bodyEl, sandbox);
          return;
        }
        if (sandbox.kind === 'preview') {
          pathEl.textContent = sandbox.label;
          metaEl.innerHTML = `<span class="file-unchanged-label">${this.escapeHtml(sandbox.title)}</span>`;
          this.renderPreviewSandboxView(bodyEl, sandbox);
          return;
        }
        if (sandbox.kind === 'cli') {
          pathEl.textContent = sandbox.label;
          metaEl.innerHTML = `<span class="file-unchanged-label">${this.escapeHtml(sandbox.title)}</span>`;
          this.renderCliSandboxView(bodyEl, sandbox);
          return;
        }
      } else {
        this.normalizeViewModeForPlugin();
      }
    }
    if (!file) {
      this.viewerLastFilePath = null;
      pathEl.textContent = 'No generated files';
      metaEl.textContent = '';
      bodyEl.innerHTML =
        '<div class="viewer-empty">Select a generated file from the sidebar or paste an OpenAPI spec on the left.</div>';
      return;
    }
    if (this.viewerLastFilePath !== file.path) {
      this.viewerLastFilePath = file.path;
      bodyEl.scrollTop = 0;
    }
    pathEl.textContent = file.path;
    const isChanged = file.status !== 'unchanged';
    metaEl.innerHTML = isChanged
      ? `<span class="file-status-badge ${file.status === 'modified' ? 'mod' : file.status === 'added' ? 'add' : 'del'}">${file.status.toUpperCase()}</span> +${file.addedLines} / -${file.removedLines}`
      : `<span class="file-unchanged-label">Unchanged (${(file.contentByteLen / 1024).toFixed(1)} KB)</span>`;
    // Choose effective render mode
    const effectiveMode =
      !isChanged && (this.viewMode === 'unified' || this.viewMode === 'split') ? 'after' : this.viewMode;

    const expandAllBtn = document.getElementById('btn-expand-all-diff');
    if (expandAllBtn) {
      expandAllBtn.classList.toggle('hidden', effectiveMode !== 'unified' && effectiveMode !== 'split');
      expandAllBtn.classList.toggle('active', this.fullContextDiff);
      expandAllBtn.textContent = this.fullContextDiff ? 'Collapse Context' : 'Expand All Lines';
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
  private async collectTsSdkFilesForScratchpad(sandbox: ResolvedPluginSandbox): Promise<TsScratchpadContext> {
    const entries: LazySdkFileEntry[] = [];
    const changedPaths = new Set<string>();
    if (!this.currentResult) {
      return { entries, changedPaths };
    }
    const populateFromEntries = (fileEntries: readonly PlaygroundFileEntry[], mountPrefix?: string): void => {
      const cleanPrefix = mountPrefix ? mountPrefix.replace(/^\/+|\/+$/g, '') : '';
      for (const f of fileEntries) {
        if (f.status === 'deleted') {
          continue;
        }
        const rawPath = f.path.replace(/^\/+/, '');
        const mountedPath = cleanPrefix ? `${cleanPrefix}/${rawPath.replace(/^src\//, '')}` : rawPath;
        entries.push({
          path: mountedPath,
          status: f.status,
          getContent: () => f.getContent(),
          getBeforeContent: () => f.getBeforeContent(),
        });
        if (!cleanPrefix && (f.status === 'modified' || f.status === 'added')) {
          changedPaths.add(f.path);
        }
      }
    };
    populateFromEntries(this.currentResult.files);
    const mountPrefix = sandbox.typescript?.mountTsSdkPrefix;
    if (!mountPrefix || (this.activePluginId === 0 && this.activeConfigPluginId === null)) {
      return { entries, changedPaths };
    }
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
    populateFromEntries(tsRes.files, mountPrefix);
    return { entries, changedPaths };
  }

  private async renderTsScratchpadView(container: HTMLElement, sandbox: ResolvedPluginSandbox): Promise<void> {
    if (!this.tsScratchpad) {
      container.innerHTML =
        '<div class="viewer-empty"><span class="spinner"></span> Loading in-browser TypeScript 5.9 Language Service (<code>ts-compiler.js</code>)...</div>';
      try {
        const tsApi = await loadTypeScriptCompiler();
        this.tsScratchpad = new TsScratchpadService(tsApi);
      } catch (err) {
        if (this.viewMode === 'try') {
          container.innerHTML = `<div class="viewer-empty">Failed to load TypeScript compiler: ${this.escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
        }
        return;
      }
      if (this.viewMode !== 'try' || this.lifecycleAbort.signal.aborted) {
        return;
      }
    }
    let tsCtx: TsScratchpadContext;
    try {
      tsCtx = await this.collectTsSdkFilesForScratchpad(sandbox);
    } catch (err) {
      if (this.viewMode === 'try') {
        container.innerHTML = `<div class="viewer-empty">Failed to load TypeScript files: ${this.escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
      }
      return;
    }
    if (this.viewMode !== 'try' || this.lifecycleAbort.signal.aborted) {
      return;
    }
    const baselineIdentity = this.currentResult?.baselineLoaded ? this.baselineLabel : 'standalone';
    this.tsScratchpad.updateSdkEntries(tsCtx.entries ?? [], baselineIdentity, {
      ...(sandbox.typescript?.ambientDts ? { ambientDts: sandbox.typescript.ambientDts } : {}),
      ...(sandbox.typescript?.moduleAliases ? { moduleAliases: sandbox.typescript.moduleAliases } : {}),
    });
    const cleanSel = (this.selectedFilePath ?? '').replace(/^\/?(?:src\/)?/, '');
    const selSlash = cleanSel.lastIndexOf('/');
    const rawDir = selSlash > 0 ? cleanSel.slice(0, selSlash) : '';
    const groupDirKey = !cleanSel || rawDir === '' || rawDir.startsWith('_') || rawDir === 'commands' ? '' : rawDir;
    const existingCode = this.tsScratchpad.getCode();
    const isUntouchedStarter = !existingCode.trim() || existingCode === this.tsScratchpadLastAutoCode;
    if (
      isUntouchedStarter ||
      this.tsScratchpadSandboxKey !== sandbox.key ||
      this.tsScratchpadGroupKey !== groupDirKey
    ) {
      if (isUntouchedStarter || this.tsScratchpadSandboxKey !== sandbox.key) {
        const starter = buildDefaultScratchpadCode(
          this.selectedFilePath ?? '',
          tsCtx,
          Boolean(this.currentResult?.patchedIntoBaseline),
          {
            ...(sandbox.typescript?.starterCode ? { starterCode: sandbox.typescript.starterCode } : {}),
            label: sandbox.label,
          },
        );
        this.tsScratchpadLastAutoCode = starter;
        this.tsScratchpad.setPlaygroundCode(starter);
      }
      this.tsScratchpadSandboxKey = sandbox.key;
      this.tsScratchpadGroupKey = groupDirKey;
    }
    const code = this.tsScratchpad.getCode();
    const { diagnostics, elapsedMs } = this.tsScratchpad.check();
    const lineCount = Math.max(1, code.split('\n').length);
    const gutterLines = Array.from({ length: lineCount }, (_, i) => String(i + 1)).join('\n');

    container.innerHTML = `<div class="ts-scratchpad-wrap">
      <div class="ts-scratchpad-toolbar">
        <div class="ts-toolbar-left">
          <strong>${this.escapeHtml(sandbox.label)}</strong>
          <span id="ts-status-pill" class="ts-status-pill ${diagnostics.length === 0 ? 'ok' : 'err'}">${
            diagnostics.length === 0
              ? `0 Type Errors (${elapsedMs}ms)`
              : `${diagnostics.length} Type Error(s) (${elapsedMs}ms)`
          }</span>
        </div>
        <div class="ts-toolbar-right">
          <button id="btn-ts-trigger-ac" class="btn small-btn primary-outline" type="button" title="Trigger TypeScript Autocomplete at cursor (Ctrl+Space)">Autocomplete (Ctrl+Space)</button>
          <button id="btn-ts-reset-snippet" class="btn small-btn" type="button" title="Regenerate starter snippet for the current plugin/file">Reset Snippet</button>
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
      this.tsScratchpadLastAutoCode = '';
      this.tsScratchpadGroupKey = '';
      svc.setPlaygroundCode('');
      void this.renderTsScratchpadView(container, sandbox);
    });
  }

  private renderPreviewSandboxView(container: HTMLElement, sandbox: ResolvedPluginSandbox): void {
    const r = this.currentResult;
    const files = r?.files ?? [];
    const selectedFile = files.find((f) => f.path === this.selectedFilePath) ?? null;
    const previewFile = selectPreviewFile(selectedFile, files);
    const hasIr = Boolean(r?.okForge);
    const defaultTab: PreviewSandboxTab = sandbox.preview?.defaultTab ?? (previewFile ? 'rendered' : 'ir');
    if (this.previewSandboxKey !== sandbox.key || this.previewActiveTab === null) {
      this.previewSandboxKey = sandbox.key;
      this.previewActiveTab = defaultTab === 'rendered' && !previewFile && hasIr ? 'ir' : defaultTab;
    }
    if (this.previewActiveTab === 'ir' && !hasIr && previewFile) {
      this.previewActiveTab = 'rendered';
    }
    const activeTab = this.previewActiveTab;

    container.innerHTML = `<div class="pv-sandbox-wrap">
      <div class="pv-toolbar">
        <div class="pv-toolbar-left">
          <strong>${this.escapeHtml(sandbox.label)}</strong>
          <div class="pv-subtabs" role="tablist">
            ${
              previewFile
                ? `<button class="pv-subtab ${activeTab === 'rendered' ? 'active' : ''}" data-pv-tab="rendered" type="button">Rendered File</button>`
                : ''
            }
            ${
              hasIr
                ? `<button class="pv-subtab ${activeTab === 'ir' ? 'active' : ''}" data-pv-tab="ir" type="button">IR Explorer</button>`
                : ''
            }
          </div>
        </div>
        <div class="pv-toolbar-right">
          ${
            activeTab === 'ir' && hasIr
              ? `<input id="pv-ir-search" class="pv-ir-search" type="search" value="${this.escapeHtml(this.previewIrQuery)}" placeholder="Filter groups, methods, paths, or models..." autocomplete="off" spellcheck="false" />`
              : previewFile
                ? `<span class="pv-file-pill">${this.escapeHtml(previewFile.path)}</span>`
                : ''
          }
        </div>
      </div>
      <div id="pv-sandbox-body" class="pv-sandbox-body"></div>
    </div>`;

    const bodyEl = container.querySelector<HTMLElement>('#pv-sandbox-body');
    const renderBody = (): void => {
      if (!bodyEl) {
        return;
      }
      if (this.previewActiveTab === 'ir' && r?.okForge) {
        const snap = buildIrExplorerSnapshot(r.view, this.previewIrQuery);
        bodyEl.innerHTML = renderIrExplorerHtml(snap, this.previewIrQuery);
      } else {
        bodyEl.innerHTML = renderFilePreviewHtml(previewFile, sandbox);
      }
    };
    renderBody();

    container.querySelectorAll<HTMLButtonElement>('.pv-subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.pvTab as PreviewSandboxTab | undefined;
        if (next && next !== this.previewActiveTab) {
          this.previewActiveTab = next;
          this.renderPreviewSandboxView(container, sandbox);
        }
      });
    });

    const searchInput = container.querySelector<HTMLInputElement>('#pv-ir-search');
    searchInput?.addEventListener('input', () => {
      this.previewIrQuery = searchInput.value;
      if (this.previewIrDebounce !== undefined) {
        clearTimeout(this.previewIrDebounce);
      }
      this.previewIrDebounce = window.setTimeout(() => {
        renderBody();
      }, 60);
    });
  }

  private renderCliSandboxView(container: HTMLElement, sandbox: ResolvedPluginSandbox): void {
    const r = this.currentResult;
    const files = r?.files ?? [];
    const manifestPath = (sandbox.cli?.commandsJsonPath ?? CLI_MANIFEST_PATH).replace(/^\/+/, '');
    const manifestEntry = files.find((f) => f.status !== 'deleted' && f.path.replace(/^\/+/, '') === manifestPath);
    const manifestJson = manifestEntry ? manifestEntry.getContent() : undefined;
    this.cliSandbox.updateModel(r?.okForge ? r.view : null, sandbox.cli, manifestJson);

    const changedPaths = new Set<string>();
    for (const f of files) {
      if (f.status === 'modified' || f.status === 'added') {
        changedPaths.add(f.path);
      }
    }
    const quickChips = this.cliSandbox.getQuickCommandsForContext(this.selectedFilePath ?? '', changedPaths);
    const binName = this.cliSandbox.getBinName();
    if (this.cliSandboxKey !== sandbox.key || !this.cliSandbox.getCommandText().trim()) {
      this.cliSandboxKey = sandbox.key;
      const initialCmd = quickChips[0]?.command ?? `${binName} --help`;
      this.cliSandbox.setCommandText(initialCmd);
    }

    const chipHtml = quickChips
      .map(
        (c) =>
          `<button class="cli-quick-chip ${c.isPatched ? 'patched' : ''}" type="button" data-cli-cmd="${this.escapeHtml(c.command)}" title="${this.escapeHtml(c.command)}">${this.escapeHtml(c.label)}</button>`,
      )
      .join('');

    container.innerHTML = `<div class="cli-sandbox-wrap">
      <div class="cli-quick-bar">
        <div class="cli-quick-chips">
          ${chipHtml}
          <button class="cli-quick-chip" type="button" data-cli-cmd="${this.escapeHtml(binName)} --help">${this.escapeHtml(binName)} --help</button>
        </div>
        <span class="cli-dryrun-note">Dry-Run Simulator · No live requests sent</span>
      </div>
      <div class="cli-prompt-stage">
        <span class="cli-prompt-sigil">$</span>
        <input id="cli-prompt-input" class="cli-prompt-input" type="text" value="${this.escapeHtml(this.cliSandbox.getCommandText())}" placeholder="${this.escapeHtml(binName)} <group> <command> --flag value" autocomplete="off" spellcheck="false" />
        <button id="btn-cli-run" class="btn small-btn primary-outline" type="button">Evaluate</button>
        <div id="cli-ac-popup" class="ts-autocomplete-popup cli-ac-popup hidden"></div>
      </div>
      <div id="cli-output-scroll" class="cli-output-scroll"></div>
    </div>`;

    const inputEl = container.querySelector<HTMLInputElement>('#cli-prompt-input');
    const outputEl = container.querySelector<HTMLElement>('#cli-output-scroll');
    const acPopup = container.querySelector<HTMLElement>('#cli-ac-popup');
    if (!inputEl || !outputEl) {
      return;
    }

    let acItems: CliCompletionItem[] = [];
    let acIndex = 0;

    const renderEval = (res: CliEvalResult): void => {
      if (res.kind === 'empty') {
        outputEl.innerHTML = `<div class="cli-banner cli-banner-warn">${this.escapeHtml(res.message)}</div>`;
        return;
      }
      if (res.kind === 'group-help' || res.kind === 'command-help') {
        outputEl.innerHTML = `<div class="cli-card">
          <div class="cli-card-header">
            <span>${res.kind === 'group-help' ? 'Command Group Help' : 'Command Help'}</span>
            <span class="cli-kv-origin">${this.escapeHtml(binName)}</span>
          </div>
          <div class="cli-card-body">
            <pre class="cli-code-pre">${this.escapeHtml(res.helpText)}</pre>
          </div>
        </div>`;
        return;
      }
      if (res.kind === 'error') {
        const errLines = res.errors.map((e) => `<div>${this.escapeHtml(e)}</div>`).join('');
        const suggBtn = res.suggestion
          ? `<div style="margin-top:4px"><button id="btn-cli-suggestion" class="btn small-btn" type="button" data-cli-sugg="${this.escapeHtml(res.suggestion)}">Use: ${this.escapeHtml(res.suggestion)}</button></div>`
          : '';
        outputEl.innerHTML = `<div class="cli-banner cli-banner-err">${errLines}${suggBtn}</div>`;
        const sBtn = outputEl.querySelector<HTMLButtonElement>('#btn-cli-suggestion');
        sBtn?.addEventListener('click', () => {
          const sugg = sBtn.dataset.cliSugg;
          if (!sugg) {
            return;
          }
          const cur = inputEl.value.trim().split(/\s+/);
          const replaced = cur.length > 1 ? `${cur.slice(0, -1).join(' ')} ${sugg}` : `${binName} ${sugg}`;
          inputEl.value = replaced;
          this.cliSandbox.setCommandText(replaced);
          renderEval(this.cliSandbox.evaluate(replaced));
        });
        return;
      }

      const warnBanner =
        res.warnings.length > 0
          ? `<div class="cli-banner cli-banner-warn">${res.warnings.map((w) => `<div>&#9888; ${this.escapeHtml(w)}</div>`).join('')}</div>`
          : '';
      const methodCls = `cli-method-${res.http.method.toUpperCase()}`;
      const headersHtml = res.http.headers
        .map(
          (h) =>
            `<div class="cli-kv-row"><span class="cli-kv-key">${this.escapeHtml(h.name)}:</span><span>${this.escapeHtml(h.value)}</span>${h.sensitive ? '<span class="cli-kv-origin">env</span>' : ''}</div>`,
        )
        .join('');
      const boundRows = [
        ...res.boundPositionals.map(
          (p) =>
            `<div class="cli-kv-row"><span class="cli-kv-key">&lt;${this.escapeHtml(p.spec.kebabName)}&gt;</span><span>${this.escapeHtml(p.value)}</span><span class="cli-kv-origin">${this.escapeHtml(p.spec.origin)}</span></div>`,
        ),
        ...res.boundOptions.map(
          (o) =>
            `<div class="cli-kv-row"><span class="cli-kv-key">--${this.escapeHtml(o.spec.kebabName)}</span><span>${this.escapeHtml(o.rawValue)}</span><span class="cli-kv-origin">${this.escapeHtml(o.spec.origin)}</span></div>`,
        ),
      ].join('');
      const bodySection = res.http.bodyJson
        ? `<div><div class="cli-sub-label">Request Body (JSON)</div><pre class="cli-code-pre">${this.escapeHtml(res.http.bodyJson)}</pre></div>`
        : '';
      const extrasNote =
        res.jsonFlag || res.jqExpr || res.forceBypassed
          ? `<div class="cli-kv-row">${res.jsonFlag ? '<span class="cli-kv-origin">--json</span>' : ''}${res.jqExpr ? `<span class="cli-kv-origin">--jq ${this.escapeHtml(res.jqExpr)}</span>` : ''}${res.forceBypassed ? '<span class="cli-kv-origin">--force</span>' : ''}</div>`
          : '';

      outputEl.innerHTML = `${warnBanner}
        <div class="cli-card">
          <div class="cli-card-header">
            <span>Synthesized HTTP Request (${this.escapeHtml(res.command.fullCommand)})</span>
            <button id="btn-cli-copy-curl" class="btn small-btn" type="button">Copy curl</button>
          </div>
          <div class="cli-card-body">
            <div class="cli-http-line">
              <span class="cli-method-badge ${methodCls}">${this.escapeHtml(res.http.method)}</span>
              <span>${this.escapeHtml(res.http.url)}</span>
            </div>
            ${extrasNote}
            ${headersHtml ? `<div><div class="cli-sub-label">Headers</div>${headersHtml}</div>` : ''}
            ${boundRows ? `<div><div class="cli-sub-label">Bound Arguments</div>${boundRows}</div>` : ''}
            ${bodySection}
            <div>
              <div class="cli-sub-label">Equivalent curl</div>
              <pre class="cli-code-pre">${this.escapeHtml(res.http.curlSnippet)}</pre>
            </div>
          </div>
        </div>`;

      outputEl.querySelector('#btn-cli-copy-curl')?.addEventListener('click', async () => {
        if (await this.copyTextToClipboard(res.http.curlSnippet)) {
          this.showToast('Copied curl command to clipboard');
        }
      });
    };

    const hideAc = (): void => {
      acPopup?.classList.add('hidden');
      acItems = [];
    };

    const applyCompletion = (item: CliCompletionItem): void => {
      const v = inputEl.value;
      const next = `${v.slice(0, item.replaceStart)}${item.insertText} ${v.slice(item.replaceEnd).replace(/^\s+/, '')}`;
      const cursor = item.replaceStart + item.insertText.length + 1;
      inputEl.value = next;
      inputEl.setSelectionRange(cursor, cursor);
      this.cliSandbox.setCommandText(next);
      hideAc();
      renderEval(this.cliSandbox.evaluate(next));
    };

    const drawAc = (): void => {
      if (!acPopup) {
        return;
      }
      acPopup.innerHTML = acItems
        .map(
          (it, idx) =>
            `<div class="ts-ac-item ${idx === acIndex ? 'active' : ''}" data-ac-idx="${idx}"><span class="ts-ac-kind">${this.escapeHtml(it.kind)}</span><span class="ts-ac-name">${this.escapeHtml(it.label)}</span><span class="ts-ac-detail">${this.escapeHtml(it.detail)}</span></div>`,
        )
        .join('');
      acPopup.querySelectorAll<HTMLElement>('.ts-ac-item').forEach((row) => {
        row.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          const idx = Number(row.dataset.acIdx ?? '0');
          const picked = acItems[idx];
          if (picked) {
            applyCompletion(picked);
          }
        });
      });
    };

    const showAc = (): void => {
      if (!acPopup) {
        return;
      }
      const pos = inputEl.selectionStart ?? inputEl.value.length;
      acItems = this.cliSandbox.getCompletions(inputEl.value, pos);
      if (acItems.length === 0) {
        hideAc();
        return;
      }
      acIndex = 0;
      acPopup.classList.remove('hidden');
      drawAc();
    };

    inputEl.addEventListener('input', () => {
      this.cliSandbox.setCommandText(inputEl.value);
      renderEval(this.cliSandbox.evaluate(inputEl.value));
      if (acPopup && !acPopup.classList.contains('hidden')) {
        showAc();
      }
    });

    inputEl.addEventListener('keydown', (e) => {
      const isAcOpen = Boolean(acPopup && !acPopup.classList.contains('hidden') && acItems.length > 0);
      if (e.key === 'Tab' || (e.ctrlKey && e.key === ' ')) {
        e.preventDefault();
        const picked = acItems[acIndex];
        if (isAcOpen && picked) {
          applyCompletion(picked);
        } else {
          showAc();
        }
        return;
      }
      if (isAcOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          hideAc();
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          acIndex = (acIndex + (e.key === 'ArrowDown' ? 1 : acItems.length - 1)) % acItems.length;
          drawAc();
          return;
        }
        if (e.key === 'Enter') {
          const picked = acItems[acIndex];
          if (picked) {
            e.preventDefault();
            applyCompletion(picked);
            return;
          }
        }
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
          this.cliSandbox.setCommandText(prev);
          renderEval(this.cliSandbox.evaluate(prev));
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        const next = this.cliSandbox.navigateHistory(1, inputEl.value);
        if (next !== null) {
          e.preventDefault();
          inputEl.value = next;
          this.cliSandbox.setCommandText(next);
          renderEval(this.cliSandbox.evaluate(next));
        }
      }
    });

    inputEl.addEventListener('blur', () => {
      window.setTimeout(hideAc, 120);
    });

    container.querySelector('#btn-cli-run')?.addEventListener('click', () => {
      this.cliSandbox.recordHistory(inputEl.value);
      renderEval(this.cliSandbox.evaluate(inputEl.value));
    });

    container.querySelectorAll<HTMLButtonElement>('.cli-quick-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const cmd = chip.dataset.cliCmd;
        if (!cmd) {
          return;
        }
        inputEl.value = cmd;
        this.cliSandbox.setCommandText(cmd);
        this.cliSandbox.recordHistory(cmd);
        renderEval(this.cliSandbox.evaluate(cmd));
        inputEl.focus();
      });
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
