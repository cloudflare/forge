/**
 * Cloudflare-specific documentation policy for the Fern docs site.
 *
 * astro-fern is product-agnostic: it knows how to resolve, route and render an
 * OpenAPI spec, but ships no Cloudflare knowledge. Everything Cloudflare-shaped
 * — the acronym-aware label formatter, the API base URL / auth header, the
 * execution-target set, and the `result` response envelope
 * — lives here and is passed to the content recipe in `content.config.ts`.
 *
 * This module has no Astro/runtime dependencies, so its behaviour is unit-tested
 * with `node --experimental-strip-types --test` (see `cloudflare.test.ts`).
 */
import { cliCommandFor } from './cli-arguments.ts';
import {
  createSnippetProvider,
  type FernOperationRoutingPreferenceContext,
  type FernTargetConfig,
  interpolatePath,
  isJsonMediaType,
  placeholderValue,
  type SnippetInput,
  type SnippetOperation,
  type SnippetParam,
  type SnippetProvider,
  type SnippetRequestRepresentation,
  type SnippetRenderer,
  toEnvVar,
} from 'astro-fern';

//#region Label formatter (acronym-aware)

/** Cloudflare/API acronyms upper-cased in display labels (e.g. "dns" → "DNS"). */
const ACRONYMS = new Set([
  'dns',
  'dnssec',
  'ssl',
  'tls',
  'waf',
  'api',
  'url',
  'uri',
  'ip',
  'ipv4',
  'ipv6',
  'acl',
  'tsig',
  'axfr',
  'spf',
  'dmarc',
  'dkim',
  'ca',
  'soa',
  'mx',
  'ns',
  'txt',
  'srv',
  'caa',
  'ptr',
  'cname',
  'http',
  'https',
  'd1',
  'r2',
  'kv',
  'ai',
  'cli',
  'sdk',
  'ttl',
  'cidr',
  'asn',
  'json',
  'html',
  'css',
  'id',
  // Products and sections. Each is written in capitals by the spec's descriptions or the
  // Stainless reference; a plural adds a lower-case s (`custom-csrs` → "Custom CSRs").
  'acm',
  'as112',
  'aspa',
  'ast',
  'bgp',
  'c2pa',
  'casb',
  'cf1',
  'cmb',
  'cni',
  'cors',
  'cps',
  'csam',
  'csr',
  'ct',
  'cws',
  'dcv',
  'dex',
  'dlp',
  'dls',
  'edns',
  'gre',
  'iam',
  'ipfs',
  'iqi',
  'isp',
  'jit',
  'kex',
  'lan',
  'loa',
  'mcp',
  'mfa',
  'ohttp',
  'os',
  'pcap',
  'roa',
  'rpki',
  'rum',
  'saml',
  'scim',
  'sfu',
  'sql',
  'ssh',
  'sso',
  'syn',
  'tcp',
  'tld',
  'turn',
  'vpc',
  'wan',
  'warp',
  'whois',
  'zsk',
]);

function humanizeWord(word: string): string {
  const lower = word.toLowerCase();
  if (ACRONYMS.has(lower)) return lower.toUpperCase();
  // Pluralized acronyms: acls -> ACLs, tsigs -> TSIGs.
  if (lower.endsWith('s') && ACRONYMS.has(lower.slice(0, -1))) return `${lower.slice(0, -1).toUpperCase()}s`;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Acronym-aware identifier → display-label formatter for Fern content. */
export function cloudflareFormatIdentifier(identifier: string): string {
  return identifier.split(/[-_]+/).filter(Boolean).map(humanizeWord).join(' ');
}

//#endregion

//#region Execution targets + snippet renderers

/**
 * Cloudflare's execution targets, in tab order. Target ids match renderer keys.
 * The first target is the default when no `?lang=` is selected.
 */
export const CLOUDFLARE_TARGETS: FernTargetConfig[] = [
  { id: 'cf', kind: 'cli', label: 'cf CLI', language: 'bash' },
  { id: 'curl', kind: 'http', label: 'curl', language: 'bash' },
  { id: 'typescript', kind: 'sdk', label: 'TypeScript', language: 'typescript' },
  { id: 'python', kind: 'sdk', label: 'Python', language: 'python' },
  { id: 'go', kind: 'sdk', label: 'Go', language: 'go' },
  { id: 'terraform', kind: 'tool', label: 'Terraform', language: 'hcl' },
];

/** Cloudflare's REST base URL and the response envelope key it wraps payloads in. */
export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
export const CLOUDFLARE_RESPONSE_PAYLOAD_KEY = 'result';

/**
 * SDK names for operations the spec leaves unnamed, by `METHOD path`, as the retired Stainless site
 * named them. Without both names astro-fern gives an operation no page, so each name the spec leaves
 * out is filled. A key is the method and path after account-or-zone operations are merged. Remove an
 * entry once the spec gives the operation both names; the build warns when it does.
 */
// TODO: Remove once cloudflare/api-schemas gives these operations x-fern-sdk-group-name and x-fern-sdk-method-name.
export const MISSING_SDK_NAMES: Record<string, { group: string; method: string }> = {
  'GET /zones/{zone_id}/settings/nel': { group: 'zones.nel', method: 'get' },
  'PATCH /zones/{zone_id}/settings/nel': { group: 'zones.nel', method: 'edit' },
};

/** Prefers account-scoped operations when approved SDK mappings share one documentation route. */
export function cloudflareOperationRoutingPreference({
  path,
  routingPriority,
}: Pick<FernOperationRoutingPreferenceContext, 'path' | 'routingPriority'>): number {
  // TODO: Remove this temporary account preference once the upstream API SDK addresses distinguish account and zone operations.
  return routingPriority >= 0 && /^\/accounts(?:\/|$)/.test(path) ? 1 : 0;
}

function isMultipartMediaType(mediaType: string): boolean {
  return mediaType.split(';', 1)[0]?.trim().toLowerCase().startsWith('multipart/') === true;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function httpRequestRepresentation(op: SnippetOperation): SnippetRequestRepresentation | undefined {
  const representations = op.requestBody?.representations ?? [];
  return (
    representations.find(
      (representation) => isJsonMediaType(representation.mediaType) && representation.schema !== undefined,
    ) ??
    representations.find((representation) => isJsonMediaType(representation.mediaType)) ??
    representations.find((representation) => !isMultipartMediaType(representation.mediaType)) ??
    representations[0]
  );
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

function hasAuthoredExample(schema: SnippetParam | undefined): boolean {
  for (let shape = schema; shape; shape = shape.children?.length ? undefined : shape.variants?.[0]) {
    if (shape.example !== undefined) return true;
  }
  return false;
}

/**
 * The JSON a sample sends: the body's required fields, or, when the spec marks
 * none (as for many create and update bodies), the first option's top-level
 * fields that have a spec example, else `{}`.
 */
function sampleBody(schema: SnippetParam): unknown {
  const required = placeholderValue(schema);
  if (!isEmptyObject(required) || hasAuthoredExample(schema)) return required;
  let shape = schema;
  while (!shape.children?.length && shape.variants?.[0]) shape = shape.variants[0];
  const fields = (shape.children ?? []).filter(
    (field) => (field.apiFieldPath?.length ?? 1) <= 1 && field.example !== undefined,
  );
  return Object.fromEntries(fields.map((field) => [field.name, field.example]));
}

/** Authentication parameters covered by the selected credentials. */
const AUTH_HEADERS = new Set(['authorization', 'x-auth-email', 'x-auth-key', 'x-auth-user-service-key']);

function curlAuthHeaders(security: SnippetOperation['security']): string[] {
  if (security?.length === 0 || security?.some((requirement) => requirement.length === 0)) return [];
  const supportsToken = security?.some((requirement) => requirement.includes('api_token'));
  const supportsGlobalKey = security?.some(
    (requirement) => requirement.length === 2 && requirement.includes('api_email') && requirement.includes('api_key'),
  );
  if (!supportsToken && supportsGlobalKey) {
    return ['-H "X-Auth-Email: $CLOUDFLARE_EMAIL"', '-H "X-Auth-Key: $CLOUDFLARE_API_KEY"'];
  }
  if (
    !supportsToken &&
    security?.some((requirement) => requirement.length === 1 && requirement[0] === 'user_service_key')
  ) {
    return ['-H "X-Auth-User-Service-Key: $CLOUDFLARE_USER_SERVICE_KEY"'];
  }
  return ['-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"'];
}

const renderCurl: SnippetRenderer = ({ op }) => {
  const url = `${CLOUDFLARE_API_BASE}${interpolatePath(op.path)}`;
  const verb = op.method.toUpperCase();
  const head = verb === 'GET' ? `curl ${url}` : `curl -X ${verb} ${url}`;
  const authHeaders = curlAuthHeaders(op.security);
  const args = [head, ...authHeaders];
  for (const param of op.headerParams ?? []) {
    const name = param.name.toLowerCase();
    if (param.required && name !== 'content-type' && !(authHeaders.length && AUTH_HEADERS.has(name))) {
      args.push(`-H "${param.name}: $${toEnvVar(param.name)}"`);
    }
  }
  for (const param of op.queryParams) {
    if (param.required) args.push(`--url-query "${param.name}=$${toEnvVar(param.name)}"`);
  }
  if (op.requestBody) {
    const representation = httpRequestRepresentation(op);
    if (!representation || isMultipartMediaType(representation.mediaType)) return null;
    args.push(`-H ${shellSingleQuote(`Content-Type: ${representation.mediaType}`)}`);
    if (isJsonMediaType(representation.mediaType)) {
      if (representation.example !== undefined) {
        args.push(`-d ${shellSingleQuote(JSON.stringify(representation.example))}`);
      } else if (representation.schema) {
        args.push(`-d ${shellSingleQuote(JSON.stringify(sampleBody(representation.schema)))}`);
      } else args.push('--data-binary @request-body.json');
    } else if (typeof representation.example === 'string') {
      const flag = representation.example.startsWith('@') ? '--data-binary' : '--data-raw';
      args.push(`${flag} ${shellSingleQuote(representation.example)}`);
    } else {
      args.push('--data-binary @request-body');
    }
  }
  return args.join(' \\\n    ');
};

// The sample is the cf command that sends the operation, with the positionals
// and options it requires, as the cf CLI's own metadata lists them.
const renderCf: SnippetRenderer = ({ accessorPath, methodName, op }) => {
  const command = cliCommandFor(op.method, op.path, [...accessorPath, methodName]);
  if (!command) return null;
  const head = [command.command];
  for (const positional of [...(command.arguments ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))) {
    if (positional.required) head.push(`<${positional.name}>`);
  }
  const lines = [head.join(' ')];
  for (const option of command.options ?? []) {
    if (option.required)
      lines.push(option.type === 'boolean' ? `--${option.name}` : `--${option.name} <${option.name}>`);
  }
  return lines.join(' \\\n    ');
};

// Terraform's declarative resource model can't be derived from a single
// operation. `null` renders a placeholder; CodeSample.astro renders the
// Terraform declarations from the generated provider docs instead.
const comingSoon: SnippetRenderer = () => null;

// The SDK samples are the retired Stainless site's, which `prepareForgeApi`
// (src/forge-api.ts) fills in from `stainless-snippets.json`.
const fromStainless: SnippetRenderer = () => null;

// API version selection currently changes documentation only. The live API does
// not enforce it, so emitting api-version or hiding otherwise valid samples would
// imply unsupported behavior. Keep the user-facing notice in CodeSample.astro in
// sync until every renderer can apply SnippetInput.snapshotId faithfully.
// TODO(versioning): Apply SnippetInput.snapshotId once upstream enforcement exists.
/** Cloudflare's per-operation snippet provider for Fern content. */
export const cloudflareSnippets: SnippetProvider = createSnippetProvider(
  {
    cf: { label: 'cf CLI', syntax: 'bash', render: renderCf },
    curl: { label: 'curl', syntax: 'bash', render: renderCurl },
    typescript: { label: 'TypeScript', syntax: 'typescript', render: fromStainless },
    python: { label: 'Python', syntax: 'python', render: fromStainless },
    go: { label: 'Go', syntax: 'go', render: fromStainless },
    terraform: { label: 'Terraform', syntax: 'hcl', render: comingSoon },
  },
  CLOUDFLARE_TARGETS.map((target) => target.id),
);

/** Convenience for tests: run the provider and index snippets by target id. */
export function cloudflareSnippetsByTarget(input: SnippetInput): Map<string, string | null> {
  return new Map(cloudflareSnippets(input).map((snippet) => [snippet.targetId, snippet.code]));
}

//#endregion
