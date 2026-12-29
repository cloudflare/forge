import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildFernContent,
  defineFernExtension,
  defineFernManifest,
  type FernContentProjectData,
  type FernManifestProvider,
  type FernSourceOperation,
} from 'astro-fern';
import { forgeExtension, hasRemovedForgeOperationFields } from 'fern-forge';
import {
  CLOUDFLARE_RESPONSE_PAYLOAD_KEY,
  CLOUDFLARE_TARGETS,
  cloudflareFormatIdentifier,
  cloudflareOperationRoutingPreference,
  cloudflareSnippets,
} from './cloudflare.ts';
import {
  addMissingSdkNames,
  addZoneSamples,
  mergedOperationSnippets,
  nameMergedOperations,
  prepareForgeApi,
  TERRAFORM_EXTENSION,
  tokenPermissions,
  unifyTagSpellings,
  withOperationAliases,
} from './forge-api.ts';
import { TERRAFORM_EXTENSION_NAME, terraformOperationDataSchema } from './terraform.ts';

const SNAPSHOT = '2027-04-01.air';

function operation(id: string, group: string[], method: string, extra: Record<string, unknown> = {}) {
  return {
    operationId: id,
    summary: id,
    tags: [group[0]!],
    'x-fern-sdk-group-name': group,
    'x-fern-sdk-method-name': method,
    responses: {
      '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } },
      '4XX': {
        description: 'error',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: { success: { type: 'boolean', enum: [false] } },
              required: ['success'],
            },
          },
        },
      },
    },
    ...extra,
  };
}

const spec: Record<string, unknown> = {
  openapi: '3.1.0',
  info: { title: 'Fixture', description: 'Fixture API.' },
  components: {
    responses: {
      NotFound: {
        description: 'missing',
        content: {
          'application/json': {
            schema: { type: 'object', properties: { code: { type: 'integer' } }, required: ['code'] },
          },
        },
      },
    },
  },
  paths: {
    '/alpha/items': {
      get: operation('alpha.items.list', ['alpha', 'items'], 'list'),
      post: operation('alpha.items.create', ['alpha', 'items'], 'create', {
        deprecated: false,
        'x-fern-availability': 'deprecated',
      }),
    },
    '/alpha/items/{id}': {
      get: operation('alpha.items.get', ['alpha', 'items'], 'get', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { id: { type: 'string' }, secret: { type: 'string', writeOnly: true } },
                  required: ['id', 'secret'],
                },
              },
            },
          },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': {
            description: 'conflict',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { code: { type: 'integer' } } },
                examples: { taken: { value: { code: 409 } } },
              },
            },
          },
        },
        'x-forge-aliases': [
          { 'x-forge-group-name': ['legacy', 'items'], 'x-forge-method-name': 'get' },
          { 'x-forge-group-name': ['alpha', 'legacy-items'], 'x-forge-method-name': 'get' },
        ],
      }),
      delete: operation('alpha.items.delete', ['alpha', 'items'], 'delete', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        'x-forge-require-confirmation': 'This deletes the item.',
      }),
    },
    '/alpha/items/{id}/notes': {
      get: operation('alpha.items.notes.list', ['alpha', 'items', 'notes'], 'list', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      }),
    },
    '/alpha/settings': {
      get: operation('alpha.settings.get', ['alpha', 'settings'], 'get', {
        description: 'Reads the settings.',
        'x-api-token-group': ['Settings_Read', 'Access: Organizations, Identity Providers, and Groups Write'],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { type: 'object' }, example: { ok: true } } },
          },
        },
      }),
      put: operation('alpha.settings.update', ['alpha', 'settings'], 'update'),
      patch: operation('alpha.settings.edit', ['alpha', 'settings'], 'update'),
    },
    '/alpha/retired': {
      get: operation('alpha.retired.list', ['alpha', 'retired'], 'list', { 'x-forge-sunset': '2026-01-01' }),
    },
    '/alpha/anonymous': { get: { summary: 'No id', tags: ['alpha'], responses: { '200': { description: 'ok' } } } },
    '/alpha/misc': {
      get: {
        operationId: 'alpha.misc',
        summary: 'Unplaced',
        tags: ['alpha'],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/beta/items': {
      get: operation('beta.items.list', ['beta', 'items'], 'list'),
      post: operation('beta.items.create', ['beta', 'items'], 'create'),
    },
    '/beta/items/{id}': {
      get: operation('beta.items.get', ['beta', 'items'], 'get', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      }),
    },
    '/beta/items/export': { get: operation('beta.items.export', ['beta', 'items'], 'export') },
    '/beta/zones': {
      get: operation('beta.zones.list', ['beta', 'zones'], 'list'),
      post: operation('beta.zones.create', ['beta', 'zones'], 'create'),
    },
    '/beta/zones/{id}': {
      get: operation('beta.zones.get', ['beta', 'zones'], 'get', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      }),
      put: operation('beta.zones.update', ['beta', 'zones'], 'update', {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      }),
    },
    '/tags/keys': { get: operation('tags.keys.list', ['tags', 'keys'], 'list') },
    '/tags/values': { get: operation('tags.values.list', ['tags', 'values'], 'list') },
  },
};

const terraform = defineFernExtension({
  name: TERRAFORM_EXTENSION_NAME,
  schema: terraformOperationDataSchema,
  prepare: () => undefined,
  operation: ({ path, method }) =>
    path === '/beta/zones' && method === 'post'
      ? {
          data: {
            declarations: [
              {
                kind: 'resource',
                name: 'cloudflare_zone',
                example: 'resource "cloudflare_zone" "x" {}',
                importExample: "$ terraform import cloudflare_zone.x '<zone_id>'",
                roles: ['create'],
                required: [],
                optional: [],
                computed: [],
              },
              {
                kind: 'data-source',
                name: 'cloudflare_zone',
                example: 'data "cloudflare_zone" "x" {}',
                roles: ['read'],
                required: [],
                optional: [],
                computed: [],
              },
              {
                kind: 'resource',
                name: 'cloudflare_zone_setting',
                importExample:
                  "# One setting at a time.\n$ terraform import cloudflare_zone_setting.x '<zone_id>/<setting_id>'",
                roles: ['update'],
                required: [],
                optional: [],
                computed: [],
              },
            ],
          },
        }
      : undefined,
});

const manifest: FernManifestProvider = (_openapi, { discoverProducts }) =>
  defineFernManifest({ targets: CLOUDFLARE_TARGETS, products: discoverProducts() });

function prepare(source: Record<string, unknown> = spec, sdkSnippets?: Map<string, Record<string, string>>) {
  const data = buildFernContent({
    source: { kind: 'snapshots', snapshots: [{ id: SNAPSHOT, source: source as never, default: true }] },
    manifest,
    responsePayloadKey: CLOUDFLARE_RESPONSE_PAYLOAD_KEY,
    formatIdentifier: cloudflareFormatIdentifier,
    operationRoutingPreference: cloudflareOperationRoutingPreference,
    isOperationHidden: hasRemovedForgeOperationFields,
    includeIgnoredOperations: true,
    snippets: cloudflareSnippets,
    extensions: [forgeExtension(), terraform],
    onWarning: () => {},
  });
  return { ...prepareForgeApi(source, data, SNAPSHOT, sdkSnippets), data };
}

const ops = (doc: Record<string, unknown>) =>
  Object.entries(doc.paths as Record<string, Record<string, { operationId?: string }>>).flatMap(([, item]) =>
    Object.values(item).map((op) => op.operationId),
  );

/** A hand-built astro-fern entry for the cases `buildFernContent` never produces. */
function entry(
  id: string,
  product: string,
  slug: string,
  operation: Record<string, unknown> = {},
  resourcePath: { id: string; slug: string }[] = [],
): FernSourceOperation {
  return {
    id: `${product}:${id}`,
    snapshotId: SNAPSHOT,
    product: { id: product, slug: product, title: product, description: '' },
    section: { id: product, tag: product, title: product },
    operation: {
      operationId: id,
      slug,
      placement: {
        projectionId: 'primary',
        method: 'list',
        resourcePath: resourcePath.map((s) => ({ ...s, title: s.slug })),
      },
      ...operation,
    } as never,
    snippets: [],
  };
}

function prepareEntries(...entries: FernSourceOperation[]) {
  const products = [...new Set(entries.map((e) => e.product.id))].map((id) => ({
    id,
    slug: id,
    title: id,
    description: '',
    snapshots: [],
  }));
  const data = { catalog: { products }, operations: entries } as unknown as FernContentProjectData;
  return prepareForgeApi({ paths: {} }, data, SNAPSHOT);
}

test('an operation without an operationId gets its page, and the spec gets the id astro-fern derives from its SDK address', () => {
  const source = structuredClone(spec);
  const { operationId: _operationId, ...apps } = operation('alpha.apps.list', ['alpha', 'apps'], 'list');
  (source.paths as Record<string, unknown>)['/{account_or_zone}/{account_or_zone_id}/alpha/apps'] = { get: apps };
  const { document, operations } = prepare(source);
  assert.equal(operations['alpha.apps.list'], 'alpha/apps/methods/list');
  const paths = document.paths as Record<string, Record<string, { operationId?: string }>>;
  assert.equal(paths['/{account_or_zone}/{account_or_zone_id}/alpha/apps']?.get?.operationId, 'alpha.apps.list');
});

test('a derived id in a product Nimbus keeps is renamed as the product slug is; a written one stays', () => {
  const source = structuredClone(spec);
  const { operationId: _operationId, ...resources } = operation('tags.resources.list', ['tags', 'resources'], 'list');
  (source.paths as Record<string, unknown>)['/{account_or_zone}/{account_or_zone_id}/tags'] = { get: resources };
  const { document, operations } = prepare(source);
  assert.equal(operations['tagging.resources.list'], 'tagging/resources/methods/list');
  assert.equal(operations['tags.resources.list'], undefined);
  // The spec's own id is the author's, so Nimbus reports it instead.
  assert.equal(operations['tags.keys.list'], 'tagging/keys/methods/list');
  const paths = document.paths as Record<string, Record<string, { operationId?: string }>>;
  assert.equal(paths['/{account_or_zone}/{account_or_zone_id}/tags']?.get?.operationId, 'tagging.resources.list');
  // A command calling it links to its page under the renamed id.
  assert.equal(
    prepare(source).operationPages['GET /{account_or_zone}/{account_or_zone_id}/tags'],
    '/tagging/resources/methods/list/',
  );
});

test('maps each operation to its page', () => {
  const { operationPages } = prepare();
  assert.equal(operationPages['GET /alpha/items/{id}/notes'], '/alpha/items/notes/methods/list/');
  assert.equal(operationPages['GET /tags/keys'], '/tagging/keys/methods/list/');
});

test('keeps exactly the operations astro-fern gives a primary page, keyed by operationId', () => {
  const { document, operations, data } = prepare();
  const kept = ops(document).sort();
  assert.deepEqual(kept, Object.keys(operations).sort());
  assert.deepEqual(
    kept,
    data.operations
      .filter((entry) => (entry.operation.placement?.projectionId ?? 'primary') === 'primary')
      .map((entry) => entry.operation.operationId)
      .sort(),
  );
  assert.ok(!kept.includes('alpha.retired.list'), 'hidden operation');
  assert.equal((document.paths as Record<string, unknown>)['/alpha/retired'], undefined);
  assert.equal((document.paths as Record<string, unknown>)['/alpha/anonymous'], undefined, 'operation without an id');
  assert.equal((document.paths as Record<string, unknown>)['/alpha/misc'], undefined, 'operation without an SDK group');
  assert.ok(kept.includes('alpha.settings.get'));
  assert.ok(
    !kept.includes('alpha.settings.update') && !kept.includes('alpha.settings.edit'),
    'astro-fern drops both of a colliding pair the routing preference cannot split',
  );
});

test("routes are today's URLs, with moved product slugs", () => {
  const { operations, redirects } = prepare();
  assert.equal(operations['alpha.items.notes.list'], 'alpha/items/notes/methods/list');
  assert.equal(operations['beta.zones.update'], 'beta/zones/methods/update');
  assert.equal(operations['tags.keys.list'], 'tagging/keys/methods/list');
  assert.equal(redirects['/tags/keys/methods/list/'], '/tagging/keys/methods/list/');
});

test('every operation carries its route in the spec, as x-nimbus-route', () => {
  const { document, operations } = prepare();
  const routes = Object.values(document.paths as Record<string, Record<string, Record<string, unknown>>>).flatMap(
    (item) => Object.values(item).map((op) => [op.operationId, op['x-nimbus-route']]),
  );
  assert.ok(routes.length > 0);
  assert.deepEqual(Object.fromEntries(routes), operations);
});

test('alias projections redirect to the primary page, in and outside its product', () => {
  const { operations, redirects, document } = prepare();
  assert.equal(operations['alpha.items.get'], 'alpha/items/methods/get');
  assert.equal(operations['legacy.items.get'], undefined);
  assert.equal(redirects['/legacy/items/methods/get/'], '/alpha/items/methods/get/');
  assert.equal(redirects['/alpha/legacy-items/methods/get/'], '/alpha/items/methods/get/');
  assert.equal(redirects['/alpha/legacy-items/'], '/alpha/items/');
  assert.ok(!(document.tags as { name: string }[]).some((tag) => tag.name === 'alpha-legacy-items'));
});

test('tags nest product → resource and resources with one name stay apart by product', () => {
  const { document } = prepare();
  const tags = document.tags as { name: string; parent?: string; 'x-displayName': string }[];
  const byName = new Map(tags.map((tag) => [tag.name, tag]));
  assert.equal(byName.get('alpha')?.parent, undefined);
  assert.equal(byName.get('alpha-items')?.parent, 'alpha');
  assert.equal(byName.get('alpha-items-notes')?.parent, 'alpha-items');
  assert.equal(byName.get('beta-items')?.parent, 'beta');
  assert.equal(byName.get('alpha-items')?.['x-displayName'], 'Items');
  const paths = document.paths as Record<string, Record<string, { tags: string[] }>>;
  assert.deepEqual(paths['/alpha/items/{id}/notes']!.get!.tags, ['alpha-items-notes']);
  assert.deepEqual(paths['/beta/items']!.get!.tags, ['beta-items']);
});

test("landing pages are Nimbus's section pages; section ids and moved products redirect", () => {
  const { redirects, document } = prepare();
  assert.equal(redirects['/alpha/'], undefined);
  assert.equal(redirects['/alpha/items/'], undefined);
  assert.equal(redirects['/alpha/items/notes/'], undefined);
  assert.equal(redirects['/tags/'], '/tagging/');
  assert.equal(redirects['/tags/keys/'], '/tagging/keys/');
  const tags = document.tags as { name: string; 'x-nimbus-route'?: string }[];
  assert.deepEqual(
    tags.filter((tag) => tag['x-nimbus-route']).map((tag) => [tag.name, tag['x-nimbus-route']]),
    [['tags', 'tagging']],
    'a moved product sets its section segment on its tag',
  );
  const unplaced = prepareEntries(entry('a.misc', 'a', 'misc/methods/list', { placement: undefined }));
  assert.equal(unplaced.redirects['/a/sections/a/'], '/a/');
  assert.equal(unplaced.operations['a.misc'], 'a/misc/methods/list');
});

test('an alias path that is also a real section keeps the real page', () => {
  const items = [{ id: 'items', slug: 'items' }];
  const alias = { projectionId: 'alias', method: 'list', resourcePath: items.map((s) => ({ ...s, title: s.slug })) };
  const { redirects } = prepareEntries(
    entry('a.items.list', 'a', 'items/methods/list', {}, items),
    entry('b.items.get', 'b', 'items/methods/get', {}, items),
    entry('a.items.list', 'b', 'items/methods/list', { placement: alias }),
  );
  assert.equal(redirects['/b/items/methods/list/'], '/a/items/methods/list/');
  assert.equal(redirects['/b/'], undefined);
  assert.equal(redirects['/b/items/'], undefined);
});

test('curl samples use the operation security override and inherit token support', () => {
  const members = '/organizations/{organization_id}/members';
  const { document } = prepare({
    ...spec,
    security: [{ api_token: [] }, { api_email: [], api_key: [] }],
    paths: {
      [members]: {
        get: operation('organizations.members.list', ['organizations', 'members'], 'list', {
          security: [{ api_email: [], api_key: [] }],
        }),
      },
      '/zones': { get: operation('zones.list', ['zones'], 'list') },
    },
  });
  const paths = document.paths as Record<string, { get: { 'x-codeSamples': { lang: string; source: string }[] } }>;
  const curl = (path: string) =>
    paths[path]?.get['x-codeSamples'].find((sample) => sample.lang === 'curl')?.source ?? '';
  const memberSample = curl(members);
  assert.ok(
    memberSample.startsWith('curl https://api.cloudflare.com/client/v4/organizations/$ORGANIZATION_ID/members'),
  );
  assert.ok(memberSample.includes('-H "X-Auth-Email: $CLOUDFLARE_EMAIL"'));
  assert.ok(memberSample.includes('-H "X-Auth-Key: $CLOUDFLARE_API_KEY"'));
  assert.doesNotMatch(memberSample, /Authorization:/);
  assert.ok(curl('/zones').includes('-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"'));
});

test('curl samples inherit Global API key security and respect explicit overrides', () => {
  const header = (name: string) => ({ in: 'header', name, required: true, schema: { type: 'string' } });
  const route = (name: string, options = {}) => ({ get: operation(name + '.list', [name], 'list', options) });
  const { document } = prepare({
    ...spec,
    security: [{ api_email: [], api_key: [] }],
    paths: {
      '/inherited': route('inherited'),
      '/public': route('public', { security: [] }),
      '/custom': route('custom', {
        security: [{}, { api_token: [] }],
        parameters: [header('Authorization'), header('X-Auth-Key'), header('Content-Type')],
      }),
      '/service': route('service', {
        security: [{ user_service_key: [] }],
        parameters: [header('X-Auth-User-Service-Key')],
      }),
    },
  });
  const paths = document.paths as Record<string, { get: { 'x-codeSamples': { lang: string; source: string }[] } }>;
  const curl = (path: string) => {
    const source = paths[path]?.get['x-codeSamples'].find((sample) => sample.lang === 'curl')?.source;
    assert.ok(source);
    return source;
  };
  assert.match(curl('/inherited'), /X-Auth-Email:/);
  assert.match(curl('/inherited'), /X-Auth-Key:/);
  assert.doesNotMatch(curl('/public'), /-H /);
  assert.ok(curl('/custom').includes('Authorization: $AUTHORIZATION'));
  assert.ok(curl('/custom').includes('X-Auth-Key: $X_AUTH_KEY'));
  assert.doesNotMatch(curl('/custom'), /Content-Type|Bearer/);
  const service = curl('/service');
  assert.ok(service.includes('X-Auth-User-Service-Key: $CLOUDFLARE_USER_SERVICE_KEY'));
  assert.equal(service.match(/-H /g)?.length, 1);
});

test('the SDK samples are the Stainless snippets of their operation, and an SDK without one is left out', () => {
  const { document } = prepare(
    spec,
    new Map([['beta.zones.list', { typescript: 'client.zones.list();', go: 'client.Zones.List()' }]]),
  );
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  const sdk = (op: Record<string, unknown>) =>
    (op['x-codeSamples'] as { lang: string; source: string }[])
      .filter((sample) => ['typescript', 'python', 'go'].includes(sample.lang))
      .map((sample) => sample.source);
  assert.deepEqual(sdk(paths['/beta/zones']!.get!), ['client.zones.list();', 'client.Zones.List()']);
  assert.deepEqual(sdk(paths['/beta/zones']!.post!), []);
});

test('an operation marked x-fern-ignore gets a page, its SDK snippets and curl, and no cf command', () => {
  const source = structuredClone(spec) as { paths: Record<string, Record<string, unknown>> };
  source.paths['/beta/zones/{id}/archive'] = {
    post: operation('beta.zones.archive', ['beta', 'zones'], 'archive', {
      'x-fern-ignore': true,
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    }),
  };
  const { document, operations } = prepare(
    source,
    new Map([['beta.zones.archive', { python: 'client.zones.archive(id)' }]]),
  );
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  const archive = paths['/beta/zones/{id}/archive']!.post!;
  assert.ok(operations['beta.zones.archive'], 'the operation has a page');
  assert.deepEqual(
    (archive['x-codeSamples'] as { lang: string }[]).map((sample) => sample.lang),
    ['curl', 'python'],
  );
});

test('a tag the spec spells two ways for one section is given one spelling, and nothing else changes', () => {
  const source = {
    paths: {
      '/a': { get: { tags: ['brand_protection'] }, post: { tags: ['Brand Protection'] }, parameters: [] },
      '/b': { get: { tags: ['Other'] } },
      '/c': { get: {} },
    },
  };
  const unified = unifyTagSpellings(source) as typeof source;
  assert.deepEqual(unified.paths['/a'].get.tags, ['Brand Protection']);
  assert.deepEqual(unified.paths['/a'].post.tags, ['Brand Protection']);
  assert.equal(unified.paths['/b'].get, source.paths['/b'].get);
  assert.equal(unified.paths['/c'].get, source.paths['/c'].get);
  assert.deepEqual(source.paths['/a'].get.tags, ['brand_protection']);
});

test('an operation the spec leaves unnamed gets its SDK names, each filled separately; a stale entry warns', () => {
  const get = { operationId: 'nel-settings-get', tags: ['NEL Settings'] };
  const half = { operationId: 'nel-settings-edit', 'x-fern-sdk-group-name': 'nel' };
  const named = { operationId: 'fonts-get', 'x-fern-sdk-group-name': 'zones.fonts', 'x-fern-sdk-method-name': 'get' };
  const source = {
    paths: {
      '/zones/{zone_id}/settings/nel': { get, patch: half },
      '/zones/{zone_id}/settings/fonts': { get: named },
    },
  };
  const warnings: string[] = [];
  const result = addMissingSdkNames(
    source,
    {
      'GET /zones/{zone_id}/settings/nel': { group: 'zones.nel', method: 'get' },
      'PATCH /zones/{zone_id}/settings/nel': { group: 'zones.nel', method: 'edit' },
      'GET /zones/{zone_id}/settings/fonts': { group: 'zones.other', method: 'get' },
      'PATCH /zones/{zone_id}/settings/gone': { group: 'zones.gone', method: 'edit' },
    },
    (message) => warnings.push(message),
  ) as typeof source;
  assert.deepEqual(result.paths['/zones/{zone_id}/settings/nel'].get, {
    ...get,
    'x-fern-sdk-group-name': 'zones.nel',
    'x-fern-sdk-method-name': 'get',
  });
  assert.deepEqual(
    result.paths['/zones/{zone_id}/settings/nel'].patch,
    { ...half, 'x-fern-sdk-method-name': 'edit' },
    'a name the spec gives is kept, and the missing one is filled without a warning',
  );
  assert.equal(result.paths['/zones/{zone_id}/settings/fonts'].get, named);
  assert.deepEqual(warnings, [
    'GET /zones/{zone_id}/settings/fonts: the spec now gives SDK names; remove its entry from MISSING_SDK_NAMES',
    'PATCH /zones/{zone_id}/settings/gone: no operation at this method and path after merging account-or-zone operations; fix or remove its entry in MISSING_SDK_NAMES',
  ]);
  assert.equal(get.tags.length, 1, 'the source is not changed');
  assert.equal('x-fern-sdk-group-name' in get, false);
});

test('a merged account-or-zone operation gets its old names and tags, and its request is untouched', () => {
  const list = {
    summary: 'List account or zone rulesets',
    tags: [],
    parameters: [{ name: 'account_or_zone', in: 'path', required: true, schema: { enum: ['accounts', 'zones'] } }],
  };
  const named = { operationId: 'listOwnRulesets', tags: [], parameters: [] };
  const source = {
    paths: {
      '/{account_or_zone}/{account_or_zone_id}/rulesets': { get: list, post: named },
      '/zones/{zone_id}': { get: { tags: ['Zones'] } },
    },
  };
  const names = {
    'GET /{account_or_zone}/{account_or_zone_id}/rulesets': {
      operationId: 'listAccountRulesets',
      group: 'rulesets',
      method: 'list',
      tags: ['Account Rulesets'],
      aliases: ['listZoneRulesets'],
    },
    'POST /{account_or_zone}/{account_or_zone_id}/rulesets': {
      operationId: 'createAccountRuleset',
      group: 'rulesets',
      method: 'create',
      tags: ['Account Rulesets'],
    },
  };
  const result = nameMergedOperations(source, names) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  const get = result.paths['/{account_or_zone}/{account_or_zone_id}/rulesets']!.get!;
  assert.deepEqual(get, {
    ...list,
    operationId: 'listAccountRulesets',
    tags: ['Account Rulesets'],
    'x-fern-sdk-group-name': 'rulesets',
    'x-fern-sdk-method-name': 'list',
  });
  assert.equal(get.parameters, list.parameters, 'the request is the same object');
  assert.deepEqual(
    result.paths['/{account_or_zone}/{account_or_zone_id}/rulesets']!.post,
    { ...named, tags: ['Account Rulesets'], 'x-fern-sdk-group-name': 'rulesets', 'x-fern-sdk-method-name': 'create' },
    'an id the spec gives wins; the names it lacks are filled',
  );
  assert.equal(result.paths['/zones/{zone_id}']!.get, source.paths['/zones/{zone_id}'].get);
  assert.deepEqual(list.tags, [], 'the source is not changed');

  const pages = { 'GET /{account_or_zone}/{account_or_zone_id}/rulesets': '/rulesets/methods/list/' };
  assert.deepEqual(
    withOperationAliases(
      { listAccountRulesets: 'rulesets/methods/list', listZoneRulesets: 'other/page' },
      pages,
      names,
    ),
    { listAccountRulesets: 'rulesets/methods/list', listZoneRulesets: 'other/page' },
    'an alias never replaces a real page',
  );
  assert.deepEqual(
    withOperationAliases({ renamedBySpec: 'rulesets/methods/list' }, pages, names),
    {
      renamedBySpec: 'rulesets/methods/list',
      listAccountRulesets: 'rulesets/methods/list',
      listZoneRulesets: 'rulesets/methods/list',
    },
    'old ids follow the endpoint, whatever the spec now calls it',
  );
});

test('a placeholder id counts as none, and the account and zone operations a merged one replaced are dropped', () => {
  const names = {
    'GET /{account_or_zone}/{account_or_zone_id}/rulesets': {
      operationId: 'listAccountRulesets',
      group: 'rulesets',
      method: 'list',
      tags: ['Account Rulesets'],
      aliases: ['listZoneRulesets'],
    },
  };
  const replaced = { operationId: 'listAccountRulesets', 'x-fern-ignore': true, 'x-forge-skip': true };
  const source = {
    paths: {
      '/{account_or_zone}/{account_or_zone_id}/rulesets': {
        get: { operationId: 'generated:get:/account_or_zone/account_or_zone_id/rulesets', tags: [] },
      },
      '/accounts/{account_id}/rulesets': { get: replaced, post: { operationId: 'createAccountRuleset' } },
      '/zones/{zone_id}/rulesets': { parameters: [], get: { ...replaced, operationId: 'listZoneRulesets' } },
      '/zones/{zone_id}/other': { get: { operationId: 'generated:get:/zones/zone_id/other' } },
      '/zones/{zone_id}/empty': { parameters: [] },
    },
  };
  const result = nameMergedOperations(source, names) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  assert.deepEqual(result.paths['/{account_or_zone}/{account_or_zone_id}/rulesets']!.get, {
    operationId: 'listAccountRulesets',
    tags: ['Account Rulesets'],
    'x-fern-sdk-group-name': 'rulesets',
    'x-fern-sdk-method-name': 'list',
  });
  assert.deepEqual(result.paths['/accounts/{account_id}/rulesets'], { post: { operationId: 'createAccountRuleset' } });
  assert.equal(result.paths['/zones/{zone_id}/rulesets'], undefined, 'a path left with no operations is removed');
  assert.deepEqual(result.paths['/zones/{zone_id}/other']!.get, {}, 'a placeholder id is removed everywhere');
  assert.deepEqual(result.paths['/zones/{zone_id}/empty'], { parameters: [] });

  const unmerged = nameMergedOperations({ paths: { '/accounts/{account_id}/rulesets': { get: replaced } } }, names) as {
    paths: Record<string, Record<string, unknown>>;
  };
  assert.equal(
    unmerged.paths['/accounts/{account_id}/rulesets']!.get,
    replaced,
    'an operation is only dropped when its merged operation is in the spec',
  );
});

test('names the spec gives are kept field by field, and an id the spec uses elsewhere is not taken', () => {
  const names = {
    'GET /{account_or_zone}/{account_or_zone_id}/rulesets': {
      operationId: 'listAccountRulesets',
      group: 'rulesets',
      method: 'list',
      tags: ['Account Rulesets'],
    },
    'POST /{account_or_zone}/{account_or_zone_id}/rulesets': {
      operationId: 'taken',
      group: 'rulesets',
      method: 'create',
      tags: ['Account Rulesets'],
    },
  };
  const source = {
    paths: {
      '/{account_or_zone}/{account_or_zone_id}/rulesets': {
        get: { tags: ['Rulesets'], 'x-fern-sdk-method-name': 'list-all' },
        post: { tags: [] },
      },
      '/elsewhere': { get: { operationId: 'taken' } },
    },
  };
  const warnings: string[] = [];
  const result = nameMergedOperations(source, names, (message) => warnings.push(message)) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  assert.deepEqual(result.paths['/{account_or_zone}/{account_or_zone_id}/rulesets']!.get, {
    operationId: 'listAccountRulesets',
    tags: ['Rulesets'],
    'x-fern-sdk-group-name': 'rulesets',
    'x-fern-sdk-method-name': 'list-all',
  });
  assert.equal(
    result.paths['/{account_or_zone}/{account_or_zone_id}/rulesets']!.post,
    source.paths['/{account_or_zone}/{account_or_zone_id}/rulesets'].post,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /"taken"/);
});

test('a merged operation takes its old snippets by endpoint, and shows the zone sample beside the account one', () => {
  const names = {
    'GET /{account_or_zone}/{account_or_zone_id}/dns_settings': {
      operationId: 'dnsSettingsForAnAccountListDnsSettings',
      group: 'dns.settings.account',
      method: 'get',
      tags: [],
      aliases: ['dnsSettingsForAZoneListDnsSettings'],
    },
  };
  const snippets = new Map([
    ['dnsSettingsForAnAccountListDnsSettings', { python: 'client.dns.settings.account.get(account_id=…)', go: 'same' }],
    ['dnsSettingsForAZoneListDnsSettings', { python: 'client.dns.settings.zone.get(zone_id=…)', go: 'same' }],
  ]);
  const document = {
    paths: {
      '/{account_or_zone}/{account_or_zone_id}/dns_settings': {
        get: {
          operationId: 'renamedBySpec',
          'x-codeSamples': [
            { lang: 'curl', label: 'curl', source: 'curl …' },
            { lang: 'python', label: 'Python', source: 'client.dns.settings.account.get(account_id=…)' },
            { lang: 'go', label: 'Go', source: 'same' },
          ],
        },
      },
    },
  };
  assert.deepEqual(mergedOperationSnippets(snippets, document, names).get('renamedBySpec'), {
    python: 'client.dns.settings.account.get(account_id=…)',
    go: 'same',
  });
  const result = addZoneSamples(document, snippets, names) as typeof document;
  assert.deepEqual(
    result.paths['/{account_or_zone}/{account_or_zone_id}/dns_settings'].get['x-codeSamples'].map((s) => [
      s.lang,
      s.label,
    ]),
    [
      ['curl', 'curl'],
      ['python', 'Python (account)'],
      ['python', 'Python (zone)'],
      ['go', 'Go'],
    ],
  );
});

test('every merged account-or-zone operation in the names file has a group, method, id and unique id', () => {
  const file = JSON.parse(readFileSync(new URL('./merged-operations.json', import.meta.url), 'utf8')) as {
    operations: Record<string, { operationId: string; group: unknown; method: string; aliases?: string[] }>;
  };
  const entries = Object.entries(file.operations);
  assert.equal(entries.length, 138);
  const ids = entries.flatMap(([, name]) => [name.operationId, ...(name.aliases ?? [])]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [key, name] of entries) {
    assert.match(key, /^(GET|PUT|POST|PATCH|DELETE) \/\{account_or_zone\}\/\{account_or_zone_id\}/, key);
    assert.ok(name.operationId && name.group && name.method, key);
  }
});

test('an operation with no sample at all leaves samples to Nimbus', () => {
  const source = structuredClone(spec) as { paths: Record<string, Record<string, unknown>> };
  source.paths['/beta/zones/{id}/logo'] = {
    put: operation('beta.zones.logo', ['beta', 'zones'], 'logo', {
      'x-fern-ignore': true,
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      requestBody: {
        content: { 'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string' } } } } },
      },
    }),
  };
  const { document } = prepare(source);
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  assert.equal(paths['/beta/zones/{id}/logo']!.put!['x-codeSamples'], undefined);
});

test('samples are only the targets an operation has, one Terraform sample joining every declaration example and its import command, and response examples left to Nimbus; Terraform data rides the extension', () => {
  const { document } = prepare();
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  const create = paths['/beta/zones']!.post!;
  const samples = create['x-codeSamples'] as { lang: string; label: string; source: string }[];
  assert.deepEqual(
    samples.map((sample) => [sample.lang, sample.label]),
    [
      ['curl', 'curl'],
      ['terraform', 'Terraform'],
    ],
  );
  assert.match(samples[0]!.source, /curl .*\/beta\/zones/s);
  assert.equal(
    samples.at(-1)!.source,
    [
      'resource "cloudflare_zone" "x" {}',
      "# Import an existing cloudflare_zone:\n# terraform import cloudflare_zone.x '<zone_id>'",
      'data "cloudflare_zone" "x" {}',
      '# No HCL example is available for cloudflare_zone_setting.',
      "# Import an existing cloudflare_zone_setting:\n# One setting at a time.\n# terraform import cloudflare_zone_setting.x '<zone_id>/<setting_id>'",
    ].join('\n\n'),
  );
  const extension = create[TERRAFORM_EXTENSION] as { declarations: unknown[] };
  assert.equal(extension.declarations.length, 3);
  const list = paths['/beta/zones']!.get!;
  const listSamples = list['x-codeSamples'] as { lang: string; source: string }[];
  assert.deepEqual(
    listSamples.map((sample) => sample.lang),
    ['curl'],
  );
  assert.equal(list[TERRAFORM_EXTENSION], undefined);
  // Nimbus makes a response's example from its schema when the spec has none, and shows authored ones.
  type Media = { example?: unknown; examples?: unknown };
  type Responses = Record<string, { content?: Record<string, Media> }>;
  const media = (responses: Responses, code: string) => responses[code]!.content!['application/json']!;
  assert.equal(media(list.responses as Responses, '200').example, undefined);
  assert.equal(media(paths['/alpha/items/{id}']!.get!.responses as Responses, '200').example, undefined);
  assert.deepEqual(media(paths['/alpha/settings']!.get!.responses as Responses, '200').example, { ok: true });
  const conflict = media(paths['/alpha/items/{id}']!.get!.responses as Responses, '409');
  assert.equal(conflict.example, undefined);
  assert.deepEqual(conflict.examples, { taken: { value: { code: 409 } } });
});

test('lifecycle methods get x-nimbus-order; others get none', () => {
  const { document } = prepare();
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  const order = (path: string, method: string) => paths[path]![method]!['x-nimbus-order'];
  assert.equal(order('/alpha/items', 'get'), 1);
  assert.equal(order('/alpha/items/{id}', 'get'), 2);
  assert.equal(order('/alpha/items', 'post'), 3);
  assert.equal(order('/beta/zones/{id}', 'put'), 4);
  assert.equal(order('/alpha/items/{id}', 'delete'), 6);
  assert.equal(order('/alpha/items/{id}/notes', 'get'), 1);
  assert.equal(order('/beta/items/export', 'get'), undefined);
});

test('availability deprecation becomes OAS deprecated; Forge notices stay', () => {
  const { document } = prepare();
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  assert.equal(paths['/alpha/items']!.post!.deprecated, true);
  assert.equal(paths['/alpha/items']!.post!['x-fern-availability'], 'deprecated');
  assert.equal(paths['/alpha/items/{id}']!.delete!['x-forge-require-confirmation'], 'This deletes the item.');
  assert.equal(paths['/alpha/items']!.get!.deprecated, undefined);
});

test('products list what the command pages need', () => {
  const { products } = prepare();
  assert.deepEqual(
    products.map((product) => product.slug),
    ['alpha', 'beta', 'tags'],
  );
  assert.equal(products[0]!.title, 'Alpha');
});

test('the source document is left untouched', () => {
  const before = JSON.stringify(spec);
  prepare();
  assert.equal(JSON.stringify(spec), before);
});

test('a product that exists only through aliases gets redirects, not pages', () => {
  const { document, products, redirects } = prepare();
  const tags = (document.tags as { name: string }[]).map((tag) => tag.name);
  assert.ok(!tags.includes('legacy'));
  assert.ok(!products.some((product) => product.slug === 'legacy'));
  assert.equal(redirects['/legacy/'], '/alpha/');
  assert.equal(redirects['/legacy/items/'], '/alpha/items/');
});

test('refuses data that would give two pages one URL or one tag two meanings', () => {
  const items = [{ id: 'items', slug: 'items' }];
  assert.throws(
    () => prepareEntries(entry('a.list', 'a', 'items/methods/list'), entry('a.list', 'a', 'items/methods/list')),
    /two primary placements/,
  );
  assert.throws(
    () =>
      prepareEntries(
        entry('a.list', 'a', 'items/methods/list', {}, items),
        entry('a.list-v2', 'a', 'items-v2/methods/list', {}, [{ id: 'items-v2', slug: 'items' }]),
      ),
    /produced by both/,
  );
  assert.throws(
    () => prepareEntries(entry('a.list', 'a', 'items/methods/list'), entry('a.index', 'a', 'items/methods/list')),
    /both route to/,
  );
  assert.throws(
    () =>
      prepareEntries(
        entry('a.get', 'a', 'items/methods/get', { placement: { projectionId: 'legacy', resourcePath: [] } }),
      ),
    /has no primary page/,
  );
  assert.throws(() => prepareEntries(entry('a.get', 'a', 'Items/methods/get')), /not lowercase kebab-case/);
});

test('the prepared spec is titled for the API home', () => {
  assert.equal((prepare().document.info as { title: string }).title, 'API Reference');
});

test("an operation's token permissions follow its description, any one of them enough", () => {
  const { document } = prepare();
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  assert.equal(
    paths['/alpha/settings']!.get!.description,
    'Reads the settings.\n\nAccepted token permissions (at least one required): `Settings_Read`, `Access: Organizations, Identity Providers, and Groups Write`.',
  );
  assert.deepEqual(paths['/alpha/settings']!.get!['x-api-token-group'], [
    'Settings_Read',
    'Access: Organizations, Identity Providers, and Groups Write',
  ]);
  assert.equal(paths['/alpha/items/{id}']!.get!.description, undefined);
});

test("an operation keeps its token permissions as names for its page's list", () => {
  assert.deepEqual(tokenPermissions([' Settings_Read ', 'Zone Read']), {
    names: ['Settings_Read', 'Zone Read'],
    sentence: 'Accepted token permissions (at least one required): `Settings_Read`, `Zone Read`.',
  });
  assert.equal(tokenPermissions([]), undefined);
  assert.equal(tokenPermissions(['Zone Read', '']), undefined);
});

test('a permission name holding backticks keeps one code span', () => {
  assert.equal(
    tokenPermissions(['Access``Read', '`Edit`'])?.sentence,
    'Accepted token permissions (at least one required): ``` Access``Read ```, `` `Edit` ``.',
  );
});
