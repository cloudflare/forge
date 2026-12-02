import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCacheablePage } from './page-cache.ts';

const page = 'https://docs.example/api/zones/';

test('caches a rendered page served to GET and HEAD', () => {
  assert.equal(isCacheablePage(new Request(page), new Response('<html>')), true);
  assert.equal(isCacheablePage(new Request(page, { method: 'HEAD' }), new Response(null)), true);
});

test('leaves other methods uncached', () => {
  assert.equal(isCacheablePage(new Request(page, { method: 'POST' }), new Response('{}')), false);
});

test('leaves redirects and errors uncached', () => {
  for (const status of [301, 302, 404, 500]) {
    assert.equal(isCacheablePage(new Request(page), new Response(null, { status })), false, String(status));
  }
});

test("keeps a route's own Cache-Control", () => {
  const response = new Response('png', { headers: { 'Cache-Control': 'public, max-age=300' } });
  assert.equal(isCacheablePage(new Request(page), response), false);
});

test('leaves a response that sets a cookie uncached', () => {
  const response = new Response('<html>', { headers: { 'Set-Cookie': 'a=b' } });
  assert.equal(isCacheablePage(new Request(page), response), false);
});
