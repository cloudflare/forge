import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgeOpenApiSource, forgeOpenApiUrl } from './openapi-source.ts';

test('uses openapi.json on the api-schemas main branch by default', () => {
  assert.equal(
    forgeOpenApiUrl(undefined).href,
    'https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json',
  );
  assert.equal(forgeOpenApiUrl(' ').href, 'https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json');
});

test('uses an exact api-schemas commit when pinned', () => {
  assert.equal(
    forgeOpenApiUrl('8c827d1b18fec9aa686debf894580f0b302f6f94').href,
    'https://raw.githubusercontent.com/cloudflare/api-schemas/8c827d1b18fec9aa686debf894580f0b302f6f94/openapi.json',
  );
});

test('reads the api-schemas spec as a URL source, or a local spec file instead', () => {
  assert.deepEqual(forgeOpenApiSource(undefined, 'abc'), {
    sources: {
      forge: { url: 'https://raw.githubusercontent.com/cloudflare/api-schemas/abc/openapi.json' },
    },
    spec: { source: 'forge' },
  });
  assert.deepEqual(forgeOpenApiSource('cached/openapi.json', 'abc'), {
    spec: 'cached/openapi.json',
  });
});
