import type { ApiSpecSource, NimbusConfig } from '@cloudflare/nimbus-docs/types';

const API_SCHEMAS_URL = new URL('https://raw.githubusercontent.com/cloudflare/api-schemas/');
const API_SCHEMAS_BRANCH = 'main';
const API_SCHEMAS_OPENAPI = 'openapi.json';

export function forgeOpenApiUrl(revision = process.env['FORGE_OPENAPI_REVISION']): URL {
  const ref = revision?.trim() || API_SCHEMAS_BRANCH;
  return new URL(`${encodeURIComponent(ref)}/${API_SCHEMAS_OPENAPI}`, API_SCHEMAS_URL);
}

/**
 * Where the spec comes from: the file `FORGE_OPENAPI_SPEC` names, or else
 * `openapi.json` in cloudflare/api-schemas at `FORGE_OPENAPI_REVISION` (`main`
 * by default), which Nimbus fetches as a URL source and asks about again (one
 * conditional request) on each build.
 */
export function forgeOpenApiSource(
  specPath = process.env['FORGE_OPENAPI_SPEC'],
  revision = process.env['FORGE_OPENAPI_REVISION'],
): { sources?: NimbusConfig['sources']; spec: string | ApiSpecSource } {
  if (specPath) return { spec: specPath };
  return { sources: { forge: { url: forgeOpenApiUrl(revision).href } }, spec: { source: 'forge' } };
}
