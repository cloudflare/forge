// Generic Playground Sandbox Framework: descriptor schema, manifest parsing,
// built-in plugin bindings, and zero-config auto-detection for any Forge plugin.

export type PlaygroundSandboxKind = 'typescript' | 'cli' | 'preview';

export interface PlaygroundTypescriptSandboxOptions {
  /** Ambient `.d.ts` declarations injected into the in-browser TypeScript virtual FS. */
  readonly ambientDts?: string;
  /** Optional module specifier alias map, e.g. `{ "#sdk": "/_sdk" }`. */
  readonly moduleAliases?: Readonly<Record<string, string>>;
  /** When set, also mounts the built-in TypeScript SDK output under this virtual FS prefix (e.g. `"/_sdk"`). */
  readonly mountTsSdkPrefix?: string;
  /** Optional custom starter snippet shown in the scratchpad editor. */
  readonly starterCode?: string;
}

export interface PlaygroundCliSandboxOptions {
  /** Binary name rendered in prompts, help text, and autocomplete (default: `"cli"`). */
  readonly binName?: string;
  /** Optional path to a generated JSON CLI manifest (default: `".forge-playground/cli.json"`). */
  readonly commandsJsonPath?: string;
  /** Optional root CLI description shown in `--help`. */
  readonly description?: string;
  /** Optional default base URL when the OpenAPI spec has no `servers[0].url`. */
  readonly defaultBaseUrl?: string;
  /** Optional auth header name for synthesized HTTP/`curl` dry-run previews (default: `"Authorization"`). */
  readonly authHeader?: string;
  /** Optional environment variable name shown in dry-run auth header (default: `"API_TOKEN"`). */
  readonly authEnvVar?: string;
}

export interface PlaygroundPreviewSandboxOptions {
  /** Initial sub-view inside the Preview sandbox: `"rendered"` (file preview) or `"ir"` (Forge IR Explorer). */
  readonly defaultTab?: 'rendered' | 'ir';
}

export interface PlaygroundSandboxConfig {
  readonly kind: PlaygroundSandboxKind;
  readonly label?: string;
  readonly title?: string;
  readonly typescript?: PlaygroundTypescriptSandboxOptions;
  readonly cli?: PlaygroundCliSandboxOptions;
  readonly preview?: PlaygroundPreviewSandboxOptions;
}

export interface SandboxFileLike {
  readonly path: string;
  readonly status?: string;
  getContent(): string;
}

export interface ResolvedPluginSandbox {
  readonly kind: PlaygroundSandboxKind;
  /** Short button label in the viewer bar (e.g. "Try in TS", "Try Cap'n Web", "Explore IR", "Try CLI"). */
  readonly label: string;
  /** Tooltip shown on hover over the viewer bar button. */
  readonly title: string;
  /** How this sandbox descriptor was resolved. */
  readonly source: 'config' | 'export' | 'manifest' | 'builtin' | 'auto';
  /** Stable key identifying the active sandbox configuration (triggers re-init when changed). */
  readonly key: string;
  readonly typescript?: PlaygroundTypescriptSandboxOptions;
  readonly cli?: PlaygroundCliSandboxOptions;
  readonly preview?: PlaygroundPreviewSandboxOptions;
}

export const SANDBOX_MANIFEST_PATH = '.forge-playground/sandbox.json';
export const CLI_MANIFEST_PATH = '.forge-playground/cli.json';

/** Minimal ambient module declarations so Cap'n Web generated RPC servers typecheck cleanly in-browser. */
export const CAPNWEB_AMBIENT_DTS = `declare module 'capnweb' {
  export class RpcTarget {
    onRpcBroken?(callback: (error: unknown) => void): void;
    dup?(): this;
    [Symbol.dispose]?(): void;
  }
  export type RpcStub<T> = T & {
    [Symbol.dispose](): void;
    dup(): RpcStub<T>;
  };
  export function newWorkersRpcResponse(request: Request, target: RpcTarget): Response;
  export function newHttpBatchRpcSession<T extends RpcTarget>(url: string): RpcStub<T>;
  export function newWebSocketRpcSession<T extends RpcTarget>(url: string): RpcStub<T>;
}
`;

const VALID_BIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const VALID_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const VALID_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function cleanShortString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) {
    return undefined;
  }
  return trimmed;
}

function parseTypescriptOptions(raw: unknown): PlaygroundTypescriptSandboxOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const ambientDts =
    typeof obj.ambientDts === 'string' && obj.ambientDts.length <= 128 * 1024 ? obj.ambientDts : undefined;
  const starterCode =
    typeof obj.starterCode === 'string' && obj.starterCode.length <= 64 * 1024 ? obj.starterCode : undefined;
  let mountTsSdkPrefix = cleanShortString(obj.mountTsSdkPrefix, 64);
  if (mountTsSdkPrefix && !mountTsSdkPrefix.startsWith('/')) {
    mountTsSdkPrefix = `/${mountTsSdkPrefix}`;
  }
  let moduleAliases: Record<string, string> | undefined;
  if (obj.moduleAliases && typeof obj.moduleAliases === 'object' && !Array.isArray(obj.moduleAliases)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.moduleAliases as Record<string, unknown>)) {
      const key = cleanShortString(k, 128);
      const val = cleanShortString(v, 128);
      if (key && val) {
        out[key] = val.startsWith('/') ? val : `/${val}`;
      }
    }
    if (Object.keys(out).length > 0) {
      moduleAliases = out;
    }
  }
  if (!ambientDts && !starterCode && !mountTsSdkPrefix && !moduleAliases) {
    return undefined;
  }
  return {
    ...(ambientDts ? { ambientDts } : {}),
    ...(moduleAliases ? { moduleAliases } : {}),
    ...(mountTsSdkPrefix ? { mountTsSdkPrefix } : {}),
    ...(starterCode ? { starterCode } : {}),
  };
}

function parseCliOptions(raw: unknown): PlaygroundCliSandboxOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawBin = cleanShortString(obj.binName, 32);
  const binName = rawBin && VALID_BIN_NAME_RE.test(rawBin) ? rawBin : undefined;
  const commandsJsonPath = cleanShortString(obj.commandsJsonPath, 256);
  const description = cleanShortString(obj.description, 256);
  const rawBaseUrl = cleanShortString(obj.defaultBaseUrl, 256);
  let defaultBaseUrl: string | undefined;
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        defaultBaseUrl = rawBaseUrl.replace(/\/+$/, '');
      }
    } catch {
      // Ignore malformed defaultBaseUrl
    }
  }
  const rawAuthHeader = cleanShortString(obj.authHeader, 64);
  const authHeader = rawAuthHeader && VALID_HEADER_NAME_RE.test(rawAuthHeader) ? rawAuthHeader : undefined;
  const rawAuthEnvVar = cleanShortString(obj.authEnvVar, 64);
  const authEnvVar = rawAuthEnvVar && VALID_ENV_VAR_RE.test(rawAuthEnvVar) ? rawAuthEnvVar : undefined;

  if (!binName && !commandsJsonPath && !description && !defaultBaseUrl && !authHeader && !authEnvVar) {
    return undefined;
  }
  return {
    ...(binName ? { binName } : {}),
    ...(commandsJsonPath ? { commandsJsonPath } : {}),
    ...(description ? { description } : {}),
    ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
    ...(authHeader ? { authHeader } : {}),
    ...(authEnvVar ? { authEnvVar } : {}),
  };
}

function parsePreviewOptions(raw: unknown): PlaygroundPreviewSandboxOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.defaultTab === 'rendered' || obj.defaultTab === 'ir') {
    return { defaultTab: obj.defaultTab };
  }
  return undefined;
}

/**
 * Validates and normalizes a raw sandbox descriptor from `playground.config.json`,
 * `.forge-playground/sandbox.json`, or a Custom JS/TS plugin's `export const sandbox`.
 */
export function parseSandboxConfig(raw: unknown): PlaygroundSandboxConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (kind !== 'typescript' && kind !== 'cli' && kind !== 'preview') {
    return undefined;
  }
  const label = cleanShortString(obj.label, 40);
  const title = cleanShortString(obj.title, 200);
  const typescript = parseTypescriptOptions(obj.typescript);
  const cli = parseCliOptions(obj.cli);
  const preview = parsePreviewOptions(obj.preview);
  return {
    kind,
    ...(label ? { label } : {}),
    ...(title ? { title } : {}),
    ...(typescript ? { typescript } : {}),
    ...(cli ? { cli } : {}),
    ...(preview ? { preview } : {}),
  };
}

function findFile(files: readonly SandboxFileLike[], targetPath: string): SandboxFileLike | undefined {
  const cleanTarget = targetPath.replace(/^\/+/, '');
  return files.find((f) => f.status !== 'deleted' && f.path.replace(/^\/+/, '') === cleanTarget);
}

/** Reads an optional `.forge-playground/sandbox.json` manifest emitted by any WIT or Custom plugin. */
export function parsePluginEmittedSandbox(files: readonly SandboxFileLike[]): PlaygroundSandboxConfig | undefined {
  const entry = findFile(files, SANDBOX_MANIFEST_PATH);
  if (!entry) {
    return undefined;
  }
  try {
    return parseSandboxConfig(JSON.parse(entry.getContent()));
  } catch {
    return undefined;
  }
}

/** Extracts a CLI binary name from a generated `package.json` `"bin"` field or plugin ID fallback. */
export function extractCliBinName(files: readonly SandboxFileLike[], pluginIdHint?: string): string {
  const pkgEntry = findFile(files, 'package.json');
  if (pkgEntry) {
    try {
      const pkg = JSON.parse(pkgEntry.getContent()) as Record<string, unknown>;
      if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
        const firstKey = Object.keys(pkg.bin as Record<string, unknown>)[0]?.trim();
        if (firstKey && VALID_BIN_NAME_RE.test(firstKey)) {
          return firstKey;
        }
      } else if (typeof pkg.bin === 'string' && typeof pkg.name === 'string') {
        const bare = pkg.name
          .replace(/^@[^/]+\//, '')
          .trim()
          .toLowerCase();
        if (bare && VALID_BIN_NAME_RE.test(bare)) {
          return bare;
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  if (pluginIdHint) {
    const clean = pluginIdHint
      .trim()
      .toLowerCase()
      .replace(/[-_]?cli$/i, '')
      .replace(/[^a-z0-9._-]+/g, '-');
    if (clean && VALID_BIN_NAME_RE.test(clean)) {
      return clean;
    }
  }
  return 'cli';
}

function defaultLabelAndTitle(kind: PlaygroundSandboxKind): { label: string; title: string } {
  switch (kind) {
    case 'typescript':
      return {
        label: 'Try in TS',
        title: 'Open an interactive TypeScript scratchpad with live typechecking and autocomplete',
      };
    case 'cli':
      return {
        label: 'Try CLI',
        title: 'Interactive dry-run simulator for CLI commands, flags, --help, and synthesized HTTP requests',
      };
    case 'preview':
      return {
        label: 'Preview & IR',
        title: 'Inspect rendered output (Markdown/JSON) and explore the linked Forge IR',
      };
  }
}

function materialize(
  cfg: PlaygroundSandboxConfig,
  source: ResolvedPluginSandbox['source'],
  keyPrefix: string,
): ResolvedPluginSandbox {
  const defaults = defaultLabelAndTitle(cfg.kind);
  return {
    kind: cfg.kind,
    label: cfg.label ?? defaults.label,
    title: cfg.title ?? defaults.title,
    source,
    key: `${keyPrefix}:${cfg.kind}:${cfg.cli?.binName ?? ''}:${cfg.typescript?.mountTsSdkPrefix ?? ''}`,
    ...(cfg.typescript ? { typescript: cfg.typescript } : {}),
    ...(cfg.cli ? { cli: cfg.cli } : {}),
    ...(cfg.preview ? { preview: cfg.preview } : {}),
  };
}

/** Detects whether generated TypeScript files reference `capnweb` or `#sdk` so shims can be auto-mounted. */
function detectTsShims(files: readonly SandboxFileLike[]): PlaygroundTypescriptSandboxOptions | undefined {
  let usesCapnweb = false;
  let usesHashSdk = false;
  let inspected = 0;
  for (const f of files) {
    if (f.status === 'deleted') {
      continue;
    }
    if (!/\.(?:ts|tsx|mts|d\.ts)$/i.test(f.path)) {
      continue;
    }
    const text = f.getContent();
    if (!usesCapnweb && /from\s+['"]capnweb['"]/.test(text)) {
      usesCapnweb = true;
    }
    if (!usesHashSdk && /from\s+['"]#sdk(?:\/[^'"]*)?['"]/.test(text)) {
      usesHashSdk = true;
    }
    inspected++;
    if ((usesCapnweb && usesHashSdk) || inspected >= 24) {
      break;
    }
  }
  if (!usesCapnweb && !usesHashSdk) {
    return undefined;
  }
  return {
    ...(usesCapnweb ? { ambientDts: CAPNWEB_AMBIENT_DTS } : {}),
    ...(usesHashSdk ? { mountTsSdkPrefix: '/_sdk', moduleAliases: { '#sdk': '/_sdk' } } : {}),
  };
}

export interface ResolvePluginSandboxInput {
  /** Built-in numeric plugin ID (`0` = TS SDK, `1` = Cap'n Web, `2` = IR Inspector, `3` = Custom/WASM). */
  readonly pluginId: number;
  /** Optional host config plugin ID when running a `playground.config.json` `.wasm` plugin. */
  readonly configPluginId?: string | null;
  /** Optional explicit sandbox config from `playground.config.json`. */
  readonly configSandbox?: PlaygroundSandboxConfig | undefined;
  /** Optional explicit sandbox config exported from a Custom JS/TS plugin (`export const sandbox`). */
  readonly exportedSandbox?: PlaygroundSandboxConfig | undefined;
  /** Generated files from the active plugin run. */
  readonly files: readonly SandboxFileLike[];
  /** Whether Forge IR is available (`result.okForge`). */
  readonly hasForgeIr: boolean;
}

/**
 * Resolves the active interactive sandbox for any plugin (built-in, hosted `.wasm`,
 * or Custom JS/TS/WASM). Priority:
 *   1. Host `playground.config.json` `plugin.sandbox`
 *   2. Custom JS/TS plugin `export const sandbox`
 *   3. Plugin-emitted `.forge-playground/sandbox.json`
 *   4. Built-in plugin descriptors (TS SDK, Cap'n Web RPC, IR Inspector)
 *   5. Zero-config auto-detection from generated files
 */
export function resolvePluginSandbox(input: ResolvePluginSandboxInput): ResolvedPluginSandbox | null {
  const keyPrefix = input.configPluginId ? `cfg:${input.configPluginId}` : `builtin:${input.pluginId}`;

  // 1. Explicit host config (`playground.config.json`)
  if (input.configSandbox) {
    return materialize(input.configSandbox, 'config', keyPrefix);
  }

  // 2. Explicit Custom JS/TS export (`export const sandbox = ...`)
  if (input.exportedSandbox) {
    return materialize(input.exportedSandbox, 'export', keyPrefix);
  }

  // 3. Plugin-emitted `.forge-playground/sandbox.json`
  const emitted = parsePluginEmittedSandbox(input.files);
  if (emitted) {
    return materialize(emitted, 'manifest', keyPrefix);
  }

  // 4. Built-in Forge plugins
  if (!input.configPluginId) {
    if (input.pluginId === 0) {
      return materialize(
        {
          kind: 'typescript',
          label: 'Try in TS',
          title:
            'Open an interactive TypeScript scratchpad with live typechecking and autocomplete against the generated SDK types',
        },
        'builtin',
        keyPrefix,
      );
    }
    if (input.pluginId === 1) {
      return materialize(
        {
          kind: 'typescript',
          label: "Try Cap'n Web",
          title: "Open an interactive TypeScript scratchpad for the generated Cap'n Web RPC server and client stubs",
          typescript: {
            ambientDts: CAPNWEB_AMBIENT_DTS,
            mountTsSdkPrefix: '/_sdk',
            moduleAliases: { '#sdk': '/_sdk' },
          },
        },
        'builtin',
        keyPrefix,
      );
    }
    if (input.pluginId === 2) {
      return materialize(
        {
          kind: 'preview',
          label: 'Explore IR',
          title: 'Browse linked Forge IR groups, methods, models, and rendered Markdown overview',
          preview: { defaultTab: 'ir' },
        },
        'builtin',
        keyPrefix,
      );
    }
  }

  // 5. Zero-config auto-detection from generated files
  const liveFiles = input.files.filter((f) => f.status !== 'deleted');

  // 5a. CLI plugin detection: `.forge-playground/cli.json`, `commands/` directory, or `package.json` with `bin`
  const hasCliManifest = Boolean(findFile(liveFiles, CLI_MANIFEST_PATH));
  const hasCommandsDir = liveFiles.some((f) => /^(?:src\/)?commands\/.+\.(?:ts|js|mjs|cjs|json)$/i.test(f.path));
  const hasPkgBin = (() => {
    const pkgEntry = findFile(liveFiles, 'package.json');
    if (!pkgEntry) {
      return false;
    }
    try {
      const pkg = JSON.parse(pkgEntry.getContent()) as Record<string, unknown>;
      return Boolean(pkg.bin);
    } catch {
      return false;
    }
  })();

  if (input.hasForgeIr && (hasCliManifest || hasCommandsDir || hasPkgBin)) {
    const binName = extractCliBinName(liveFiles, input.configPluginId ?? undefined);
    return materialize(
      {
        kind: 'cli',
        label: 'Try CLI',
        title: `Interactive dry-run simulator for \`${binName}\` CLI commands, flags, --help, and synthesized HTTP requests`,
        cli: {
          binName,
          ...(hasCliManifest ? { commandsJsonPath: CLI_MANIFEST_PATH } : {}),
        },
      },
      'auto',
      keyPrefix,
    );
  }

  // 5b. TypeScript plugin detection: any `.ts` / `.tsx` / `.mts` / `.d.ts` file
  const hasTsFiles = liveFiles.some((f) => /\.(?:ts|tsx|mts|d\.ts)$/i.test(f.path));
  if (hasTsFiles) {
    const autoShims = detectTsShims(liveFiles);
    return materialize(
      {
        kind: 'typescript',
        label: 'Try in TS',
        title: 'Open an interactive TypeScript scratchpad with live typechecking and autocomplete',
        ...(autoShims ? { typescript: autoShims } : {}),
      },
      'auto',
      keyPrefix,
    );
  }

  // 5c. Preview / IR Explorer fallback for Markdown, JSON, YAML, HTML, text, or any plugin with Forge IR
  if (liveFiles.length > 0 || input.hasForgeIr) {
    const hasMarkdownOrJson = liveFiles.some((f) => /\.(?:md|markdown|json)$/i.test(f.path));
    return materialize(
      {
        kind: 'preview',
        label: hasMarkdownOrJson ? 'Preview' : 'Explore IR',
        title: hasMarkdownOrJson
          ? 'Preview rendered Markdown/JSON output and explore the linked Forge IR'
          : 'Explore the linked Forge IR groups, methods, and models',
        preview: { defaultTab: hasMarkdownOrJson ? 'rendered' : 'ir' },
      },
      'auto',
      keyPrefix,
    );
  }

  return null;
}
