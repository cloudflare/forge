// Optional host configuration (`playground.config.json`) and `?plugin=` URL classification.
//
// Keeps the OSS playground generic: deployments that do not supply a custom
// `playground.config.json` get an empty config, while self-hosted deployments
// can register trusted same-origin `.wasm` WIT plugins as first-class tabs and
// optional same-origin auth endpoints for private artifact proxies.

import { type PlaygroundSandboxConfig, parseSandboxConfig } from './sandbox.ts';

export interface PlaygroundPluginConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly default?: boolean;
  readonly sandbox?: PlaygroundSandboxConfig;
}

export interface PlaygroundBaselineConfig {
  readonly url: string;
  readonly label?: string;
}

export interface PlaygroundExampleConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly hint?: string;
  readonly useBaseline?: boolean;
}

export interface PlaygroundAuthConfig {
  readonly statusUrl?: string;
  readonly loginUrl: string;
  readonly logoutUrl?: string;
  readonly claimUrl?: string;
  readonly tokenHeader?: string;
  readonly onDemand?: boolean;
  readonly label?: string;
  readonly protectedPathPrefixes: readonly string[];
}

export interface PlaygroundAuthUser {
  readonly username?: string;
  readonly name?: string;
}

export interface PlaygroundAuthStatus {
  readonly authenticated: boolean;
  readonly user?: PlaygroundAuthUser;
}

export interface PlaygroundAuthClaimResult extends PlaygroundAuthStatus {
  readonly token?: string;
}

export interface PlaygroundConfig {
  readonly plugins: readonly PlaygroundPluginConfig[];
  readonly baseline?: PlaygroundBaselineConfig;
  readonly examples?: readonly PlaygroundExampleConfig[];
  readonly auth?: PlaygroundAuthConfig;
}

export const EMPTY_PLAYGROUND_CONFIG: PlaygroundConfig = {
  plugins: [],
};
export type PluginUrlResolution =
  | { readonly kind: 'config'; readonly plugin: PlaygroundPluginConfig }
  | { readonly kind: 'same-origin'; readonly url: string }
  | { readonly kind: 'cross-origin'; readonly url: string; readonly origin: string }
  | { readonly kind: 'invalid'; readonly message: string };

function resolveSameOriginHttpUrl(raw: unknown, baseHref: string, baseOrigin: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, baseHref);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.origin !== baseOrigin) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

const VALID_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

function parseAuthConfig(raw: unknown, configHref: string, baseOrigin: string): PlaygroundAuthConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const loginUrl = resolveSameOriginHttpUrl(obj.loginUrl, configHref, baseOrigin);
  if (!loginUrl) {
    return undefined;
  }
  const statusUrl =
    obj.statusUrl === undefined ? undefined : resolveSameOriginHttpUrl(obj.statusUrl, configHref, baseOrigin);
  if (obj.statusUrl !== undefined && !statusUrl) {
    return undefined;
  }
  const claimUrl =
    obj.claimUrl === undefined ? undefined : resolveSameOriginHttpUrl(obj.claimUrl, configHref, baseOrigin);
  if (obj.claimUrl !== undefined && !claimUrl) {
    return undefined;
  }
  if (!statusUrl && !claimUrl) {
    return undefined;
  }
  const logoutUrl =
    obj.logoutUrl === undefined ? undefined : resolveSameOriginHttpUrl(obj.logoutUrl, configHref, baseOrigin);
  if (obj.logoutUrl !== undefined && !logoutUrl) {
    return undefined;
  }
  let tokenHeader: string | undefined;
  if (obj.tokenHeader !== undefined) {
    if (typeof obj.tokenHeader !== 'string') {
      return undefined;
    }
    const trimmedHeader = obj.tokenHeader.trim();
    if (!trimmedHeader || !VALID_HEADER_NAME_RE.test(trimmedHeader)) {
      return undefined;
    }
    tokenHeader = trimmedHeader;
  }
  const onDemand = obj.onDemand === true ? true : undefined;
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
  const prefixes: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.protectedPathPrefixes)) {
    for (const item of obj.protectedPathPrefixes) {
      if (typeof item !== 'string') {
        continue;
      }
      const prefix = item.trim();
      if (!prefix.startsWith('/') || prefix.startsWith('//') || seen.has(prefix)) {
        continue;
      }
      seen.add(prefix);
      prefixes.push(prefix);
    }
  }
  return {
    ...(statusUrl ? { statusUrl } : {}),
    loginUrl,
    ...(logoutUrl ? { logoutUrl } : {}),
    ...(claimUrl ? { claimUrl } : {}),
    ...(tokenHeader ? { tokenHeader } : {}),
    ...(onDemand ? { onDemand } : {}),
    ...(label ? { label } : {}),
    protectedPathPrefixes: prefixes,
  };
}

function parseBaselineConfig(
  raw: unknown,
  configHref: string,
  baseOrigin: string,
): PlaygroundBaselineConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const url = resolveSameOriginHttpUrl(obj.url, configHref, baseOrigin);
  if (!url) {
    if (typeof obj.url === 'string' && obj.url.trim()) {
      console.warn(
        `[forge-playground] Ignoring non-same-origin or invalid baseline in playground.config.json: ${obj.url}`,
      );
    }
    return undefined;
  }
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
  return label ? { url, label } : { url };
}

function parseExamplesConfig(
  raw: unknown,
  configHref: string,
  baseOrigin: string,
): readonly PlaygroundExampleConfig[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const examples: PlaygroundExampleConfig[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    const url = resolveSameOriginHttpUrl(entry.url, configHref, baseOrigin);
    if (!id || !label || !url || seenIds.has(id)) {
      if (typeof entry.url === 'string' && entry.url.trim() && !url) {
        console.warn(
          `[forge-playground] Ignoring non-same-origin or invalid example "${id}" in playground.config.json: ${entry.url}`,
        );
      }
      continue;
    }
    seenIds.add(id);
    const hint = typeof entry.hint === 'string' && entry.hint.trim() ? entry.hint.trim() : undefined;
    const useBaseline = typeof entry.useBaseline === 'boolean' ? entry.useBaseline : undefined;
    examples.push({
      id,
      label,
      url,
      ...(hint ? { hint } : {}),
      ...(useBaseline !== undefined ? { useBaseline } : {}),
    });
  }
  return examples.length > 0 ? examples : undefined;
}
/**
 * Parses a raw `playground.config.json` payload against the config's own URL.
 * Only same-origin `http:` / `https:` URLs are accepted so a host config can
 * never silently execute third-party WebAssembly code or redirect auth flows off-origin.
 */
export function parsePlaygroundConfig(raw: unknown, configHref: string): PlaygroundConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return EMPTY_PLAYGROUND_CONFIG;
  }

  let baseOrigin: string;
  try {
    baseOrigin = new URL(configHref).origin;
  } catch {
    return EMPTY_PLAYGROUND_CONFIG;
  }

  const record = raw as Record<string, unknown>;
  const rawPlugins = record.plugins;
  const plugins: PlaygroundPluginConfig[] = [];
  const seenIds = new Set<string>();
  let hasDefault = false;

  if (Array.isArray(rawPlugins)) {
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
        console.warn(
          `[forge-playground] Ignoring cross-origin plugin "${id}" in playground.config.json: ${parsed.href}`,
        );
        continue;
      }

      seenIds.add(id);
      const isDefault = entry.default === true && !hasDefault;
      if (isDefault) {
        hasDefault = true;
      }
      const sandbox = parseSandboxConfig(entry.sandbox);
      plugins.push({
        id,
        label,
        url: parsed.href,
        ...(isDefault ? { default: true } : {}),
        ...(sandbox ? { sandbox } : {}),
      });
    }
  }

  const baseline = parseBaselineConfig(record.baseline, configHref, baseOrigin);
  const examples = parseExamplesConfig(record.examples, configHref, baseOrigin);
  const auth = parseAuthConfig(record.auth, configHref, baseOrigin);
  return {
    plugins,
    ...(baseline ? { baseline } : {}),
    ...(examples ? { examples } : {}),
    ...(auth ? { auth } : {}),
  };
}

/**
 * Returns true when `rawUrl` resolves to the same origin as `pageHref` and its
 * pathname matches one of the deployment's `auth.protectedPathPrefixes`.
 */
export function isProtectedAuthUrl(rawUrl: string, pageHref: string, auth: PlaygroundAuthConfig | undefined): boolean {
  if (!auth || auth.protectedPathPrefixes.length === 0) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const pageUrl = new URL(pageHref);
    const targetUrl = new URL(trimmed, pageHref);
    if (targetUrl.origin !== pageUrl.origin) {
      return false;
    }
    return auth.protectedPathPrefixes.some((prefix) => targetUrl.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}

/**
 * Builds the login URL with a same-origin relative `return_to` query parameter so
 * the user lands back on the exact playground URL after signing in.
 */
export function buildAuthLoginHref(auth: PlaygroundAuthConfig, returnToHref: string): string {
  const login = new URL(auth.loginUrl);
  try {
    const current = new URL(returnToHref);
    if (current.origin === login.origin) {
      const relative = `${current.pathname}${current.search}${current.hash}`;
      if (relative.startsWith('/') && !relative.startsWith('//')) {
        login.searchParams.set('return_to', relative);
      }
    }
  } catch {
    // Ignore malformed returnToHref and fall back to bare loginUrl.
  }
  return login.href;
}

export function parsePlaygroundAuthStatus(raw: unknown): PlaygroundAuthStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { authenticated: false };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.authenticated !== true) {
    return { authenticated: false };
  }
  const rawUser = obj.user;
  if (rawUser && typeof rawUser === 'object' && !Array.isArray(rawUser)) {
    const userObj = rawUser as Record<string, unknown>;
    const username =
      typeof userObj.username === 'string' && userObj.username.trim() ? userObj.username.trim() : undefined;
    const name = typeof userObj.name === 'string' && userObj.name.trim() ? userObj.name.trim() : undefined;
    if (username || name) {
      return {
        authenticated: true,
        user: {
          ...(username ? { username } : {}),
          ...(name ? { name } : {}),
        },
      };
    }
  }
  return { authenticated: true };
}

export function parsePlaygroundAuthClaim(raw: unknown): PlaygroundAuthClaimResult {
  const status = parsePlaygroundAuthStatus(raw);
  if (!status.authenticated) {
    return { authenticated: false };
  }
  const obj = raw as Record<string, unknown>;
  const token = typeof obj.token === 'string' && obj.token.trim() ? obj.token.trim() : undefined;
  if (!token) {
    return { authenticated: false };
  }
  return {
    authenticated: true,
    token,
    ...(status.user ? { user: status.user } : {}),
  };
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

/**
 * Claims an optional one-time post-OAuth token into tab-scoped in-memory state
 * via `POST auth.claimUrl`. Returns `{ authenticated: false }` when no pending
 * handoff exists or on any non-OK/malformed response.
 */
export async function claimPlaygroundAuthToken(
  auth: PlaygroundAuthConfig,
  signal?: AbortSignal,
): Promise<PlaygroundAuthClaimResult> {
  if (!auth.claimUrl) {
    return { authenticated: false };
  }
  try {
    const resp = await fetch(auth.claimUrl, {
      method: 'POST',
      signal: signal ?? null,
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      return { authenticated: false };
    }
    const contentType = resp.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return { authenticated: false };
    }
    return parsePlaygroundAuthClaim(await resp.json());
  } catch {
    return { authenticated: false };
  }
}

/**
 * Fetches optional same-origin auth session status from `auth.statusUrl`.
 * Returns `{ authenticated: false }` on any non-OK or malformed response.
 */
export async function fetchPlaygroundAuthStatus(
  auth: PlaygroundAuthConfig,
  signal?: AbortSignal,
  token?: string | null,
): Promise<PlaygroundAuthStatus> {
  if (!auth.statusUrl) {
    return { authenticated: false };
  }
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) {
      headers[auth.tokenHeader ?? 'X-Playground-Auth'] = token;
    }
    const resp = await fetch(auth.statusUrl, {
      signal: signal ?? null,
      credentials: 'same-origin',
      headers,
    });
    if (!resp.ok) {
      return { authenticated: false };
    }
    const contentType = resp.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return { authenticated: false };
    }
    return parsePlaygroundAuthStatus(await resp.json());
  } catch {
    return { authenticated: false };
  }
}
