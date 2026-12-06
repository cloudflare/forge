// Optional host configuration (`playground.config.json`) and `?plugin=` URL classification.
//
// Keeps the OSS playground generic: deployments that do not supply a custom
// `playground.config.json` get an empty config, while self-hosted deployments
// can register trusted same-origin `.wasm` WIT plugins as first-class tabs.

export interface PlaygroundPluginConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly default?: boolean;
}

export interface PlaygroundConfig {
  readonly plugins: readonly PlaygroundPluginConfig[];
}

export const EMPTY_PLAYGROUND_CONFIG: PlaygroundConfig = {
  plugins: [],
};

export type PluginUrlResolution =
  | { readonly kind: 'config'; readonly plugin: PlaygroundPluginConfig }
  | { readonly kind: 'same-origin'; readonly url: string }
  | { readonly kind: 'cross-origin'; readonly url: string; readonly origin: string }
  | { readonly kind: 'invalid'; readonly message: string };

/**
 * Parses a raw `playground.config.json` payload against the config's own URL.
 * Only same-origin `http:` / `https:` plugin URLs are accepted so a host config
 * can never silently execute third-party WebAssembly code.
 */
export function parsePlaygroundConfig(raw: unknown, configHref: string): PlaygroundConfig {
  if (!raw || typeof raw !== 'object') {
    return EMPTY_PLAYGROUND_CONFIG;
  }
  const rawPlugins = (raw as Record<string, unknown>).plugins;
  if (!Array.isArray(rawPlugins)) {
    return EMPTY_PLAYGROUND_CONFIG;
  }

  let baseOrigin: string;
  try {
    baseOrigin = new URL(configHref).origin;
  } catch {
    return EMPTY_PLAYGROUND_CONFIG;
  }

  const plugins: PlaygroundPluginConfig[] = [];
  const seenIds = new Set<string>();
  let hasDefault = false;

  for (const item of rawPlugins) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!id || !label || !rawUrl || seenIds.has(id)) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, configHref);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      continue;
    }
    if (parsed.origin !== baseOrigin) {
      console.warn(`[forge-playground] Ignoring cross-origin plugin "${id}" in playground.config.json: ${parsed.href}`);
      continue;
    }

    seenIds.add(id);
    const isDefault = entry.default === true && !hasDefault;
    if (isDefault) {
      hasDefault = true;
    }
    plugins.push(isDefault ? { id, label, url: parsed.href, default: true } : { id, label, url: parsed.href });
  }

  return { plugins };
}

/**
 * Classifies a `?plugin=` query parameter:
 * - matches a configured plugin by `id` or resolved `url` -> `'config'`
 * - resolves to the same origin -> `'same-origin'` (safe to auto-load)
 * - resolves to a different origin -> `'cross-origin'` (must prompt user first)
 * - malformed or non-HTTP(S) -> `'invalid'`
 */
export function resolvePluginQueryParam(
  rawParam: string,
  pageHref: string,
  config: PlaygroundConfig,
): PluginUrlResolution {
  const trimmed = rawParam.trim();
  if (!trimmed) {
    return { kind: 'invalid', message: 'Plugin URL is empty.' };
  }

  const byId = config.plugins.find((p) => p.id === trimmed);
  if (byId) {
    return { kind: 'config', plugin: byId };
  }

  let pageUrl: URL;
  let parsed: URL;
  try {
    pageUrl = new URL(pageHref);
    parsed = new URL(trimmed, pageUrl);
  } catch {
    return { kind: 'invalid', message: `Invalid URL: ${trimmed}` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      kind: 'invalid',
      message: 'Only http:// and https:// URLs or relative paths are supported for .wasm plugins.',
    };
  }

  const byUrl = config.plugins.find((p) => p.url === parsed.href);
  if (byUrl) {
    return { kind: 'config', plugin: byUrl };
  }

  if (parsed.origin === pageUrl.origin) {
    return { kind: 'same-origin', url: parsed.href };
  }

  return {
    kind: 'cross-origin',
    url: parsed.href,
    origin: parsed.origin,
  };
}

/**
 * Loads the optional same-origin `playground.config.json`.
 * Missing (404), cross-origin, or invalid JSON responses return an empty config.
 */
export async function fetchPlaygroundConfig(
  configUrl: string,
  pageHref: string,
  signal?: AbortSignal,
): Promise<PlaygroundConfig> {
  let resolvedConfigUrl: URL;
  let pageOrigin: string;
  try {
    pageOrigin = new URL(pageHref).origin;
    resolvedConfigUrl = new URL(configUrl, pageHref);
  } catch {
    return EMPTY_PLAYGROUND_CONFIG;
  }
  if (resolvedConfigUrl.origin !== pageOrigin) {
    return EMPTY_PLAYGROUND_CONFIG;
  }

  try {
    const resp = await fetch(resolvedConfigUrl.href, {
      signal: signal ?? null,
      credentials: 'same-origin',
    });
    if (!resp.ok) {
      return EMPTY_PLAYGROUND_CONFIG;
    }
    const contentType = resp.headers.get('content-type') ?? '';
    if (contentType && !contentType.includes('json')) {
      return EMPTY_PLAYGROUND_CONFIG;
    }
    const raw: unknown = await resp.json();
    return parsePlaygroundConfig(raw, resolvedConfigUrl.href);
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return EMPTY_PLAYGROUND_CONFIG;
  }
}
