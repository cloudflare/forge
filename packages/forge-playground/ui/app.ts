// Forge Web Playground -- Main UI Application
//
// Connects the zero-copy `wasm32-unknown-unknown` WASM engine (`forge_web_wasm.wasm`)
// to the interactive Replacement Node / Service Bundle Patcher, Full-Picture Conflict
// Diagnostics Panel, Live Custom TS Plugin Editor, and Unified/Split SDK Diff Viewer.

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  type BaselineCatalog,
  type BaselineNodeItem,
  computeJsDiffFiles,
  executeCustomPluginOnView,
  type PlaygroundDiagnostic,
  type PlaygroundFileEntry,
  type PlaygroundResult,
  readBaselineCatalog,
  readResultArena,
} from './arena.ts';
import { computeUnifiedDiff, toSplitDiffRows } from './diff.ts';
import { CUSTOM_PLUGIN_PRESETS, PATCH_SCENARIOS } from './presets.ts';
import { decodeShareHash, encodeShareHash, formatGitHubMarkdown, type ShareableState } from './share.ts';
import {
  buildDefaultScratchpadCode,
  highlightCodeLine,
  loadTypeScriptCompiler,
  type TsCompletionItem,
  TsScratchpadService,
} from './ts_scratchpad.ts';
interface WasmExports {
  memory: WebAssembly.Memory;
  forge_alloc(len: number): number;
  forge_dealloc(ptr: number, len: number): void;
  forge_result_ptr(): number;
  forge_result_len(): number;
  forge_nodes_ptr(): number;
  forge_nodes_len(): number;
  forge_text_ptr(): number;
  forge_text_len(): number;
  forge_load_baseline(specPtr: number, specLen: number, pluginId: number, parseMs: number): number;
  forge_extract_node(keyPtr: number, keyLen: number): number;
  forge_extract_baseline_for_patch(patchPtr: number, patchLen: number, hintPtr: number, hintLen: number): number;
  forge_run_with_patch(
    patchPtr: number,
    patchLen: number,
    hintPtr: number,
    hintLen: number,
    pluginId: number,
    parseMs: number,
  ): number;
}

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

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

class PlaygroundApp {
  private wasm: WasmExports | null = null;
  private catalog: BaselineCatalog | null = null;
  private baselineCustomFilesCache: { code: string; files: Map<string, string> } | null = null;
  private asyncLoadSeq = 0;
  private activePluginId = PLUGIN_CF_CLI;
  private baselineMode: 'cloudflare' | 'none' | 'inline' | string = 'cloudflare';
  private customBaselineJson = '';
  private baselineLabel = 'Cloudflare api-schemas Baseline';
  private patchJson = '';
  private targetHint = '';
  private customPluginCode = CUSTOM_PLUGIN_PRESETS[0]!.code;
  private currentResult: PlaygroundResult | null = null;
  private selectedFilePath: string | null = null;
  private viewMode: 'unified' | 'split' | 'after' | 'before' | 'try-ts' = 'unified';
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
  private tsScratchpadDebounce: number | undefined;
  private viewerScrollRaf = 0;
  private previousPatchState: { patchJson: string; targetHint: string } | null = null;
  private changedFilesOnly = false;
  private fileFilterQuery = '';
  private nodeModalFilterKind: 'all' | 'group' | 'path' | 'schema' = 'all';
  private nodeModalQuery = '';
  private patchDebounceTimer: number | undefined;
  async init(): Promise<void> {
    this.bindDomEvents();
    this.setStatus('Loading Forge WASM engine...', true);

    try {
      const hasEmbeddedMarker = Boolean(
        (window as unknown as { __FORGE_INITIAL_STATE__?: unknown }).__FORGE_INITIAL_STATE__ ||
        document.querySelector('meta[name="forge-embedded-state"]'),
      );
      document.body.classList.toggle('embedded-preview', hasEmbeddedMarker);
      const urlParams = new URLSearchParams(window.location.search);
      const urlBaselineParam = urlParams.get('baseline');
      const hasUrlOverride = Boolean(urlParams.get('url') || urlParams.get('before') || urlParams.get('after'));
      const initialStatePromise = decodeShareHash(window.location.hash).then(
        (hashState) => hashState ?? (!hasUrlOverride ? this.resolveEmbeddedInitialState() : null),
      );

      const wasmResp = await fetch('forge_web_wasm.wasm');
      if (!wasmResp.ok) {
        throw new Error(`Failed to fetch forge_web_wasm.wasm: ${wasmResp.status}`);
      }
      const wasmBytes = await wasmResp.arrayBuffer();
      const [{ instance }, initialHashState] = await Promise.all([
        WebAssembly.instantiate(wasmBytes, {}),
        initialStatePromise,
      ]);
      this.wasm = instance.exports as unknown as WasmExports;
      if (initialHashState) {
        this.activePluginId = initialHashState.p ?? PLUGIN_CF_CLI;
        if (initialHashState.b) {
          this.baselineMode = initialHashState.b;
        }
        if (initialHashState.bj) {
          this.customBaselineJson = initialHashState.bj;
        }
        this.patchJson = initialHashState.j ?? '';
        this.targetHint = initialHashState.h ?? '';
        if (initialHashState.c) {
          this.customPluginCode = initialHashState.c;
        }
        if (initialHashState.f) {
          this.selectedFilePath = initialHashState.f;
        }
        if (initialHashState.v) {
          this.viewMode = initialHashState.v;
        }
        if (initialHashState.d !== undefined) {
          this.changedFilesOnly = initialHashState.d;
        }
        this.syncInputsFromState();
      } else if (urlBaselineParam) {
        this.baselineMode = urlBaselineParam === 'none' ? 'none' : urlBaselineParam;
      }
      await this.loadConfiguredBaseline();
    } catch (err) {
      this.setStatus(`Initialization error: ${err instanceof Error ? err.message : String(err)}`, false, true);
    }
  }

  private async resolveEmbeddedInitialState(): Promise<ShareableState | null> {
    const winState = (window as unknown as { __FORGE_INITIAL_STATE__?: Record<string, unknown> })
      .__FORGE_INITIAL_STATE__;
    let raw: Record<string, unknown> | null = winState && typeof winState === 'object' ? winState : null;
    if (!raw && document.querySelector('meta[name="forge-embedded-state"]')) {
      try {
        const resp = await fetch('embedded-state.json');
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
      c: typeof raw.c === 'string' ? raw.c : undefined,
      f: typeof raw.f === 'string' ? raw.f : undefined,
      v:
        raw.v === 'unified' || raw.v === 'split' || raw.v === 'after' || raw.v === 'before' || raw.v === 'try-ts'
          ? raw.v
          : 'unified',
      d: typeof raw.d === 'boolean' ? raw.d : true,
    };
  }

  private async loadConfiguredBaseline(): Promise<void> {
    const seq = ++this.asyncLoadSeq;
    const urlParams = new URLSearchParams(window.location.search);
    this.syncBaselineSelectUi();
    if (this.baselineMode === 'none') {
      this.baselineLabel = 'No Baseline (Standalone Spec)';
      await this.clearBaselineInWasm();
      if (!this.patchJson.trim()) {
        this.patchJson = STANDALONE_STARTER_SPEC;
        this.targetHint = '';
        this.syncInputsFromState();
      }
      this.runCurrentPatch();
      return;
    }
    if (this.baselineMode === 'inline' && this.customBaselineJson) {
      this.baselineLabel = 'Custom In-Memory Baseline';
      await this.loadBaselineBytes(utf8Encoder.encode(this.customBaselineJson), 0);
      if (this.patchJson) {
        this.runCurrentPatch();
      }
      return;
    }

    this.setStatus(
      this.baselineMode === 'cloudflare'
        ? 'Loading public Cloudflare api-schemas baseline (openapi.baseline.json.gz)...'
        : `Loading custom baseline (${this.baselineMode})...`,
      true,
    );
    const t0 = performance.now();
    let specBytes: Uint8Array;
    if (this.baselineMode !== 'cloudflare') {
      this.baselineLabel = `Custom Baseline (${this.baselineMode})`;
      const resp = await fetch(this.baselineMode);
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      if (!resp.ok) {
        throw new Error(`Could not fetch baseline from ${this.baselineMode}: ${resp.status}`);
      }
      const text = await resp.text();
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      const parsed = this.parseJsonOrYamlObject(text);
      specBytes = utf8Encoder.encode(JSON.stringify(parsed));
    } else {
      this.baselineLabel = 'Cloudflare api-schemas Baseline';
      const gzResp = await fetch('openapi.baseline.json.gz');
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      if (!gzResp.ok) {
        throw new Error(`Failed to fetch openapi.baseline.json.gz: ${gzResp.status}`);
      }
      const contentEncoding = (gzResp.headers.get('content-encoding') ?? '').toLowerCase();
      if (contentEncoding.includes('gzip')) {
        specBytes = new Uint8Array(await gzResp.arrayBuffer());
      } else if (typeof DecompressionStream !== 'undefined') {
        const rawBytes = new Uint8Array(await gzResp.arrayBuffer());
        if (rawBytes[0] === 0x1f && rawBytes[1] === 0x8b && gzResp.body) {
          const ds = new DecompressionStream('gzip');
          const stream = new Blob([rawBytes]).stream().pipeThrough(ds);
          specBytes = new Uint8Array(await new Response(stream).arrayBuffer());
        } else {
          specBytes = rawBytes;
        }
      } else {
        specBytes = new Uint8Array(await gzResp.arrayBuffer());
      }
      if (seq !== this.asyncLoadSeq) {
        return;
      }
    }

    const fetchMs = Math.round(performance.now() - t0);
    await this.loadBaselineBytes(specBytes, fetchMs);
    if (seq !== this.asyncLoadSeq) {
      return;
    }

    const beforeParam = urlParams.get('before');
    const urlParam = urlParams.get('url');
    if (beforeParam && urlParam) {
      const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
      if (urlInput) {
        urlInput.value = urlParam;
      }
      await this.loadBeforeAndAfterFromUrls(beforeParam, urlParam);
    } else if (urlParam) {
      const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
      if (urlInput) {
        urlInput.value = urlParam;
      }
      await this.loadFromUrl(urlParam);
    } else if (this.patchJson) {
      this.runCurrentPatch();
    }
  }

  private async clearBaselineInWasm(): Promise<void> {
    if (!this.wasm) {
      return;
    }
    this.wasm.forge_load_baseline(0, 0, this.activePluginId, 0);
    this.catalog = readBaselineCatalog(
      this.wasm.memory.buffer,
      this.wasm.forge_nodes_ptr(),
      this.wasm.forge_nodes_len(),
    );
    this.baselineCustomFilesCache = null;
    this.updateBaselineHeaderBadge(0);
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

  private async loadBeforeAndAfterFromUrls(beforeUrl: string, afterUrl: string): Promise<void> {
    const seq = ++this.asyncLoadSeq;
    this.setStatus(`Fetching before (${beforeUrl}) and after (${afterUrl})...`, true);
    try {
      const [bResp, aResp] = await Promise.all([fetch(beforeUrl.trim()), fetch(afterUrl.trim())]);
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      if (!bResp.ok) {
        throw new Error(`Before URL HTTP ${bResp.status} ${bResp.statusText}`);
      }
      if (!aResp.ok) {
        throw new Error(`After URL HTTP ${aResp.status} ${aResp.statusText}`);
      }
      const [bText, aText] = await Promise.all([bResp.text(), aResp.text()]);
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      const beforeObj = this.parseJsonOrYamlObject(bText);
      const afterObj = this.parseJsonOrYamlObject(aText);
      const delta = this.computeDeltaPatch(beforeObj, afterObj);
      this.patchJson = JSON.stringify(delta, null, 2);
      const repSchemas = delta['x-forge-replace-schemas'] as Record<string, string> | undefined;
      const repPaths = delta['x-forge-replace-paths'] as Record<string, string> | undefined;
      const hintParts: string[] = [];
      for (const [o, n] of Object.entries(repSchemas ?? {})) {
        hintParts.push(`${o}->${n}`);
      }
      for (const [o, n] of Object.entries(repPaths ?? {})) {
        hintParts.push(`${o}->${n}`);
      }
      this.targetHint = hintParts.join('|');
      this.syncInputsFromState();
      this.runCurrentPatch();
      this.setStatus('', false);
      this.showToast(`Loaded Before vs. After diff from ${afterUrl}`);
    } catch (err) {
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`Could not load Before/After URLs: ${msg}`, false, true);
      this.showToast(`Could not load Before/After URLs: ${msg}`, true);
    }
  }

  private canonicalizeJson(val: unknown): unknown {
    if (Array.isArray(val)) {
      return val.map((item) => this.canonicalizeJson(item));
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(rec).sort()) {
        out[k] = this.canonicalizeJson(rec[k]);
      }
      return out;
    }
    return val;
  }

  private countReplacedLines(beforeVal: unknown, afterVal: unknown): { replaceDiff: number; separateDiff: number } {
    const a = JSON.stringify(this.canonicalizeJson(beforeVal), null, 2).split('\n');
    const b = JSON.stringify(this.canonicalizeJson(afterVal), null, 2).split('\n');
    const n = a.length;
    const m = b.length;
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
  ): { replaceMap: Record<string, string>; remainingDeleted: string[] } {
    const replaceMap: Record<string, string> = {};
    if (deletedKeys.length === 0 || addedKeys.length === 0) {
      return { replaceMap, remainingDeleted: deletedKeys };
    }
    const candidates: Array<{ oldK: string; newK: string; score: number; replaceDiff: number }> = [];
    for (const oldK of deletedKeys) {
      for (const newK of addedKeys) {
        const { replaceDiff, separateDiff } = this.countReplacedLines(beforeMap[oldK], afterMap[newK]);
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
    const usedOld = new Set<string>();
    const usedNew = new Set<string>();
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

  private computeDeltaPatch(
    beforeDoc: Record<string, unknown>,
    afterDoc: Record<string, unknown>,
  ): Record<string, unknown> {
    const bPaths = (beforeDoc.paths as Record<string, unknown> | undefined) ?? {};
    const aPaths = (afterDoc.paths as Record<string, unknown> | undefined) ?? {};
    const bComp = (beforeDoc.components as Record<string, unknown> | undefined) ?? {};
    const aComp = (afterDoc.components as Record<string, unknown> | undefined) ?? {};
    const bSchemas = (bComp.schemas as Record<string, unknown> | undefined) ?? {};
    const aSchemas = (aComp.schemas as Record<string, unknown> | undefined) ?? {};

    const changedPaths: Record<string, unknown> = {};
    const addedPaths: string[] = [];
    let deletedPaths: string[] = [];
    for (const [k, v] of Object.entries(aPaths)) {
      if (!Object.hasOwn(bPaths, k)) {
        changedPaths[k] = v;
        addedPaths.push(k);
      } else if (JSON.stringify(bPaths[k]) !== JSON.stringify(v)) {
        changedPaths[k] = v;
      }
    }
    for (const k of Object.keys(bPaths)) {
      if (!Object.hasOwn(aPaths, k)) {
        deletedPaths.push(k);
      }
    }
    const pairedPaths = this.pairByMinimumDiff(deletedPaths, addedPaths, bPaths, aPaths);
    const replacePaths = pairedPaths.replaceMap;
    deletedPaths = pairedPaths.remainingDeleted;

    const changedSchemas: Record<string, unknown> = {};
    const addedSchemas: string[] = [];
    let deletedSchemas: string[] = [];
    for (const [k, v] of Object.entries(aSchemas)) {
      if (!Object.hasOwn(bSchemas, k)) {
        changedSchemas[k] = v;
        addedSchemas.push(k);
      } else if (JSON.stringify(bSchemas[k]) !== JSON.stringify(v)) {
        changedSchemas[k] = v;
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

    const patch: Record<string, unknown> = {};
    const aInfo = (afterDoc.info as Record<string, unknown> | undefined) ?? {};
    const bInfo = (beforeDoc.info as Record<string, unknown> | undefined) ?? {};
    const prefix = aInfo['x-public-prefix'] ?? afterDoc['x-public-prefix'] ?? bInfo['x-public-prefix'];
    if (typeof prefix === 'string' && prefix) {
      patch.openapi = typeof afterDoc.openapi === 'string' ? afterDoc.openapi : '3.0.3';
      patch.info = {
        title: typeof aInfo.title === 'string' ? aInfo.title : 'Service Bundle Patch',
        version: typeof aInfo.version === 'string' ? aInfo.version : '1.0.0',
        'x-public-prefix': prefix,
      };
    }
    if (Object.keys(changedPaths).length > 0) {
      patch.paths = changedPaths;
    }
    if (Object.keys(changedSchemas).length > 0) {
      patch.components = { schemas: changedSchemas };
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

  private async loadFromUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!trimmed) {
      return;
    }
    const seq = ++this.asyncLoadSeq;
    this.setStatus(`Fetching ${trimmed}...`, true);
    try {
      const resp = await fetch(trimmed);
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      const text = await resp.text();
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      await this.handleUploadedOrFetchedJsonText(text, trimmed);
    } catch (err) {
      if (seq !== this.asyncLoadSeq) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`Could not load URL (${trimmed}): ${msg}`, false, true);
      this.showToast(`Could not load URL: ${msg}`, true);
    }
  }

  private async handleUploadedOrFetchedJsonText(text: string, sourceLabel: string): Promise<void> {
    const parsed = this.parseJsonOrYamlObject(text);
    const hasOpenApi = typeof parsed.openapi === 'string';
    const hasPaths = typeof parsed.paths === 'object' && parsed.paths !== null;
    const infoObj =
      typeof parsed.info === 'object' && parsed.info !== null ? (parsed.info as Record<string, unknown>) : null;
    const hasPublicPrefix =
      typeof infoObj?.['x-public-prefix'] === 'string' || typeof parsed['x-public-prefix'] === 'string';
    const pathCount = hasPaths ? Object.keys(parsed.paths as object).length : 0;

    if (hasOpenApi && hasPaths && !hasPublicPrefix && pathCount > 50) {
      // Full standalone OpenAPI spec -> load as the active baseline
      this.patchJson = '';
      this.targetHint = '';
      this.syncInputsFromState();
      await this.loadBaselineBytes(utf8Encoder.encode(JSON.stringify(parsed)), 0);
      this.showToast(`Loaded full OpenAPI spec (${pathCount.toLocaleString()} paths) from ${sourceLabel}`);
    } else {
      // Service bundle (x-public-prefix), partial OpenAPI, path item, operation, or schema -> auto-detect & patch into baseline
      this.patchJson = JSON.stringify(parsed, null, 2);
      this.targetHint = '';
      this.syncInputsFromState();
      this.runCurrentPatch();
      this.setStatus('', false);
      this.showToast(`Auto-detected & patched ${sourceLabel} into baseline`);
    }
  }

  private async loadBaselineBytes(specBytes: Uint8Array, parseMs: number): Promise<void> {
    if (!this.wasm) {
      return;
    }
    this.setStatus(
      `Indexing ${(specBytes.byteLength / (1024 * 1024)).toFixed(1)} MB OpenAPI baseline in WASM...`,
      true,
    );
    // Allow UI status to paint before synchronous WASM execution
    const { promise: paintPromise, resolve: resolvePaint } = Promise.withResolvers<void>();
    setTimeout(resolvePaint, 10);
    await paintPromise;

    const t0 = performance.now();
    const ptr = specBytes.byteLength > 0 ? this.wasm.forge_alloc(specBytes.byteLength) : 0;
    if (specBytes.byteLength > 0 && ptr === 0) {
      throw new Error(`Forge WASM allocation failed (${specBytes.byteLength} bytes)`);
    }
    try {
      if (specBytes.byteLength > 0) {
        new Uint8Array(this.wasm.memory.buffer, ptr, specBytes.byteLength).set(specBytes);
      }
      const runPluginId = this.activePluginId === PLUGIN_CUSTOM_JS ? PLUGIN_CUSTOM_JS : this.activePluginId;
      this.wasm.forge_load_baseline(ptr, specBytes.byteLength, runPluginId, parseMs);
    } finally {
      if (ptr !== 0) {
        this.wasm.forge_dealloc(ptr, specBytes.byteLength);
      }
    }
    const wasmMs = Math.round(performance.now() - t0);

    this.catalog = readBaselineCatalog(
      this.wasm.memory.buffer,
      this.wasm.forge_nodes_ptr(),
      this.wasm.forge_nodes_len(),
    );
    this.baselineCustomFilesCache = null;

    let result = readResultArena(
      this.wasm.memory.buffer,
      this.wasm.forge_result_ptr(),
      this.wasm.forge_result_len(),
      wasmMs,
    );
    if (this.activePluginId === PLUGIN_CUSTOM_JS) {
      result = this.augmentWithCustomPlugin(result, false);
    }
    if (!this.patchJson) {
      this.changedFilesOnly = false;
      if (this.viewMode === 'unified' || this.viewMode === 'split') {
        this.viewMode = 'after';
      }
    }
    this.ensureValidSelectedFile();
    this.updateBaselineHeaderBadge(wasmMs);
    this.renderAll();
    this.setStatus('', false);
  }

  private writeUtf8ToWasm(str: string): { ptr: number; len: number } {
    if (!this.wasm || str.length === 0) {
      return { ptr: 0, len: 0 };
    }
    const bytes = utf8Encoder.encode(str);
    const ptr = this.wasm.forge_alloc(bytes.byteLength);
    if (ptr === 0) {
      throw new Error(`Forge WASM allocation failed (${bytes.byteLength} bytes)`);
    }
    new Uint8Array(this.wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
    return { ptr, len: bytes.byteLength };
  }

  extractBaselineNode(key: string): void {
    if (!this.wasm) {
      return;
    }
    const { ptr, len } = this.writeUtf8ToWasm(key);
    let ok = 0;
    try {
      ok = this.wasm.forge_extract_node(ptr, len);
    } finally {
      if (len > 0) {
        this.wasm.forge_dealloc(ptr, len);
      }
    }
    if (ok === 1) {
      const textPtr = this.wasm.forge_text_ptr();
      const textLen = this.wasm.forge_text_len();
      const extracted = utf8Decoder.decode(new Uint8Array(this.wasm.memory.buffer, textPtr, textLen));
      if (this.patchJson !== extracted) {
        this.previousPatchState = { patchJson: this.patchJson, targetHint: this.targetHint };
        document.getElementById('btn-undo-load')?.classList.remove('hidden');
      }
      this.patchJson = extracted;
      this.targetHint = key;
      this.syncInputsFromState();
      this.closeNodeModal();
      document.getElementById('quick-search-dropdown')?.classList.add('hidden');
      this.runCurrentPatch();
      this.showToast(`Loaded ${key.replace(/^(?:group|file):/, '')} -- click "Undo Load" to cancel`);
    } else {
      this.showToast(`Could not find node "${key}" in baseline`, true);
    }
  }

  runCurrentPatch(): void {
    if (!this.wasm) {
      return;
    }
    const t0 = performance.now();
    let effectivePatchJson = this.patchJson;
    const trimmedPatch = effectivePatchJson.trim();
    if (trimmedPatch.length > 0 && !trimmedPatch.startsWith('{')) {
      try {
        effectivePatchJson = JSON.stringify(this.parseJsonOrYamlObject(trimmedPatch));
      } catch {
        // Leave as-is so the Rust parser surfaces the diagnostic
      }
    }
    const patchSlice = this.writeUtf8ToWasm(effectivePatchJson);
    let hintSlice = { ptr: 0, len: 0 };
    try {
      hintSlice = this.writeUtf8ToWasm(this.targetHint);
      this.wasm.forge_run_with_patch(
        patchSlice.ptr,
        patchSlice.len,
        hintSlice.ptr,
        hintSlice.len,
        this.activePluginId,
        0,
      );
    } finally {
      if (patchSlice.len > 0) {
        this.wasm.forge_dealloc(patchSlice.ptr, patchSlice.len);
      }
      if (hintSlice.len > 0) {
        this.wasm.forge_dealloc(hintSlice.ptr, hintSlice.len);
      }
    }
    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
    let result = readResultArena(
      this.wasm.memory.buffer,
      this.wasm.forge_result_ptr(),
      this.wasm.forge_result_len(),
      elapsedMs,
    );

    if (this.activePluginId === PLUGIN_CUSTOM_JS && result.okForge) {
      result = this.augmentWithCustomPlugin(result, result.patchedIntoBaseline);
    }

    // Automatically toggle `changedFilesOnly` when patching produces diffs; if 0 files changed on this target, show all files
    const totalChanged = result.diffStats.addedFiles + result.diffStats.modifiedFiles + result.diffStats.deletedFiles;
    if (result.patchedIntoBaseline && totalChanged > 0 && totalChanged < result.files.length) {
      this.changedFilesOnly = true;
      if (this.viewMode === 'after' || this.viewMode === 'before') {
        this.viewMode = 'unified';
      }
    } else {
      this.changedFilesOnly = false;
      if (!result.patchedIntoBaseline && (this.viewMode === 'unified' || this.viewMode === 'split')) {
        this.viewMode = 'after';
      }
    }

    this.currentResult = result;
    this.ensureValidSelectedFile();
    this.renderAll();
  }
  private augmentWithCustomPlugin(result: PlaygroundResult, isPatched: boolean): PlaygroundResult {
    const t0 = performance.now();
    try {
      // Evaluate `afterMap` before any baseline WASM call: `result.view` borrows
      // `engine.result_arena` in WASM linear memory, and a subsequent `forge_run_with_patch`
      // overwrites that buffer (and may grow WASM memory, detaching the ArrayBuffer).
      const afterMap = executeCustomPluginOnView(result.view, this.customPluginCode);
      let beforeMap: Map<string, string> | null = null;
      if (isPatched && this.wasm) {
        if (!this.baselineCustomFilesCache || this.baselineCustomFilesCache.code !== this.customPluginCode) {
          this.wasm.forge_run_with_patch(0, 0, 0, 0, PLUGIN_CUSTOM_JS, 0);
          const baseRes = readResultArena(
            this.wasm.memory.buffer,
            this.wasm.forge_result_ptr(),
            this.wasm.forge_result_len(),
            0,
          );
          const baseFiles = executeCustomPluginOnView(baseRes.view, this.customPluginCode);
          this.baselineCustomFilesCache = { code: this.customPluginCode, files: baseFiles };
        }
        beforeMap = this.baselineCustomFilesCache.files;
      } else if (!isPatched) {
        this.baselineCustomFilesCache = { code: this.customPluginCode, files: afterMap };
      }

      const { files, diffStats } = computeJsDiffFiles(isPatched ? beforeMap : null, afterMap);
      const customMs = Math.max(1, Math.round(performance.now() - t0));
      return {
        ...result,
        okPlugin: true,
        generateMs: result.generateMs + customMs,
        files,
        diffStats,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const diag: PlaygroundDiagnostic = {
        severity: 'error',
        code: 'CUSTOM_PLUGIN_ERROR',
        message: `Custom TS Plugin threw an error: ${msg}`,
        jsonPointer: '',
        relatedPointer: '',
      };
      return {
        ...result,
        okPlugin: false,
        diagnostics: [diag, ...result.diagnostics],
      };
    }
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
    // Prefer a modified or added file first
    const firstChanged = pool.find((f) => f.status !== 'unchanged');
    if (firstChanged) {
      this.selectedFilePath = firstChanged.path;
      return;
    }
    // Otherwise match the current service group across targets (e.g. `src/abuse_reports/cli.ts` -> `abuseReports/server.ts`)
    if (this.selectedFilePath) {
      const normGroup = (p: string) =>
        p
          .replace(/^\/?(?:src\/)?/, '')
          .replace(/\/[^/]+$/, '')
          .replace(/[_-]/g, '')
          .toLowerCase();
      const prevGroup = normGroup(this.selectedFilePath);
      if (prevGroup) {
        const groupMatch =
          pool.find(
            (f) =>
              normGroup(f.path) === prevGroup &&
              (f.path.endsWith('/server.ts') || f.path.endsWith('/cli.ts') || f.path.endsWith('/client.ts')),
          ) ?? pool.find((f) => normGroup(f.path) === prevGroup);
        if (groupMatch) {
          this.selectedFilePath = groupMatch.path;
          return;
        }
      }
    }
    this.selectedFilePath = pool[0]!.path;
  }

  private applyScenario(scenario: (typeof PATCH_SCENARIOS)[number]): void {
    this.patchJson = scenario.json;
    this.targetHint = scenario.hint;
    this.syncInputsFromState();
    if (this.baselineMode === 'none') {
      this.baselineMode = 'cloudflare';
      this.customBaselineJson = '';
      this.syncBaselineSelectUi();
      void this.loadConfiguredBaseline();
      return;
    }
    this.runCurrentPatch();
  }

  private syncInputsFromState(): void {
    const patchInput = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    if (patchInput && patchInput.value !== this.patchJson) {
      patchInput.value = this.patchJson;
      this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
    }
    const hintInput = document.getElementById('target-hint-input') as HTMLInputElement | null;
    if (hintInput && hintInput.value !== this.targetHint) {
      hintInput.value = this.targetHint;
    }
    const customInput = document.getElementById('custom-plugin-editor') as HTMLTextAreaElement | null;
    if (customInput && customInput.value !== this.customPluginCode) {
      customInput.value = this.customPluginCode;
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
    }
  }

  private updateEditorLineNumbers(textareaId: string, gutterId: string): void {
    const ta = document.getElementById(textareaId) as HTMLTextAreaElement | null;
    const gutter = document.getElementById(gutterId);
    if (!ta || !gutter) {
      return;
    }
    const count = Math.max(1, ta.value.split('\n').length);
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
    const count = lineCount ?? Math.max(1, ta.value.split('\n').length);
    const gutterHtml: string[] = [];
    const backdropHtml: string[] = [];
    for (let i = 1; i <= count; i++) {
      const isError = this.openApiErrorLines.has(i);
      const isChanged = this.openApiChangedLines.has(i);
      const isPulse = this.openApiPulseLine === i;
      if (isError) {
        gutterHtml.push(`<span class="gutter-ln-error">${i} !</span>`);
      } else if (isChanged) {
        gutterHtml.push(`<span class="gutter-ln-changed">${i} +</span>`);
      } else {
        gutterHtml.push(`${i}  `);
      }
      backdropHtml.push(
        `<div class="patch-bg-line${isError ? ' error' : isChanged ? ' changed' : ''}${isPulse ? ' jump-pulse' : ''}"></div>`,
      );
    }
    gutter.innerHTML = gutterHtml.join('\n');
    if (backdrop) {
      backdrop.innerHTML = backdropHtml.join('');
      backdrop.scrollTop = ta.scrollTop;
    }
    const isYaml = Boolean(ta.value.trim() && !ta.value.trim().startsWith('{'));
    const titleEl = document.getElementById('openapi-card-title');
    if (titleEl) {
      titleEl.textContent = isYaml ? 'OpenAPI YAML' : 'OpenAPI JSON';
    }
    const toggleBtn = document.getElementById('btn-toggle-yaml-json');
    if (toggleBtn) {
      toggleBtn.textContent = isYaml ? 'JSON' : 'YAML';
      toggleBtn.title = isYaml ? 'Convert OpenAPI YAML back to JSON' : 'Convert OpenAPI JSON to YAML';
    }
  }

  private scrollPatchEditorToLine(line1Based: number, pulse = true): void {
    const ta = document.getElementById('patch-editor') as HTMLTextAreaElement | null;
    const gutter = document.getElementById('patch-gutter');
    const backdrop = document.getElementById('patch-backdrop');
    if (!ta) {
      return;
    }
    const targetTop = Math.max(0, (line1Based - 1) * 18 - (ta.clientHeight || 260) * 0.35);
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
        this.patchJson = patchEditor.value;
        this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
        this.updatePatchAutocomplete(patchEditor, inputEv.data ?? '');
        clearTimeout(this.patchDebounceTimer);
        this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(), 220);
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
      // Drag & drop JSON file into patch editor
      patchEditor.addEventListener('dragover', (e) => {
        e.preventDefault();
        patchEditor.classList.add('drag-over');
      });
      patchEditor.addEventListener('dragleave', () => {
        patchEditor.classList.remove('drag-over');
      });
      patchEditor.addEventListener('drop', async (e) => {
        e.preventDefault();
        patchEditor.classList.remove('drag-over');
        const file = e.dataTransfer?.files?.[0];
        if (file) {
          try {
            const text = await file.text();
            await this.handleUploadedOrFetchedJsonText(text, file.name);
          } catch (err) {
            this.showToast(`Invalid JSON in ${file.name}: ${err instanceof Error ? err.message : String(err)}`, true);
          }
        }
      });
    }

    // Inline Quick-Search / Jump Bar in the OpenAPI JSON editor header
    const quickSearchInput = document.getElementById('quick-node-search') as HTMLInputElement | null;
    const quickSearchDropdown = document.getElementById('quick-search-dropdown');
    if (quickSearchInput && quickSearchDropdown) {
      const updateQuickDropdown = () => {
        if (!this.catalog) {
          return;
        }
        const q = quickSearchInput.value.trim();
        const items = this.catalog.search(q, 'all', 25);
        if (items.length === 0) {
          quickSearchDropdown.innerHTML = `<div class="quick-search-empty">No matching service, path, or schema</div>`;
        } else {
          quickSearchDropdown.innerHTML = items
            .map((item) => {
              const badge = item.kind === 'group' ? 'SERVICE' : item.kind === 'path' ? 'PATH' : 'SCHEMA';
              return `<button class="quick-search-item" type="button" data-node-key="${this.escapeHtml(item.key)}">
                <span class="node-badge kind-${item.kind}">${badge}</span>
                <code class="quick-item-key">${this.escapeHtml(item.label)}</code>
              </button>`;
            })
            .join('');
          quickSearchDropdown.querySelectorAll<HTMLButtonElement>('button[data-node-key]').forEach((btn) => {
            btn.addEventListener('mousedown', (e) => {
              e.preventDefault();
              const key = btn.dataset.nodeKey;
              if (key) {
                quickSearchInput.value = '';
                quickSearchDropdown.classList.add('hidden');
                this.extractBaselineNode(key);
              }
            });
          });
        }
        quickSearchDropdown.classList.remove('hidden');
      };
      quickSearchInput.addEventListener('focus', updateQuickDropdown);
      quickSearchInput.addEventListener('input', updateQuickDropdown);
      quickSearchInput.addEventListener('blur', () => {
        window.setTimeout(() => quickSearchDropdown.classList.add('hidden'), 150);
      });
    }

    // Clicking the `Editing: <node> ×` chip detaches the origin replacement mapping
    document.getElementById('editing-origin-chip')?.addEventListener('click', () => {
      this.targetHint = '';
      this.runCurrentPatch();
      this.showToast('Detached origin mapping -- merging purely by exact OpenAPI keys');
    });

    // Undo loading a baseline node and restore the previous patch
    document.getElementById('btn-undo-load')?.addEventListener('click', () => {
      if (this.previousPatchState) {
        this.patchJson = this.previousPatchState.patchJson;
        this.targetHint = this.previousPatchState.targetHint;
        this.previousPatchState = null;
      } else {
        this.patchJson = '';
        this.targetHint = '';
      }
      document.getElementById('btn-undo-load')?.classList.add('hidden');
      this.syncInputsFromState();
      this.runCurrentPatch();
      this.showToast('Restored previous patch in editor');
    });

    // Jump to next changed line in OpenAPI JSON editor
    document.getElementById('btn-jump-openapi-change')?.addEventListener('click', () => {
      const sorted = Array.from(this.openApiChangedLines).sort((a, b) => a - b);
      if (sorted.length === 0) {
        return;
      }
      const targetLine = sorted[this.openApiChangeCursor % sorted.length]!;
      this.openApiChangeCursor = (this.openApiChangeCursor + 1) % sorted.length;
      this.scrollPatchEditorToLine(targetLine, true);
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
      window.addEventListener('mousemove', (e) => {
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
      });
      window.addEventListener('mouseup', () => {
        if (dragging) {
          dragging = false;
          resizer.classList.remove('dragging');
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
        }
      });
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
        this.customBaselineJson = normalizedJson;
        const infoObj =
          typeof parsed.info === 'object' && parsed.info !== null ? (parsed.info as Record<string, unknown>) : null;
        const title = typeof infoObj?.title === 'string' ? infoObj.title : 'Custom Spec';
        this.baselineLabel = `Custom Baseline (${title})`;
        this.syncBaselineSelectUi();
        await this.loadBaselineBytes(utf8Encoder.encode(normalizedJson), 0);
        this.runCurrentPatch();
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
        this.baselineMode = 'cloudflare';
        this.customBaselineJson = '';
        await this.loadConfiguredBaseline();
        this.showToast('Switched to Cloudflare api-schemas baseline');
      } else if (val === 'none') {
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
          this.syncInputsFromState();
        }
        await this.loadConfiguredBaseline();
        this.showToast('Switched to Standalone Spec Mode (No Baseline)');
      } else if (val === 'custom-url') {
        const urlInput = document.getElementById('load-url-input') as HTMLInputElement | null;
        const candidateUrl =
          urlInput?.value.trim() || window.prompt('Enter custom baseline OpenAPI JSON/YAML URL:')?.trim() || '';
        if (!candidateUrl) {
          this.syncBaselineSelectUi();
          return;
        }
        this.baselineMode = candidateUrl;
        this.customBaselineJson = '';
        try {
          await this.loadConfiguredBaseline();
          this.showToast(`Loaded custom baseline from ${candidateUrl}`);
        } catch (err) {
          this.showToast(`Could not load baseline URL: ${err instanceof Error ? err.message : String(err)}`, true);
          this.baselineMode = 'cloudflare';
          this.syncBaselineSelectUi();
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
        this.patchJson = isCurrentlyJson
          ? stringifyYaml(parsed, { indent: 2, lineWidth: 0 }).trimEnd()
          : JSON.stringify(parsed, null, 2);
        this.syncInputsFromState();
        this.runCurrentPatch();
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
        this.patchJson = isCurrentlyYaml
          ? stringifyYaml(parsed, { indent: 2, lineWidth: 0 }).trimEnd()
          : JSON.stringify(parsed, null, 2);
        this.syncInputsFromState();
      } catch (err) {
        this.showToast(`Invalid syntax: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    });
    document.getElementById('btn-clear-patch')?.addEventListener('click', () => {
      this.patchJson = '';
      this.targetHint = '';
      this.syncInputsFromState();
      this.runCurrentPatch();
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
      const customSection = document.getElementById('custom-plugin-section');
      if (customSection) {
        customSection.classList.toggle('hidden', pid !== PLUGIN_CUSTOM_JS);
      }
      this.updateEditorLineNumbers('custom-plugin-editor', 'custom-plugin-gutter');
      this.runCurrentPatch();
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
        this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(), 250);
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
          this.highlightVisibleRows(viewerBody);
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
      this.jumpFromCodeToOpenApi(row);
    });
    uploadPluginInput?.addEventListener('change', async () => {
      const f = uploadPluginInput.files?.[0];
      if (!f) {
        return;
      }
      this.customPluginCode = await f.text();
      this.activePluginId = PLUGIN_CUSTOM_JS;
      document.getElementById('custom-plugin-section')?.classList.remove('hidden');
      this.syncInputsFromState();
      this.runCurrentPatch();
      this.showToast(`Loaded custom plugin ${f.name}`);
    });

    // Unified JSON upload (.json -- auto-detects full spec vs. service bundle / schema / path patch)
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
        this.showToast(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`, true);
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
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set('url', u);
      window.history.replaceState(null, '', nextUrl.toString());
      await this.loadFromUrl(u);
    });

    // File tree filter & Changed Only toggle
    const fileFilter = document.getElementById('file-filter-input') as HTMLInputElement | null;
    fileFilter?.addEventListener('input', () => {
      this.fileFilterQuery = fileFilter.value;
      this.renderFileTree();
    });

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
        const m = btn.dataset.mode as 'unified' | 'split' | 'after' | 'before' | 'try-ts' | undefined;
        if (m) {
          this.viewMode = m;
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
      const file = this.currentResult?.files.find((f) => f.path === this.selectedFilePath);
      if (!file) {
        return;
      }
      const text = file.status === 'deleted' ? file.getBeforeContent() : file.getContent();
      await navigator.clipboard.writeText(text);
      this.showToast(`Copied ${file.path} to clipboard`);
    });

    // Share URL & Copy GitHub Markdown buttons
    document.getElementById('btn-share-url')?.addEventListener('click', async () => {
      const url = await this.buildShareUrl();
      window.history.replaceState(null, '', url);
      await navigator.clipboard.writeText(url);
      this.showToast(`Copied compressed Share URL (${url.length.toLocaleString()} chars)`);
    });

    document.getElementById('btn-copy-markdown')?.addEventListener('click', async () => {
      if (!this.currentResult) {
        return;
      }
      const url = await this.buildShareUrl();
      window.history.replaceState(null, '', url);
      const selectedFile = this.currentResult.files.find((f) => f.path === this.selectedFilePath) ?? null;
      const md = formatGitHubMarkdown({
        shareUrl: url,
        pluginId: this.activePluginId,
        result: this.currentResult,
        selectedFile,
      });
      await navigator.clipboard.writeText(md);
      this.showToast(`Copied GitHub PR/Issue Markdown (${md.length.toLocaleString()} chars)`);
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

  private async buildShareUrl(): Promise<string> {
    const includeInlineBaseline =
      this.baselineMode === 'inline' && this.customBaselineJson.length > 0 && this.customBaselineJson.length <= 250_000;
    const hash = await encodeShareHash({
      p: this.activePluginId,
      b: this.baselineMode !== 'cloudflare' ? this.baselineMode : undefined,
      bj: includeInlineBaseline ? this.customBaselineJson : undefined,
      j: this.patchJson || undefined,
      h: this.targetHint || undefined,
      c: this.activePluginId === PLUGIN_CUSTOM_JS ? this.customPluginCode : undefined,
      f: this.selectedFilePath || undefined,
      v: this.viewMode === 'before' ? 'unified' : this.viewMode,
      d: this.changedFilesOnly,
    });
    const base = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    return `${base}#${hash}`;
  }

  private openNodeModal(): void {
    const modal = document.getElementById('node-modal-backdrop');
    if (!modal) {
      return;
    }
    modal.classList.remove('hidden');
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
    if (!hasCatalog || !this.catalog) {
      badge.disabled = true;
      badge.innerHTML = `<span class="dot-muted"></span> <strong>Standalone Mode</strong> (No Baseline)`;
      return;
    }
    badge.disabled = false;
    const timing = wasmMs !== undefined ? ` · ${wasmMs}ms` : '';
    badge.innerHTML = `<span class="dot-online"></span> <strong>${this.escapeHtml(this.baselineLabel)}</strong> (${this.catalog.groupsCount} groups · ${this.catalog.pathsCount.toLocaleString()} paths · ${this.catalog.schemasCount.toLocaleString()} schemas${timing}) <span class="badge-browse-cue">Browse</span>`;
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
    if (!isPatched || !this.wasm || !rawTrimmed) {
      this.renderPatchEditorGutterAndBackdrop();
      return;
    }
    const isYaml = !rawTrimmed.startsWith('{');
    let effectiveJson = this.patchJson;
    let parsedPatchObj: unknown = null;
    try {
      parsedPatchObj = this.parseJsonOrYamlObject(rawTrimmed);
      if (isYaml) {
        effectiveJson = JSON.stringify(parsedPatchObj);
      }
    } catch {
      // Keep raw while user is mid-keystroke
    }

    const patchSlice = this.writeUtf8ToWasm(effectiveJson);
    let hintSlice = { ptr: 0, len: 0 };
    let ok = 0;
    try {
      hintSlice = this.writeUtf8ToWasm(this.targetHint);
      ok = this.wasm.forge_extract_baseline_for_patch(patchSlice.ptr, patchSlice.len, hintSlice.ptr, hintSlice.len);
    } finally {
      if (patchSlice.len > 0) {
        this.wasm.forge_dealloc(patchSlice.ptr, patchSlice.len);
      }
      if (hintSlice.len > 0) {
        this.wasm.forge_dealloc(hintSlice.ptr, hintSlice.len);
      }
    }

    if (ok === 1) {
      const tPtr = this.wasm.forge_text_ptr();
      const tLen = this.wasm.forge_text_len();
      let baseText = utf8Decoder.decode(new Uint8Array(this.wasm.memory.buffer, tPtr, tLen));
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
      if (d.severity === 'error' && d.jsonPointer) {
        const errLine = this.resolvePointerToEditorLine(d.jsonPointer);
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
    if (!this.currentResult) {
      return;
    }
    const lines = this.patchJson.split('\n');
    const clickedLine = lines[line1Based - 1] ?? '';
    const candidateKeys: string[] = [];
    const keyMatch = /"([^"]+)"\s*:/.exec(clickedLine);
    const valMatch = /:\s*"([^"]+)"/.exec(clickedLine);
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
    if (keyMatch && !structuralKeys.has(keyMatch[1]!)) {
      candidateKeys.push(keyMatch[1]!);
    }
    if (valMatch && valMatch[1]!.length >= 3) {
      const v = valMatch[1]!.replace(/^#\/components\/schemas\//, '');
      candidateKeys.push(v);
    }
    for (let i = line1Based - 2; i >= Math.max(0, line1Based - 60); i--) {
      const m = /^\s*"([^"]+)"\s*:\s*\{/.exec(lines[i] ?? '');
      if (m && !structuralKeys.has(m[1]!)) {
        candidateKeys.push(m[1]!);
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
      const rows = Array.from(viewerBody.querySelectorAll<HTMLTableRowElement>('tr.diff-row:not(.hunk)'));
      for (const needle of needles) {
        const matchedRow =
          rows.find(
            (r) => (r.classList.contains('add') || r.classList.contains('del')) && r.textContent?.includes(needle),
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

  private jumpFromCodeToOpenApi(row: HTMLTableRowElement): void {
    if (!this.patchJson.trim()) {
      return;
    }
    const codeText = Array.from(row.querySelectorAll('td.code'))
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
      const quoted = `"${tok}"`;
      const changedIdx = lines.findIndex((ln, idx) => this.openApiChangedLines.has(idx + 1) && ln.includes(quoted));
      if (changedIdx >= 0) {
        matchedLine = changedIdx + 1;
        break;
      }
      const anyIdx = lines.findIndex((ln) => ln.includes(quoted));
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
          const km = /"([^"]+)"\s*:/.exec(ln);
          return km ? norm(km[1]!).endsWith(nt) || nt.endsWith(norm(km[1]!)) : false;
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
        const inspectTarget =
          d.code === 'MODEL_SCOPE_SHIFT'
            ? patchNodeKey
            : d.code === 'SCHEMA_NAME_CONFLICT' || d.code === 'SDK_METHOD_CONFLICT'
              ? existingNodeKey
              : null;
        const canReplaceExisting =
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
        return `<div class="diag-item sev-${d.severity} ${d.jsonPointer ? 'clickable-diag' : ''}" data-diag-ptr="${this.escapeHtml(d.jsonPointer)}" title="${d.jsonPointer ? 'Click to jump to this location in the OpenAPI editor' : ''}">
          <div class="diag-header">
            <span class="sev-pill sev-${d.severity}">${d.severity.toUpperCase()}</span>
            <code class="diag-code">${this.escapeHtml(d.code)}</code>
            ${d.jsonPointer ? `<code class="diag-ptr">${this.escapeHtml(this.formatPointerForDisplay(d.jsonPointer))}</code>` : ''}
            <span class="diag-actions">${replaceBtn}${inspectBtn}</span>
          </div>
          <div class="diag-msg">${this.escapeHtml(d.message)}</div>
          ${
            d.relatedPointer
              ? `<div class="diag-related">Conflicting baseline location: <code>${this.escapeHtml(this.formatPointerForDisplay(d.relatedPointer))}</code></div>`
              : ''
          }
        </div>`;
      })
      .join('');

    // Click on a diagnostic item -> jump to the offending line in `#patch-editor`
    listEl.querySelectorAll<HTMLElement>('.diag-item[data-diag-ptr]').forEach((itemEl) => {
      itemEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement | null)?.closest('button')) {
          return;
        }
        const ptr = itemEl.dataset.diagPtr ?? '';
        const line = this.resolvePointerToEditorLine(ptr);
        if (line > 0) {
          if (this.fullWidthDiff) {
            this.setFullWidthDiff(false);
          }
          this.scrollPatchEditorToLine(line, true);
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

  private resolvePointerToEditorLine(ptr: string): number {
    if (!ptr || !this.patchJson.trim()) {
      return 0;
    }
    const segments = ptr
      .split('/')
      .filter(Boolean)
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const lines = this.patchJson.split('\n');
    // Walk from the most specific segment backward to find the deepest matching line in `#patch-editor`
    let minLineIdx = 0;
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
          ln.includes(`"${seg}"`) ||
          ln.includes(`${seg}:`) ||
          (cleanSeg !== seg && (ln.includes(`"${cleanSeg}"`) || ln.includes(`${cleanSeg}:`)))
        );
      });
      if (foundIdx >= 0) {
        minLineIdx = foundIdx;
      }
    }
    return minLineIdx > 0 ? minLineIdx + 1 : 1;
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
    const before = editor.value.slice(0, pos);
    const linesBefore = before.split('\n');
    const curLine = linesBefore[linesBefore.length - 1] ?? '';

    const items: Array<{ insert: string; label: string; kind: string; detail: string; isRef: boolean }> = [];

    // Case 1: Typing a `$ref` schema target (`"$ref": "#/components/schemas/...` or `$ref: '#/components/schemas/...`)
    const refMatch = /(?:"\$ref"|'\$ref'|\$ref)\s*:\s*["']?(?:#\/components\/schemas\/)?([A-Za-z0-9_.-]*)$/.exec(
      curLine,
    );
    if (refMatch && this.catalog) {
      const query = refMatch[1] ?? '';
      const hasPrefixAlready = curLine.includes('#/components/schemas/');
      const matches = this.catalog.search(query, 'schema', 20);
      for (const m of matches) {
        const insert = hasPrefixAlready ? m.key : `#/components/schemas/${m.key}`;
        items.push({
          insert,
          label: m.key,
          kind: 'schema $ref',
          detail: `${m.subCount} prop(s) · ${m.group || 'shared'}`,
          isRef: true,
        });
      }
    } else {
      // Case 2: Typing an OpenAPI / `x-forge-*` property key
      const keyMatch = /^\s*["']?([A-Za-z0-9_$-]*)$/.exec(curLine);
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

    const curLineIdx = linesBefore.length - 1;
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
    const tokenMatch = chosen.isRef ? /[A-Za-z0-9_./#-]*$/.exec(before) : /[A-Za-z0-9_$-]*$/.exec(before);
    const replaceStart = pos - (tokenMatch ? tokenMatch[0].length : 0);
    const finalInsert =
      chosen.isRef && before.slice(0, replaceStart).endsWith('#/components/schemas/')
        ? chosen.insert.replace(/^#\/components\/schemas\//, '')
        : chosen.insert;
    editor.value = editor.value.slice(0, replaceStart) + finalInsert + after;
    const nextCursor = replaceStart + finalInsert.length;
    editor.setSelectionRange(nextCursor, nextCursor);
    this.patchJson = editor.value;
    popup.classList.add('hidden');
    this.patchAcItems = [];
    this.updateEditorLineNumbers('patch-editor', 'patch-gutter');
    clearTimeout(this.patchDebounceTimer);
    this.patchDebounceTimer = window.setTimeout(() => this.runCurrentPatch(), 180);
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

  private renderFileTree(): void {
    const treeEl = document.getElementById('file-tree-list');
    if (!treeEl || !this.currentResult) {
      return;
    }

    const files = this.getFilteredFiles();
    if (files.length === 0) {
      treeEl.innerHTML = `<div class="tree-empty">No matching files${this.changedFilesOnly ? ' (try turning off "Changed Files Only")' : ''}.</div>`;
      return;
    }

    // Render up to 600 items directly for snappy DOM updates
    const displayFiles = files.slice(0, 600);
    treeEl.innerHTML = displayFiles
      .map((f) => {
        const isSelected = f.path === this.selectedFilePath;
        const badge =
          f.status === 'modified'
            ? `<span class="file-status-badge mod" title="Modified">+${f.addedLines} -${f.removedLines}</span>`
            : f.status === 'added'
              ? `<span class="file-status-badge add" title="Added">+${f.addedLines}</span>`
              : f.status === 'deleted'
                ? `<span class="file-status-badge del" title="Deleted">-${f.removedLines}</span>`
                : '';
        return `<button class="file-tree-row ${isSelected ? 'selected' : ''} status-${f.status}" data-file-path="${this.escapeHtml(f.path)}">
          <span class="file-row-path" title="${this.escapeHtml(f.path)}">${this.escapeHtml(f.path)}</span>
          ${badge}
        </button>`;
      })
      .join('');

    if (files.length > displayFiles.length) {
      treeEl.insertAdjacentHTML(
        'beforeend',
        `<div class="tree-more">+ ${(files.length - displayFiles.length).toLocaleString()} more files (use filter above to narrow)</div>`,
      );
    }

    treeEl.querySelectorAll<HTMLButtonElement>('button[data-file-path]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedFilePath = btn.dataset.filePath ?? null;
        this.expandedDiffRanges = [];
        this.renderFileTree();
        this.renderViewer();
      });
    });
  }

  private renderViewer(): void {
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
    if (!file) {
      pathEl.textContent = 'No file selected';
      metaEl.textContent = '';
      bodyEl.innerHTML = `<div class="viewer-empty">Select a generated SDK file from the tree on the left.</div>`;
      return;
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
    const renderHunkActions = (hiddenCount?: number, gapStart?: number, gapEnd?: number): string => {
      if (!hiddenCount || hiddenCount <= 0 || gapStart === undefined || gapEnd === undefined) {
        return '';
      }
      const stepBtn =
        hiddenCount > 20
          ? `<button class="hunk-expand-btn" type="button" data-gap-start="${gapStart}" data-gap-end="${gapEnd}" data-step="20" title="Expand 20 hidden lines">↕ +20 lines</button>`
          : '';
      const allBtn = `<button class="hunk-expand-btn" type="button" data-gap-start="${gapStart}" data-gap-end="${gapEnd}" data-step="0" title="Expand all ${hiddenCount} hidden lines in this section">↕ Expand all (${hiddenCount} lines)</button>`;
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
      bodyEl.innerHTML = `<table class="diff-table unified-diff"><tbody>${diffLines
        .map((d) => {
          if (d.type === 'hunk') {
            const btns = renderHunkActions(d.hiddenCount, d.gapStart, d.gapEnd);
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
      const splitRows = toSplitDiffRows(unified);
      bodyEl.innerHTML = `<table class="diff-table split-diff"><tbody>${splitRows
        .map((r) => {
          if (r.isHunk) {
            const btns = renderHunkActions(r.hiddenCount, r.gapStart, r.gapEnd);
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
      const text = file.getBeforeContent() || file.getContent();
      this.renderCodeLines(bodyEl, text);
    } else {
      const text = file.status === 'deleted' ? file.getBeforeContent() : file.getContent();
      this.renderCodeLines(bodyEl, text);
    }
  }

  private bindHunkExpandButtons(container: HTMLElement): void {
    container.querySelectorAll<HTMLButtonElement>('button.hunk-expand-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gapStart = Number(btn.dataset.gapStart ?? '0');
        const gapEnd = Number(btn.dataset.gapEnd ?? '0');
        const step = Number(btn.dataset.step ?? '0');
        if (step <= 0 || gapEnd - gapStart + 1 <= step) {
          this.expandedDiffRanges.push([gapStart, gapEnd]);
        } else {
          // Expand `step` lines adjacent to the hunk (or from the top of a trailing hunk)
          this.expandedDiffRanges.push([Math.max(gapStart, gapEnd - step + 1), gapEnd]);
        }
        this.renderViewer();
      });
    });
  }

  private renderCodeLines(container: HTMLElement, text: string): void {
    const lines = text.split('\n');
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

  private collectTsSdkFilesForScratchpad(): {
    files: Map<string, string>;
    beforeFiles: Map<string, string>;
    changedPaths: Set<string>;
  } {
    const files = new Map<string, string>();
    const beforeFiles = new Map<string, string>();
    const changedPaths = new Set<string>();
    if (!this.wasm || !this.currentResult) {
      return { files, beforeFiles, changedPaths };
    }
    const populateFromEntries = (entries: PlaygroundFileEntry[]) => {
      for (const f of entries) {
        if (f.status !== 'deleted') {
          files.set(f.path, f.getContent());
        }
        if (f.status === 'modified' || f.status === 'added') {
          changedPaths.add(f.path);
          if (f.status === 'modified') {
            beforeFiles.set(f.path, f.getBeforeContent());
          }
        }
      }
    };
    if (this.activePluginId === 0) {
      populateFromEntries(this.currentResult.files);
      return { files, beforeFiles, changedPaths };
    }
    // Run `PLUGIN_TS = 0` in WASM (hits `patched_arena_cache` in ~1ms if already generated)
    let effectivePatchJson = this.patchJson;
    const trimmedPatch = effectivePatchJson.trim();
    if (trimmedPatch.length > 0 && !trimmedPatch.startsWith('{')) {
      try {
        effectivePatchJson = JSON.stringify(this.parseJsonOrYamlObject(trimmedPatch));
      } catch {
        // Keep raw
      }
    }
    const patchSlice = this.writeUtf8ToWasm(effectivePatchJson);
    let hintSlice = { ptr: 0, len: 0 };
    try {
      hintSlice = this.writeUtf8ToWasm(this.targetHint);
      this.wasm.forge_run_with_patch(patchSlice.ptr, patchSlice.len, hintSlice.ptr, hintSlice.len, 0, 0);
    } finally {
      if (patchSlice.len > 0) {
        this.wasm.forge_dealloc(patchSlice.ptr, patchSlice.len);
      }
      if (hintSlice.len > 0) {
        this.wasm.forge_dealloc(hintSlice.ptr, hintSlice.len);
      }
    }
    const tsRes = readResultArena(this.wasm.memory.buffer, this.wasm.forge_result_ptr(), this.wasm.forge_result_len());
    populateFromEntries(tsRes.files);
    return { files, beforeFiles, changedPaths };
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
      if (this.viewMode !== 'try-ts') {
        return;
      }
    }
    const tsCtx = this.collectTsSdkFilesForScratchpad();
    this.tsScratchpad.updateSdkFiles(tsCtx.files);

    const groupKey = `${(this.selectedFilePath ?? 'abuse_reports').replace(/\/[^/]+$/, '')}:${this.patchJson.length}`;
    if (!this.tsScratchpad.getCode() || this.tsScratchpadGroupKey !== groupKey) {
      this.tsScratchpadGroupKey = groupKey;
      this.tsScratchpad.setPlaygroundCode(buildDefaultScratchpadCode(this.selectedFilePath, tsCtx));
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
      editor.value = editor.value.slice(0, replaceStart) + insertText + after;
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

    const showCompletions = () => {
      if (!acPopup) {
        return;
      }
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
      // Update syntax highlight immediately on every keystroke
      renderHighlightLayer(new Set());
      clearTimeout(this.tsScratchpadDebounce);
      this.tsScratchpadDebounce = window.setTimeout(() => {
        refreshDiagnostics();
        updateQuickInfo();
        if (/^[A-Za-z0-9_.$'"]$/.test(ch) || (isDelete && isPopupOpen)) {
          showCompletions();
        } else {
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
      svc.setPlaygroundCode('');
      void this.renderTsScratchpadView(container);
    });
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

window.addEventListener('DOMContentLoaded', () => {
  const app = new PlaygroundApp();
  void app.init();
});
