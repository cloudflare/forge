// In-browser TypeScript LanguageService sandbox ("Try in TS") for playing with
// the generated SDK interfaces, models, and client methods with live typechecking,
// hover quick-info, and autocomplete.

export interface TsDiagnosticItem {
  readonly line: number;
  readonly col: number;
  readonly code: number;
  readonly message: string;
  readonly isError: boolean;
}

export interface TsCompletionItem {
  readonly name: string;
  readonly kind: string;
  readonly sortText: string;
  readonly detail?: string;
}

export interface LazySdkFileEntry {
  readonly path: string;
  readonly status: 'unchanged' | 'modified' | 'added' | 'deleted';
  readonly getContent: () => string;
  readonly getBeforeContent: () => string;
}

// Minimal TypeScript compiler API surface we use from `/ts-compiler.js`.
interface TsApi {
  ScriptTarget: { ES2022: number; Latest: number };
  ModuleKind: { ESNext: number };
  ModuleResolutionKind: { Bundler: number; NodeJs: number };
  ScriptSnapshot: { fromString(text: string): unknown };
  createLanguageService(host: unknown, documentRegistry?: unknown): TsLanguageService;
  createDocumentRegistry(): unknown;
  flattenDiagnosticMessageText(diag: unknown, newLine: string): string;
  displayPartsToString(parts: unknown[] | undefined): string;
}

interface TsLanguageService {
  getSyntacticDiagnostics(fileName: string): Array<{
    start?: number;
    length?: number;
    code: number;
    category: number;
    messageText: unknown;
  }>;
  getSemanticDiagnostics(fileName: string): Array<{
    start?: number;
    length?: number;
    code: number;
    category: number;
    messageText: unknown;
  }>;
  getCompletionsAtPosition(
    fileName: string,
    position: number,
    options: Record<string, unknown>,
  ): { entries: Array<{ name: string; kind: string; sortText: string }> } | undefined;
  getCompletionEntryDetails(
    fileName: string,
    position: number,
    entryName: string,
    formatOptions: undefined,
    source: undefined,
    preferences: undefined,
    data: undefined,
  ): { displayParts?: unknown[]; documentation?: unknown[] } | undefined;
  getQuickInfoAtPosition(
    fileName: string,
    position: number,
  ): { displayParts?: unknown[]; documentation?: unknown[] } | undefined;
}

const MINIMAL_LIB_DTS = `
interface Boolean {}
interface Function {}
interface CallableFunction extends Function {}
interface NewableFunction extends Function {}
interface IArguments {}
interface Number { toFixed(fractionDigits?: number): string; toString(radix?: number): string; }
interface Object {}
interface RegExp {}
interface String {
  readonly length: number;
  slice(start?: number, end?: number): string;
  split(separator: string | RegExp, limit?: number): string[];
  toLowerCase(): string;
  toUpperCase(): string;
  trim(): string;
  includes(searchString: string, position?: number): boolean;
  startsWith(searchString: string, position?: number): boolean;
  endsWith(searchString: string, endPosition?: number): boolean;
  replace(searchValue: string | RegExp, replaceValue: string): string;
}
interface Array<T> {
  readonly length: number;
  [n: number]: T;
  push(...items: T[]): number;
  map<U>(callbackfn: (value: T, index: number, array: T[]) => U): U[];
  filter(predicate: (value: T, index: number, array: T[]) => unknown): T[];
  find(predicate: (value: T, index: number, obj: T[]) => unknown): T | undefined;
  some(predicate: (value: T, index: number, array: T[]) => unknown): boolean;
  every(predicate: (value: T, index: number, array: T[]) => unknown): boolean;
  join(separator?: string): string;
  slice(start?: number, end?: number): T[];
  forEach(callbackfn: (value: T, index: number, array: T[]) => void): void;
   *[Symbol.iterator](): IterableIterator<T>;
}
interface ReadonlyArray<T> {
  readonly length: number;
  readonly [n: number]: T;
  map<U>(callbackfn: (value: T, index: number, array: readonly T[]) => U): U[];
  filter(predicate: (value: T, index: number, array: readonly T[]) => unknown): T[];
  find(predicate: (value: T, index: number, obj: readonly T[]) => unknown): T | undefined;
  some(predicate: (value: T, index: number, array: readonly T[]) => unknown): boolean;
  every(predicate: (value: T, index: number, array: readonly T[]) => unknown): boolean;
  join(separator?: string): string;
  slice(start?: number, end?: number): T[];
   *[Symbol.iterator](): IterableIterator<T>;
}
interface Symbol { readonly description?: string; }
interface SymbolConstructor {
  readonly iterator: unique symbol;
  readonly asyncIterator: unique symbol;
}
declare var Symbol: SymbolConstructor;
interface IteratorYieldResult<TYield> { done?: false; value: TYield; }
interface IteratorReturnResult<TReturn> { done: true; value: TReturn; }
type IteratorResult<T, TReturn = unknown> = IteratorYieldResult<T> | IteratorReturnResult<TReturn>;
interface Iterator<T, TReturn = unknown, TNext = undefined> {
  next(...args: [] | [TNext]): IteratorResult<T, TReturn>;
}
interface Iterable<T> { [Symbol.iterator](): Iterator<T>; }
interface IterableIterator<T> extends Iterator<T> { [Symbol.iterator](): IterableIterator<T>; }
interface AsyncIterator<T, TReturn = unknown, TNext = undefined> {
  next(...args: [] | [TNext]): Promise<IteratorResult<T, TReturn>>;
}
interface AsyncIterable<T> { [Symbol.asyncIterator](): AsyncIterator<T>; }
interface AsyncIterableIterator<T> extends AsyncIterator<T> { [Symbol.asyncIterator](): AsyncIterableIterator<T>; }
interface PromiseLike<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined | null,
  ): PromiseLike<TResult1 | TResult2>;
}
interface Promise<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | undefined | null,
  ): Promise<T | TResult>;
  finally(onfinally?: (() => void) | undefined | null): Promise<T>;
}
interface PromiseConstructor {
  new <T>(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void): Promise<T>;
  resolve(): Promise<void>;
  resolve<T>(value: T | PromiseLike<T>): Promise<Awaited<T>>;
  reject<T = never>(reason?: unknown): Promise<T>;
  all<T extends readonly unknown[] | []>(values: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>;
}
declare var Promise: PromiseConstructor;
type Awaited<T> = T extends null | undefined ? T : T extends object & { then(onfulfilled: infer F, ...args: infer _): unknown } ? F extends ((value: infer V, ...args: infer _) => unknown) ? Awaited<V> : never : T;
type Partial<T> = { [P in keyof T]?: T[P] };
type Required<T> = { [P in keyof T]-?: T[P] };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
type Pick<T, K extends keyof T> = { [P in K]: T[P] };
type Record<K extends keyof any, T> = { [P in K]: T };
type Exclude<T, U> = T extends U ? never : T;
type Extract<T, U> = T extends U ? T : never;
type Omit<T, K extends keyof any> = Pick<T, Exclude<keyof T, K>>;
type NonNullable<T> = T & {};
type ReturnType<T extends (...args: any) => any> = T extends (...args: any) => infer R ? R : any;
type Parameters<T extends (...args: any) => any> = T extends (...args: infer P) => any ? P : never;
interface Error { name: string; message: string; stack?: string; cause?: unknown; }
interface ErrorConstructor { new (message?: string, options?: { cause?: unknown }): Error; (message?: string): Error; }
declare var Error: ErrorConstructor;
interface Date { toISOString(): string; getTime(): number; }
interface DateConstructor { new (value?: number | string | Date): Date; now(): number; }
declare var Date: DateConstructor;
interface Map<K, V> { get(key: K): V | undefined; set(key: K, value: V): this; has(key: K): boolean; delete(key: K): boolean; readonly size: number; }
interface MapConstructor { new <K, V>(entries?: readonly (readonly [K, V])[] | null): Map<K, V>; }
declare var Map: MapConstructor;
interface Set<T> { add(value: T): this; has(value: T): boolean; delete(value: T): boolean; readonly size: number; }
interface SetConstructor { new <T>(values?: readonly T[] | null): Set<T>; }
declare var Set: SetConstructor;
interface Uint8Array { readonly byteLength: number; readonly length: number; [index: number]: number; }
interface Uint8ArrayConstructor { new (length: number | ArrayBufferLike): Uint8Array; }
declare var Uint8Array: Uint8ArrayConstructor;
interface ArrayBufferLike { readonly byteLength: number; }
interface ArrayBuffer extends ArrayBufferLike {}
interface ReadableStream<R = any> {}
interface Blob { readonly size: number; readonly type: string; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; }
interface Headers { get(name: string): string | null; set(name: string, value: string): void; has(name: string): boolean; }
interface HeadersConstructor { new (init?: Record<string, string> | Headers | [string, string][]): Headers; }
declare var Headers: HeadersConstructor;
type HeadersInit = Headers | Record<string, string> | [string, string][];
type BodyInit = Blob | Uint8Array | ArrayBuffer | ReadableStream | string;
interface AbortSignal { readonly aborted: boolean; }
interface RequestInit { method?: string; headers?: HeadersInit; body?: BodyInit | null; signal?: AbortSignal | null; }
interface Request { readonly url: string; readonly method: string; readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null; json(): Promise<unknown>; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; }
interface Response { readonly ok: boolean; readonly status: number; readonly statusText: string; readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null; json(): Promise<unknown>; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; blob(): Promise<Blob>; }
declare function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
interface URL { href: string; pathname: string; search: string; searchParams: URLSearchParams; toString(): string; }
interface URLConstructor { new (url: string | URL, base?: string | URL): URL; }
declare var URL: URLConstructor;
interface URLSearchParams { get(name: string): string | null; set(name: string, value: string): void; append(name: string, value: string): void; toString(): string; }
interface URLSearchParamsConstructor { new (init?: string | Record<string, string> | [string, string][]): URLSearchParams; }
declare var URLSearchParams: URLSearchParamsConstructor;
interface SymbolConstructor { readonly dispose: unique symbol; readonly asyncDispose: unique symbol; }
declare var Symbol: SymbolConstructor;
interface JSON { parse(text: string): any; stringify(value: any, replacer?: any, space?: string | number): string; }
declare var JSON: JSON;
interface Console { log(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void; }
declare var console: Console;
`;

export function resolvePlaygroundAssetUrl(asset: string): string {
  const host =
    typeof document !== 'undefined' ? document.querySelector<HTMLElement>('[data-playground-asset-base]') : null;
  const base = host?.dataset.playgroundAssetBase?.trim() ?? '';
  if (!base) {
    return asset;
  }
  return `${base.endsWith('/') ? base : `${base}/`}${asset.replace(/^\/+/, '')}`;
}

let tsApiPromise: Promise<TsApi> | null = null;

export function loadTypeScriptCompiler(): Promise<TsApi> {
  if (tsApiPromise) {
    return tsApiPromise;
  }
  tsApiPromise = new Promise<TsApi>((resolve, reject) => {
    const existing = (globalThis as Record<string, unknown>).__forgeTs as TsApi | undefined;
    if (existing) {
      resolve(existing);
      return;
    }
    const script = document.createElement('script');
    script.src = resolvePlaygroundAssetUrl('ts-compiler.js');
    script.async = true;
    script.addEventListener('load', () => {
      const loaded = (globalThis as Record<string, unknown>).__forgeTs as TsApi | undefined;
      if (loaded) {
        resolve(loaded);
      } else {
        reject(new Error('ts-compiler.js loaded but window.__forgeTs was not initialized'));
      }
    });
    script.addEventListener('error', () => {
      tsApiPromise = null;
      reject(new Error('Failed to load ts-compiler.js'));
    });
    document.head.appendChild(script);
  });
  return tsApiPromise;
}

function normalizeVirtualPath(p: string): string {
  let clean = p.trim().replace(/\\/g, '/');
  if (!clean.startsWith('/')) {
    clean = `/${clean}`;
  }
  const parts: string[] = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return `/${parts.join('/')}`;
}

export interface TsScratchpadRuntimeOptions {
  readonly ambientDts?: string;
  readonly moduleAliases?: Readonly<Record<string, string>>;
}

export interface TsScratchpadStarterOptions {
  readonly starterCode?: string;
  readonly label?: string;
}

export class TsScratchpadService {
  private ts: TsApi;
  private ls: TsLanguageService;
  private sdkEntries = new Map<string, () => string>();
  private sdkEpoch = 1;
  private fileVersions = new Map<string, number>();
  private prevNonUnchanged = new Set<string>();
  private lastBaselineIdentity: unknown = undefined;
  private ambientDts = '';
  private moduleAliases: Readonly<Record<string, string>> = {};
  private moduleAliasesKey = '';
  private playgroundCode = '';
  private playgroundVersion = 1;
  private snapshotCache = new Map<string, { version: string; text: string; snapshot: unknown }>();

  constructor(ts: TsApi) {
    this.ts = ts;
    const host = {
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        noLib: true,
        skipLibCheck: true,
      }),
      getScriptFileNames: () =>
        this.ambientDts ? ['/playground.ts', '/lib.d.ts', '/ambient.d.ts'] : ['/playground.ts', '/lib.d.ts'],
      getScriptVersion: (fileName: string) => {
        const norm = this.resolveVfsKey(fileName);
        if (norm === '/playground.ts') {
          return String(this.playgroundVersion);
        }
        if (norm === '/lib.d.ts') {
          return '1';
        }
        if (norm === '/ambient.d.ts') {
          return `${this.sdkEpoch}-ambient`;
        }
        return `${this.sdkEpoch}-${this.fileVersions.get(norm) ?? 1}`;
      },
      getScriptSnapshot: (fileName: string) => {
        const norm = this.resolveVfsKey(fileName);
        const ver = host.getScriptVersion(norm);
        const cached = this.snapshotCache.get(norm);
        if (cached && cached.version === ver) {
          return cached.snapshot;
        }
        const text = this.readVfsFile(norm);
        if (text === undefined) {
          return undefined;
        }
        const snap = ts.ScriptSnapshot.fromString(text);
        this.snapshotCache.set(norm, { version: ver, text, snapshot: snap });
        return snap;
      },
      getCurrentDirectory: () => '/',
      getDefaultLibFileName: () => '/lib.d.ts',
      fileExists: (fileName: string) => {
        const norm = this.resolveVfsKey(fileName);
        return this.hasVfsFile(norm);
      },
      readFile: (fileName: string) => {
        const norm = this.resolveVfsKey(fileName);
        return this.readVfsFile(norm);
      },
      resolveModuleNames: (moduleNames: string[], containingFile: string) => {
        const normContaining = this.resolveVfsKey(containingFile);
        const slashIdx = normContaining.lastIndexOf('/');
        const containingDir = slashIdx > 0 ? normContaining.slice(0, slashIdx) : '';
        return moduleNames.map((modName) => {
          const aliased = this.applyModuleAlias(modName);
          const joined = aliased ?? (modName.startsWith('.') ? `${containingDir}/${modName}` : `/${modName}`);
          const resolved = this.resolveVfsKey(joined);
          if (this.hasVfsFile(resolved)) {
            const ext = resolved.endsWith('.d.ts') ? '.d.ts' : resolved.endsWith('.tsx') ? '.tsx' : '.ts';
            return {
              resolvedFileName: resolved,
              isExternalLibraryImport: false,
              extension: ext,
            };
          }
          return undefined;
        });
      },
    };
    this.ls = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  private applyModuleAlias(modName: string): string | null {
    const entries = Object.entries(this.moduleAliases);
    if (entries.length === 0) {
      return null;
    }
    let bestPrefix = '';
    let bestTarget = '';
    for (const [rawPrefix, rawTarget] of entries) {
      const prefix = rawPrefix.replace(/\/+$/, '');
      if (!prefix) {
        continue;
      }
      if (modName === prefix || modName.startsWith(`${prefix}/`)) {
        if (prefix.length > bestPrefix.length) {
          bestPrefix = prefix;
          bestTarget = rawTarget.replace(/\/+$/, '');
        }
      }
    }
    if (!bestPrefix) {
      return null;
    }
    const rest = modName.slice(bestPrefix.length);
    return `${bestTarget || ''}${rest || ''}` || '/';
  }

  private resolveVfsKey(fileName: string): string {
    const norm = normalizeVirtualPath(fileName);
    if (norm === '/playground.ts' || norm === '/lib.d.ts' || norm === '/ambient.d.ts') {
      return norm;
    }
    const candidates = [norm, `/src${norm}`];
    for (const base of candidates) {
      if (this.sdkEntries.has(base)) {
        return base;
      }
      if (base.endsWith('.js')) {
        const stem = base.slice(0, -3);
        for (const ext of ['.ts', '.d.ts', '.tsx']) {
          const candidate = `${stem}${ext}`;
          if (this.sdkEntries.has(candidate)) {
            return candidate;
          }
        }
      } else if (!base.endsWith('.ts') && !base.endsWith('.tsx')) {
        for (const candidate of [
          `${base}.ts`,
          `${base}.d.ts`,
          `${base}.tsx`,
          `${base}/index.ts`,
          `${base}/index.d.ts`,
        ]) {
          if (this.sdkEntries.has(candidate)) {
            return candidate;
          }
        }
      }
    }
    return norm;
  }

  private hasVfsFile(norm: string): boolean {
    if (norm === '/playground.ts' || norm === '/lib.d.ts') {
      return true;
    }
    if (norm === '/ambient.d.ts') {
      return this.ambientDts.length > 0;
    }
    return this.sdkEntries.has(norm);
  }

  private readVfsFile(norm: string): string | undefined {
    if (norm === '/playground.ts') {
      return this.playgroundCode;
    }
    if (norm === '/lib.d.ts') {
      return MINIMAL_LIB_DTS;
    }
    if (norm === '/ambient.d.ts') {
      return this.ambientDts.length > 0 ? this.ambientDts : undefined;
    }
    return this.sdkEntries.get(norm)?.();
  }

  updateSdkEntries(
    entries: readonly LazySdkFileEntry[],
    baselineIdentity?: unknown,
    options?: TsScratchpadRuntimeOptions,
  ): void {
    const nextAmbientDts = options?.ambientDts ?? '';
    const nextModuleAliases = options?.moduleAliases ?? {};
    const nextAliasesKey = JSON.stringify(Object.entries(nextModuleAliases).sort(([a], [b]) => a.localeCompare(b)));
    const optionsChanged = nextAmbientDts !== this.ambientDts || nextAliasesKey !== this.moduleAliasesKey;
    this.ambientDts = nextAmbientDts;
    this.moduleAliases = nextModuleAliases;
    this.moduleAliasesKey = nextAliasesKey;
    if (optionsChanged) {
      this.snapshotCache.delete('/ambient.d.ts');
    }
    const nextEntries = new Map<string, () => string>();
    const currNonUnchanged = new Set<string>();
    for (const entry of entries) {
      if (entry.status === 'deleted') {
        continue;
      }
      const norm = normalizeVirtualPath(entry.path);
      const getter = () => entry.getContent();
      nextEntries.set(norm, getter);
      const alias = norm.startsWith('/src/') ? norm.slice(4) : null;
      if (alias) {
        nextEntries.set(alias, getter);
      }
      if (entry.status !== 'unchanged') {
        currNonUnchanged.add(norm);
        if (alias) {
          currNonUnchanged.add(alias);
        }
      }
    }

    if (optionsChanged || baselineIdentity === undefined || baselineIdentity !== this.lastBaselineIdentity) {
      this.sdkEpoch++;
      this.fileVersions.clear();
      for (const key of this.snapshotCache.keys()) {
        if (key !== '/playground.ts' && key !== '/lib.d.ts') {
          this.snapshotCache.delete(key);
        }
      }
      this.playgroundVersion++;
    } else {
      const candidates = new Set<string>([...this.prevNonUnchanged, ...currNonUnchanged]);
      let anyChanged = false;
      for (const key of candidates) {
        const nextGetter = nextEntries.get(key);
        const cached = this.snapshotCache.get(key);
        if (!nextGetter) {
          this.snapshotCache.delete(key);
          this.fileVersions.delete(key);
          anyChanged = true;
        } else if (cached) {
          if (nextGetter() !== cached.text) {
            this.snapshotCache.delete(key);
            this.fileVersions.set(key, (this.fileVersions.get(key) ?? 1) + 1);
            anyChanged = true;
          }
        } else {
          this.fileVersions.set(key, (this.fileVersions.get(key) ?? 1) + 1);
          anyChanged = true;
        }
      }
      for (const key of this.snapshotCache.keys()) {
        if (key !== '/playground.ts' && key !== '/lib.d.ts' && !nextEntries.has(key)) {
          this.snapshotCache.delete(key);
        }
      }
      for (const key of this.fileVersions.keys()) {
        if (key !== '/playground.ts' && key !== '/lib.d.ts' && !nextEntries.has(key)) {
          this.fileVersions.delete(key);
        }
      }
      if (anyChanged) {
        this.sdkEpoch++;
        this.playgroundVersion++;
      }
    }

    this.sdkEntries = nextEntries;
    this.prevNonUnchanged = currNonUnchanged;
    this.lastBaselineIdentity = baselineIdentity;
  }

  dispose(): void {
    this.snapshotCache.clear();
    this.fileVersions.clear();
    this.sdkEntries.clear();
    this.prevNonUnchanged.clear();
    this.lastBaselineIdentity = undefined;
    (this.ls as unknown as { dispose?: () => void }).dispose?.();
  }

  updateSdkFiles(files: Map<string, string>): void {
    const entries: LazySdkFileEntry[] = [];
    for (const [path, content] of files.entries()) {
      entries.push({
        path,
        status: 'added',
        getContent: () => content,
        getBeforeContent: () => '',
      });
    }
    this.updateSdkEntries(entries, undefined);
  }

  setPlaygroundCode(code: string): void {
    if (code !== this.playgroundCode) {
      this.playgroundCode = code;
      this.playgroundVersion++;
    }
  }

  getCode(): string {
    return this.playgroundCode;
  }

  check(): { diagnostics: TsDiagnosticItem[]; elapsedMs: number } {
    const t0 = performance.now();
    const rawDiags = [
      ...this.ls.getSyntacticDiagnostics('/playground.ts'),
      ...this.ls.getSemanticDiagnostics('/playground.ts'),
    ];
    const lineStarts = this.computeLineStarts(this.playgroundCode);
    const diagnostics: TsDiagnosticItem[] = rawDiags.map((d) => {
      const pos = d.start ?? 0;
      const { line, col } = this.offsetToLineCol(lineStarts, pos);
      return {
        line,
        col,
        code: d.code,
        message: this.ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        isError: d.category === 1,
      };
    });
    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
    return { diagnostics, elapsedMs };
  }

  getCompletions(cursorOffset: number, prefixFilter = ''): TsCompletionItem[] {
    const info = this.ls.getCompletionsAtPosition('/playground.ts', cursorOffset, {
      includeCompletionsForModuleExports: false,
      includeCompletionsWithInsertText: true,
    });
    if (!info) {
      return [];
    }
    const lowerPrefix = prefixFilter.toLowerCase();
    const filtered = info.entries
      .filter((e) => {
        if (e.name.startsWith('__')) {
          return false;
        }
        if (!lowerPrefix) {
          return true;
        }
        return e.name.toLowerCase().includes(lowerPrefix);
      })
      .sort((a, b) => {
        if (lowerPrefix) {
          const aStarts = a.name.toLowerCase().startsWith(lowerPrefix) ? 0 : 1;
          const bStarts = b.name.toLowerCase().startsWith(lowerPrefix) ? 0 : 1;
          if (aStarts !== bStarts) {
            return aStarts - bStarts;
          }
        }
        return a.sortText.localeCompare(b.sortText) || a.name.localeCompare(b.name);
      })
      .slice(0, 25);

    return filtered.map((e, idx) => {
      let detail = '';
      if (idx < 12) {
        const d = this.ls.getCompletionEntryDetails(
          '/playground.ts',
          cursorOffset,
          e.name,
          undefined,
          undefined,
          undefined,
          undefined,
        );
        if (d?.displayParts) {
          detail = this.ts.displayPartsToString(d.displayParts).replace(/\s+/g, ' ');
        }
      }
      return {
        name: e.name,
        kind: e.kind,
        sortText: e.sortText,
        detail,
      };
    });
  }

  getQuickInfo(cursorOffset: number): string {
    const info = this.ls.getQuickInfoAtPosition('/playground.ts', cursorOffset);
    if (!info?.displayParts) {
      return '';
    }
    const sig = this.ts.displayPartsToString(info.displayParts).replace(/\s+/g, ' ').trim();
    const doc = info.documentation ? this.ts.displayPartsToString(info.documentation).trim() : '';
    return doc ? `${sig} -- ${doc}` : sig;
  }

  private computeLineStarts(text: string): number[] {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        starts.push(i + 1);
      }
    }
    return starts;
  }

  private offsetToLineCol(starts: number[], offset: number): { line: number; col: number } {
    let low = 0;
    let high = starts.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (starts[mid]! <= offset) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const lineIdx = Math.max(0, low - 1);
    return {
      line: lineIdx + 1,
      col: offset - starts[lineIdx]! + 1,
    };
  }
}

/**
 * Builds a tailored TypeScript starter snippet for the active service group
 * (`selectedFilePath`) so the user can immediately test autocomplete and typechecking
 * against the patched models and client methods.
 */
export interface TsScratchpadContext {
  entries?: readonly LazySdkFileEntry[];
  files?: Map<string, string>;
  beforeFiles?: Map<string, string>;
  changedPaths?: Set<string>;
}

interface ParsedInterfaceInfo {
  name: string;
  props: Array<{ name: string; typeText: string }>;
  isChanged: boolean;
}

export function buildDefaultScratchpadCode(
  selectedFilePath: string,
  ctxOrMap: Map<string, string> | TsScratchpadContext,
  isChanged: boolean,
  options?: TsScratchpadStarterOptions,
): string {
  if (options?.starterCode && options.starterCode.trim().length > 0) {
    return options.starterCode;
  }
  let filePaths: string[];
  let changedPaths: Set<string>;
  let findAfter: (rel: string) => string | undefined;
  let findBefore: (rel: string) => string | undefined;

  if (ctxOrMap instanceof Map) {
    filePaths = Array.from(ctxOrMap.keys());
    changedPaths = new Set();
    findAfter = (rel: string) => {
      const cleanRel = rel.replace(/^\/+/, '');
      return (
        ctxOrMap.get(cleanRel) ??
        ctxOrMap.get(`src/${cleanRel}`) ??
        ctxOrMap.get(`/${cleanRel}`) ??
        ctxOrMap.get(`/src/${cleanRel}`)
      );
    };
    findBefore = () => undefined;
  } else if (ctxOrMap.entries) {
    const byPath = new Map<string, LazySdkFileEntry>();
    filePaths = [];
    changedPaths = ctxOrMap.changedPaths ?? new Set<string>();
    const autoChanged = !ctxOrMap.changedPaths;
    for (const e of ctxOrMap.entries) {
      if (e.status !== 'deleted') {
        byPath.set(e.path, e);
        filePaths.push(e.path);
      }
      if (autoChanged && (e.status === 'modified' || e.status === 'added')) {
        changedPaths.add(e.path);
      }
    }
    const lookupEntry = (rel: string): LazySdkFileEntry | undefined => {
      const cleanRel = rel.replace(/^\/+/, '');
      return (
        byPath.get(cleanRel) ??
        byPath.get(`src/${cleanRel}`) ??
        byPath.get(`/${cleanRel}`) ??
        byPath.get(`/src/${cleanRel}`)
      );
    };
    findAfter = (rel: string) => lookupEntry(rel)?.getContent();
    findBefore = (rel: string) => {
      const e = lookupEntry(rel);
      return e && e.status === 'modified' ? e.getBeforeContent() : undefined;
    };
  } else {
    const tsFiles = ctxOrMap.files ?? new Map<string, string>();
    const beforeFiles = ctxOrMap.beforeFiles ?? new Map<string, string>();
    filePaths = Array.from(tsFiles.keys());
    changedPaths = ctxOrMap.changedPaths ?? new Set<string>();
    findAfter = (rel: string) => {
      const cleanRel = rel.replace(/^\/+/, '');
      return (
        tsFiles.get(cleanRel) ??
        tsFiles.get(`src/${cleanRel}`) ??
        tsFiles.get(`/${cleanRel}`) ??
        tsFiles.get(`/src/${cleanRel}`)
      );
    };
    findBefore = (rel: string) => {
      const cleanRel = rel.replace(/^\/+/, '');
      return (
        beforeFiles.get(cleanRel) ??
        beforeFiles.get(`src/${cleanRel}`) ??
        beforeFiles.get(`/${cleanRel}`) ??
        beforeFiles.get(`/src/${cleanRel}`)
      );
    };
  }

  // Determine group directory from `selectedFilePath` or from the first changed TS SDK file
  const isInternalDir = (dir: string): boolean =>
    dir === '_' || dir.startsWith('_/') || dir === '_sdk' || dir.startsWith('_sdk/') || dir === 'commands';
  let requestedDir = '';
  let explicitlySelectedRoot = false;
  if (selectedFilePath) {
    const clean = selectedFilePath.replace(/^\/?(?:src\/)?/, '');
    const slashIdx = clean.lastIndexOf('/');
    if (slashIdx > 0) {
      const candidate = clean.slice(0, slashIdx);
      if (!isInternalDir(candidate)) {
        requestedDir = candidate;
      }
    } else if (clean && !clean.startsWith('_')) {
      explicitlySelectedRoot = true;
      requestedDir = '';
    }
  }

  const normDirKey = (s: string): string => s.replace(/[_-]/g, '').toLowerCase();
  const targetNorm = normDirKey(requestedDir);

  const findFile = (rel: string): string | undefined => findAfter(rel);
  let groupDir = requestedDir;
  if (!(explicitlySelectedRoot && (findFile('models.ts') || findFile('client.ts')))) {
    for (const key of filePaths) {
      const cleanKey = key.replace(/^\/?(?:src\/)?/, '');
      const slash = cleanKey.lastIndexOf('/');
      if (slash > 0) {
        const dirPart = cleanKey.slice(0, slash);
        if (!isInternalDir(dirPart) && normDirKey(dirPart) === targetNorm) {
          groupDir = dirPart;
          break;
        }
      }
    }

    // If `groupDir/models.ts` has no interfaces or a child sub-group was actually modified, prefer the changed TS directory
    if (!findFile(`${groupDir}/models.ts`) || !changedPaths.has(`${groupDir}/models.ts`)) {
      for (const cp of changedPaths) {
        const cleanCp = cp.replace(/^\/?(?:src\/)?/, '');
        const slash = cleanCp.lastIndexOf('/');
        if (slash > 0) {
          const candDir = cleanCp.slice(0, slash);
          if (
            !isInternalDir(candDir) &&
            normDirKey(candDir).startsWith(targetNorm) &&
            findFile(`${candDir}/models.ts`)
          ) {
            groupDir = candDir;
            break;
          }
        }
      }
    }
  }

  // Fallback when no directory was selected: pick first real service group or root
  const initPrefix = groupDir ? `${groupDir}/` : '';
  if (!findFile(`${initPrefix}models.ts`) && !findFile(`${initPrefix}client.ts`)) {
    let foundGroup = '';
    for (const key of filePaths) {
      const cleanKey = key.replace(/^\/?(?:src\/)?/, '');
      const slash = cleanKey.lastIndexOf('/');
      if (slash > 0) {
        const candDir = cleanKey.slice(0, slash);
        if (!isInternalDir(candDir) && (findFile(`${candDir}/models.ts`) || findFile(`${candDir}/client.ts`))) {
          foundGroup = candDir;
          break;
        }
      }
    }
    groupDir = foundGroup;
  }
  const dirPrefix = groupDir ? `${groupDir}/` : '';
  const modelsSource = findFile(`${dirPrefix}models.ts`) ?? '';
  const beforeModelsSource = findBefore(`${dirPrefix}models.ts`) ?? '';
  const clientSource = findFile(`${dirPrefix}client.ts`) ?? '';
  if (!modelsSource && !clientSource) {
    const capnwebCode = buildCapnwebStarterCode(selectedFilePath, filePaths, findAfter);
    if (capnwebCode) {
      return capnwebCode;
    }
    return buildGenericTsStarterCode(selectedFilePath, filePaths, findAfter, options?.label);
  }
  const interfaces: ParsedInterfaceInfo[] = [];
  const ifaceRegex = /export\s+interface\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\n\}/g;
  let m: RegExpExecArray | null;
  while ((m = ifaceRegex.exec(modelsSource)) !== null) {
    const name = m[1]!;
    const body = m[2]!;
    const props: Array<{ name: string; typeText: string }> = [];
    const bodyLines = body.split('\n');
    let braceDepth = 0;
    for (let li = 0; li < bodyLines.length; li++) {
      const rawLine = bodyLines[li]!;
      const trimmedLine = rawLine.trim();
      if (braceDepth === 0) {
        const singleLineMatch = /^(?:readonly\s+)?([A-Za-z0-9_]+)\??:\s*([^;\n]+);/.exec(trimmedLine);
        if (singleLineMatch) {
          props.push({ name: singleLineMatch[1]!, typeText: singleLineMatch[2]!.trim() });
        } else {
          const multiStartMatch = /^(?:readonly\s+)?([A-Za-z0-9_]+)\??:\s*(.+)$/.exec(trimmedLine);
          if (multiStartMatch) {
            let combined = multiStartMatch[2]!.trim();
            let depth = 0;
            for (const ch of combined) {
              if (ch === '{') {
                depth++;
              } else if (ch === '}') {
                depth--;
              }
            }
            while (depth > 0 && li + 1 < bodyLines.length) {
              li++;
              const nextLine = bodyLines[li]!.trim();
              combined += ` ${nextLine}`;
              for (const ch of nextLine) {
                if (ch === '{') {
                  depth++;
                } else if (ch === '}') {
                  depth--;
                }
              }
            }
            props.push({ name: multiStartMatch[1]!, typeText: combined.replace(/;\s*$/, '').trim() });
            continue;
          }
        }
      }
      for (const ch of trimmedLine) {
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        }
      }
    }
    const beforeMatch = new RegExp(`export\\s+interface\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(beforeModelsSource);
    const isChanged = Boolean(beforeModelsSource && (!beforeMatch || beforeMatch[1] !== body));
    interfaces.push({ name, props, isChanged });
  }
  // Rank interfaces:
  // 1) Interfaces modified in the diff with >= 2 properties
  // 2) Domain resource interfaces with the most properties (deprioritizing generic ResultInfo / Error / Wrapper types)
  const isWrapperName = (n: string) => /(?:ResultInfo|ResponseCommon|MessageItem|ErrorItem|PageInfo|Envelope)$/.test(n);
  const rankedInterfaces = [...interfaces].sort((a, b) => {
    const score = (info: ParsedInterfaceInfo) =>
      (info.isChanged ? 500 : 0) + (isWrapperName(info.name) ? -100 : 0) + Math.min(info.props.length, 25) * 10;
    return score(b) - score(a);
  });

  const primaryInterface = rankedInterfaces[0];
  const changedInterface = interfaces.find((i) => i.isChanged && i.name !== primaryInterface?.name);

  // Parse callable methods and sub-clients on `export interface Client` in `<groupDir>/client.ts`
  const callableMethods: Array<{ name: string; reqType?: string | undefined; resType?: string | undefined }> = [];
  const subClients: string[] = [];
  const clientInterfaceMatch = /export\s+interface\s+Client\s*\{([\s\S]*?)\n\}/.exec(clientSource);
  if (clientInterfaceMatch) {
    const body = clientInterfaceMatch[1]!;
    for (const line of body.split('\n')) {
      const fnMatch = /^\s+([A-Za-z0-9_]+)\(\s*(?:request\??:\s*([A-Za-z0-9_]+))?[^)]*\):\s*Promise<([^>]+)>;/.exec(
        line,
      );
      if (fnMatch) {
        callableMethods.push({
          name: fnMatch[1]!,
          reqType: fnMatch[2],
          resType: fnMatch[3],
        });
        continue;
      }
      const subMatch = /^\s+readonly\s+([A-Za-z0-9_]+):\s*[A-Za-z0-9_]+;/.exec(line);
      if (subMatch) {
        subClients.push(subMatch[1]!);
      }
    }
  }

  const hasClient = clientSource.includes('export interface Client') || clientSource.includes('export class Client');
  const firstMethod = callableMethods[0];

  const splitTopLevelUnion = (typeText: string): string[] => {
    const parts: string[] = [];
    let current = '';
    let depthBrace = 0;
    let depthParen = 0;
    let depthAngle = 0;
    let depthBracket = 0;
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < typeText.length; i++) {
      const ch = typeText[i]!;
      if (quote) {
        current += ch;
        if (ch === '\\' && i + 1 < typeText.length) {
          current += typeText[++i]!;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
      } else if (ch === '{') {
        depthBrace++;
        current += ch;
      } else if (ch === '}') {
        depthBrace = Math.max(0, depthBrace - 1);
        current += ch;
      } else if (ch === '(') {
        depthParen++;
        current += ch;
      } else if (ch === ')') {
        depthParen = Math.max(0, depthParen - 1);
        current += ch;
      } else if (ch === '<') {
        depthAngle++;
        current += ch;
      } else if (ch === '>') {
        depthAngle = Math.max(0, depthAngle - 1);
        current += ch;
      } else if (ch === '[') {
        depthBracket++;
        current += ch;
      } else if (ch === ']') {
        depthBracket = Math.max(0, depthBracket - 1);
        current += ch;
      } else if (ch === '|' && depthBrace === 0 && depthParen === 0 && depthAngle === 0 && depthBracket === 0) {
        if (current.trim()) {
          parts.push(current.trim());
        }
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) {
      parts.push(current.trim());
    }
    return parts;
  };

  const sampleValueForType = (rawType: string): string | null => {
    const cleaned = rawType.trim().replace(/;\s*$/, '');
    const unionParts = splitTopLevelUnion(cleaned);
    const nonNullable = unionParts.filter((p) => p !== 'undefined' && p !== 'null');
    if (nonNullable.length === 0) {
      return unionParts.includes('null') ? 'null' : 'undefined';
    }
    for (const part of nonNullable) {
      let t = part.trim();
      while (t.startsWith('(') && t.endsWith(')')) {
        t = t.slice(1, -1).trim();
      }
      const litMatch = /^'([^']*)'$|^"([^"]*)"$/.exec(t);
      if (litMatch) {
        return `'${(litMatch[1] ?? litMatch[2] ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
      }
      if (/^-?\d+(?:\.\d+)?$/.test(t)) {
        return t;
      }
      if (t === 'true' || t === 'false') {
        return t;
      }
      if (t === 'boolean') {
        return 'true';
      }
      if (t === 'number') {
        return '1';
      }
      if (t === 'string') {
        return "'example'";
      }
      if (t === 'unknown' || t === 'any') {
        return '{}';
      }
      if (t.endsWith('[]') || /^(?:readonly\s+)?(?:Array|ReadonlyArray)<[\s\S]+>$/.test(t)) {
        return '[]';
      }
      if (/^Record<[\s\S]+>$/.test(t) || /^\{\s*\}$/.test(t)) {
        return '{}';
      }
      if (t.startsWith('{') && t.endsWith('}')) {
        const inner = t.slice(1, -1).trim();
        if (!inner || /^(?:readonly\s+)?\[[^\]\n]+\]:\s*[^;]+;?$/.test(inner)) {
          return '{}';
        }
        // Only emit `{}` for inline object literals when every top-level member is optional
        const members = inner
          .split(';')
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          members.length > 0 &&
          members.every((mLine) =>
            /^(?:readonly\s+)?(?:\[[^\]\n]+\]|[A-Za-z0-9_$]+\?|'[^']+'\?|"[^"]+"\?)\s*:/.test(mLine),
          )
        ) {
          return '{}';
        }
      }
    }
    return null;
  };
  const hasRootApiClient = findFile('client.ts') !== undefined;
  const topSegment = groupDir ? (groupDir.split('/')[0] ?? '') : '';
  const groupLabel = groupDir || 'root';

  const lines: string[] = [
    `// Interactive TypeScript Sandbox (${groupLabel}) -- Live Typecheck & Autocomplete`,
    '// • Type `api.`, `client.`, `model.`, `req.`, or `res.` below to explore the SDK.',
    '// • Inside `draft = { ... }`, press Ctrl+Space or change a property value to test typechecking.',
    '',
  ];

  const hasSubgroupClient = Boolean(groupDir && hasClient);
  const importedSymbols = new Set<string>();
  if (hasRootApiClient) {
    const rootImports = ['Client as ApiClient'];
    if (
      !groupDir &&
      firstMethod?.reqType &&
      (clientSource.includes(`export interface ${firstMethod.reqType}`) ||
        clientSource.includes(`export type ${firstMethod.reqType}`))
    ) {
      rootImports.push(firstMethod.reqType);
      importedSymbols.add(firstMethod.reqType);
    }
    lines.push(`import type { ${rootImports.join(', ')} } from './client.ts';`);
  }
  if (hasSubgroupClient) {
    const clientImports = ['Client'];
    if (firstMethod?.reqType && clientSource.includes(`export interface ${firstMethod.reqType}`)) {
      clientImports.push(firstMethod.reqType);
      importedSymbols.add(firstMethod.reqType);
    } else if (firstMethod?.reqType && clientSource.includes(`export type ${firstMethod.reqType}`)) {
      clientImports.push(firstMethod.reqType);
      importedSymbols.add(firstMethod.reqType);
    }
    lines.push(`import type { ${clientImports.join(', ')} } from './${dirPrefix}client.ts';`);
  }
  const modelImports: string[] = [];
  if (primaryInterface) {
    modelImports.push(primaryInterface.name);
  }
  if (changedInterface) {
    modelImports.push(changedInterface.name);
  }
  for (const extra of rankedInterfaces.slice(1, 3)) {
    if (!modelImports.includes(extra.name)) {
      modelImports.push(extra.name);
    }
  }
  if (modelImports.length > 0) {
    for (const sym of modelImports) {
      importedSymbols.add(sym);
    }
    lines.push(`import type { ${modelImports.join(', ')} } from './${dirPrefix}models.ts';`);
  }
  lines.push('');

  if (primaryInterface) {
    const propListPreview = primaryInterface.props
      .slice(0, 8)
      .map((p) => p.name)
      .join(', ');
    lines.push(`declare const model: ${primaryInterface.name};`);
    lines.push(
      `// 1. Inspect \`${primaryInterface.name}\` (${primaryInterface.props.length} properties: ${propListPreview}${primaryInterface.props.length > 8 ? ', ...' : ''}):`,
    );
    lines.push(`export const draft: Partial<${primaryInterface.name}> = {`);
    const sampleableProps = primaryInterface.props
      .map((p) => ({ name: p.name, sample: sampleValueForType(p.typeText) }))
      .filter((p): p is { name: string; sample: string } => p.sample !== null);
    for (const p of sampleableProps.slice(0, 3)) {
      lines.push(`  ${p.name}: ${p.sample},`);
    }
    lines.push('};');
    if (primaryInterface.props.length > 0) {
      lines.push(
        `// Try typing \`model.\` on the next line to autocomplete all ${primaryInterface.props.length} properties:`,
      );
      lines.push(`export const sampleProp = model.${primaryInterface.props[0]!.name};`);
    }
    lines.push('');
  }

  if (hasRootApiClient) {
    lines.push('declare const api: ApiClient;');
    const rootClientSource = findFile('client.ts') ?? '';
    if (topSegment && rootClientSource.includes(`readonly ${topSegment}:`)) {
      const serviceCount = (rootClientSource.match(/readonly\s+[a-zA-Z0-9_]+\s*:/g) ?? []).length;
      lines.push(
        serviceCount >= 50
          ? `// 2. Explore the full API root (\`api.\` exposes ${serviceCount} top-level services):`
          : `// 2. Explore the API root (\`api.\` exposes ${serviceCount} top-level service${serviceCount === 1 ? '' : 's'}):`,
      );
      lines.push(`export const apiService = api.${topSegment};`);
    } else {
      lines.push('// 2. Explore the API root (type `api.` below):');
      lines.push('export const apiRoot = api;');
    }
    lines.push('');
  }

  if (hasClient) {
    lines.push(hasSubgroupClient ? 'declare const client: Client;' : 'declare const client: ApiClient;');
    if (firstMethod) {
      const allMethodNames = callableMethods.map((c) => c.name).join(', ');
      lines.push(`// 3. Call \`${groupLabel}\` Client method (methods: ${allMethodNames}):`);
      if (!firstMethod.reqType) {
        lines.push(`export const res = await client.${firstMethod.name}();`);
      } else if (importedSymbols.has(firstMethod.reqType)) {
        lines.push(`declare const req: ${firstMethod.reqType};`);
        lines.push(`export const res = await client.${firstMethod.name}(req);`);
      } else {
        lines.push(`export const res = await client.${firstMethod.name}({} as never);`);
      }
      lines.push('// Try typing `api.`, `client.`, or `res.` below!');
    } else if (subClients.length > 0) {
      lines.push(`// 3. Explore sub-clients on \`client\` (${subClients.join(', ')}):`);
      lines.push(`export const subClient = client.${subClients[0]};`);
    } else {
      lines.push('export const clientRef = client;');
    }
  }
  return lines.join('\n');
}

function buildCapnwebStarterCode(
  selectedFilePath: string,
  filePaths: readonly string[],
  findAfter: (rel: string) => string | undefined,
): string | null {
  const serverPaths = filePaths
    .map((p) => p.replace(/^\/?(?:src\/)?/, ''))
    .filter((p) => p === 'server.ts' || p.endsWith('/server.ts'));
  if (serverPaths.length === 0) {
    return null;
  }
  const cleanSel = selectedFilePath.replace(/^\/?(?:src\/)?/, '');
  const selDir = cleanSel.includes('/') ? cleanSel.slice(0, cleanSel.lastIndexOf('/')) : '';
  const preferredServer =
    (cleanSel.endsWith('server.ts') && serverPaths.includes(cleanSel) ? cleanSel : null) ??
    (selDir && serverPaths.includes(`${selDir}/server.ts`) ? `${selDir}/server.ts` : null) ??
    (serverPaths.includes('server.ts') ? 'server.ts' : serverPaths[0]!);
  const src = findAfter(preferredServer) ?? '';
  if (!src.includes('RpcTarget') && !src.includes('capnweb')) {
    return null;
  }
  const classMatch = /export\s+class\s+([A-Za-z0-9_]+)\s+extends\s+RpcTarget/.exec(src);
  const className = classMatch?.[1] ?? 'Api';
  const nonMethodKeywords = new Set([
    'constructor',
    'super',
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'return',
    'new',
    'function',
    'typeof',
    'throw',
    'delete',
    'void',
  ]);
  const methodNames: string[] = [];
  const methodRe =
    /^[ \t]+(?:(?:public|private|protected|readonly|override)\s+)*(?:async\s+)?([a-z][A-Za-z0-9_]*)\s*\(/gm;
  let mm: RegExpExecArray | null;
  while ((mm = methodRe.exec(src)) !== null) {
    const name = mm[1]!;
    if (!nonMethodKeywords.has(name) && !methodNames.includes(name)) {
      methodNames.push(name);
    }
  }
  const lines: string[] = [
    `// Interactive Cap'n Web RPC TypeScript Scratchpad (${preferredServer})`,
    "// Full typechecking & autocomplete against the generated Cap'n Web server + mounted #sdk types.",
    "import { newHttpBatchRpcSession } from 'capnweb';",
    `import type { ${className} } from './${preferredServer}';`,
    '',
    `const rpc = newHttpBatchRpcSession<${className}>('https://api.example.com/rpc');`,
  ];
  if (methodNames.length > 0) {
    lines.push(`// Try typing \`rpc.\` below (methods: ${methodNames.slice(0, 6).join(', ')}):`);
    lines.push(`export type FirstMethod = typeof rpc.${methodNames[0]};`);
  } else {
    lines.push("// Try typing `rpc.` below to explore the generated Cap'n Web RPC stub:");
  }
  lines.push('export const rpcStub = rpc;');
  return lines.join('\n');
}

function buildGenericTsStarterCode(
  selectedFilePath: string,
  filePaths: readonly string[],
  findAfter: (rel: string) => string | undefined,
  label?: string,
): string {
  const tsPaths = filePaths
    .map((p) => p.replace(/^\/?(?:src\/)?/, ''))
    .filter((p) => /\.(?:ts|tsx|mts|d\.ts)$/i.test(p) && !p.startsWith('_sdk/'));
  if (tsPaths.length === 0) {
    return [
      `// ${label ?? 'TypeScript Scratchpad'}`,
      '// No generated .ts files found in the active plugin output yet.',
      'export const ready = true;',
    ].join('\n');
  }
  const cleanSel = selectedFilePath.replace(/^\/?(?:src\/)?/, '');
  const target = tsPaths.includes(cleanSel) ? cleanSel : tsPaths[0]!;
  const src = findAfter(target) ?? '';
  const typeExports: string[] = [];
  const valueExports: string[] = [];
  const typeRe = /export\s+(?:interface|type)\s+([A-Za-z0-9_]+)/g;
  const valRe = /export\s+(?:async\s+function|function|class|const|let|enum)\s+([A-Za-z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = typeRe.exec(src)) !== null && typeExports.length < 4) {
    if (!typeExports.includes(m[1]!)) {
      typeExports.push(m[1]!);
    }
  }
  while ((m = valRe.exec(src)) !== null && valueExports.length < 4) {
    if (!valueExports.includes(m[1]!)) {
      valueExports.push(m[1]!);
    }
  }
  const lines: string[] = [
    `// ${label ?? 'Interactive TypeScript Scratchpad'} (${target})`,
    "// Live typechecking & autocomplete against the active plugin's generated TypeScript output.",
  ];
  if (valueExports.length > 0) {
    lines.push(`import { ${valueExports.join(', ')} } from './${target}';`);
  } else if (typeExports.length > 0) {
    lines.push(`import type { ${typeExports.join(', ')} } from './${target}';`);
  } else {
    lines.push(`import type * as Generated from './${target}';`);
  }
  lines.push('');
  if (valueExports.length > 0) {
    lines.push(`export const sample = ${valueExports[0]};`);
  } else if (typeExports.length > 0) {
    lines.push(`declare const sample: ${typeExports[0]};`);
    lines.push('export const inspected = sample;');
  } else {
    lines.push('export type GeneratedModule = typeof Generated;');
  }
  return lines.join('\n');
}

const TS_KEYWORDS: ReadonlySet<string> = new Set([
  'import',
  'export',
  'from',
  'type',
  'interface',
  'const',
  'let',
  'var',
  'async',
  'await',
  'function',
  'return',
  'readonly',
  'extends',
  'implements',
  'class',
  'new',
  'if',
  'else',
  'for',
  'of',
  'in',
  'true',
  'false',
  'null',
  'undefined',
  'as',
  'typeof',
  'keyof',
]);

const TS_BUILTIN_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'any',
  'void',
  'never',
  'object',
  'Record',
  'Promise',
  'Array',
  'ReadonlyArray',
  'Partial',
  'Required',
  'Readonly',
]);

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const TOKEN_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;

/**
 * Fast single-pass TypeScript / JSDoc syntax highlighter (<1ms per 500 lines).
 */
export function highlightCodeLine(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
    return `<span class="tok-comment">${escHtml(line)}</span>`;
  }
  let out = '';
  let lastIdx = 0;
  TOKEN_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_REGEX.exec(line)) !== null) {
    if (m.index > lastIdx) {
      out += escHtml(line.slice(lastIdx, m.index));
    }
    const [full, comment, strLit, numLit, ident] = m;
    if (comment !== undefined) {
      out += `<span class="tok-comment">${escHtml(full)}</span>`;
    } else if (strLit !== undefined) {
      out += `<span class="tok-string">${escHtml(full)}</span>`;
    } else if (numLit !== undefined) {
      out += `<span class="tok-num">${escHtml(full)}</span>`;
    } else if (ident !== undefined) {
      if (TS_KEYWORDS.has(ident)) {
        out += `<span class="tok-kw">${escHtml(full)}</span>`;
      } else if (TS_BUILTIN_TYPES.has(ident) || /^[A-Z]/.test(ident)) {
        out += `<span class="tok-type">${escHtml(full)}</span>`;
      } else {
        out += escHtml(full);
      }
    } else {
      out += escHtml(full);
    }
    lastIdx = m.index + full.length;
  }
  if (lastIdx < line.length) {
    out += escHtml(line.slice(lastIdx));
  }
  return out;
}
