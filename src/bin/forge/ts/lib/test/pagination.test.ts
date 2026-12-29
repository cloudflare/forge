import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { cursor, offset } from '../src/pagination.js';
import { type Operation, type Pagination, Transport } from '../src/transport.js';

// Returns a fetch that answers with JSON bodies in turn, and the query
// strings it was called with.
function fake(...bodies: unknown[]): { fetch: typeof fetch; searches: string[] } {
  const searches: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    assert.ok(input instanceof URL, 'fetch is called with a URL');
    searches.push(input.search);
    assert.ok(bodies.length > 0, `unexpected request to ${input.href}`);
    return new Response(JSON.stringify(bodies.shift()), { headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fetcher as typeof fetch, searches };
}

function operation(pagination: Pagination): Operation {
  return {
    method: 'GET',
    route: '/items',
    query: { pageToken: 'page_token', page: 'page', start: 'start', limit: 'limit' },
    response: null,
    pagination,
  };
}

async function collect(fetcher: typeof fetch, pagination: Pagination, request: object): Promise<unknown[]> {
  const transport = new Transport({ token: 'secret', baseUrl: 'https://api.test', fetch: fetcher });
  const out: unknown[] = [];
  for await (const item of transport.paginate<unknown, unknown>(operation(pagination), request, undefined)) {
    out.push(item);
  }
  return out;
}

describe('cursor', () => {
  const pagination = cursor('pageToken', ['result'], ['resultInfo', 'nextPageToken']);

  test('follows the next cursor until it is empty', async () => {
    const { fetch, searches } = fake(
      { result: [1, 2], resultInfo: { nextPageToken: 'b' } },
      { result: [3], resultInfo: { nextPageToken: 'c' } },
      { result: [4], resultInfo: { nextPageToken: '' } },
    );
    assert.deepEqual(await collect(fetch, pagination, {}), [1, 2, 3, 4]);
    assert.deepEqual(searches, ['', '?page_token=b', '?page_token=c']);
  });

  test('stops when the next cursor is missing or null', async () => {
    const missing = fake({ result: [1] });
    assert.deepEqual(await collect(missing.fetch, pagination, {}), [1]);
    const nulled = fake({ result: [1], resultInfo: { nextPageToken: null } });
    assert.deepEqual(await collect(nulled.fetch, pagination, {}), [1]);
  });

  test('yields nothing from a page whose items are not an array', async () => {
    const { fetch } = fake({ result: { id: 1 } });
    assert.deepEqual(await collect(fetch, pagination, {}), []);
  });
});

describe('offset', () => {
  test('numbers pages from 1 and stops at an empty page', async () => {
    const { fetch, searches } = fake({ result: [1, 2] }, { result: [3] }, { result: [] });
    assert.deepEqual(await collect(fetch, offset('page', ['result']), {}), [1, 2, 3]);
    assert.deepEqual(searches, ['', '?page=2', '?page=3']);
  });

  test('continues from the page the request asks for', async () => {
    const { fetch, searches } = fake({ result: [5] }, { result: [] });
    assert.deepEqual(await collect(fetch, offset('page', ['result']), { page: 4 }), [5]);
    assert.deepEqual(searches, ['?page=4', '?page=5']);
  });

  test('moves an offset that counts items by the items on each page', async () => {
    const { fetch, searches } = fake({ result: [1, 2] }, { result: [3] }, { result: [] });
    const pagination = offset('start', ['result'], { counts: true });
    assert.deepEqual(await collect(fetch, pagination, { limit: 2 }), [1, 2, 3]);
    assert.deepEqual(searches, ['?limit=2', '?start=2&limit=2', '?start=3&limit=2']);
  });

  test('stops when the response says there is no next page', async () => {
    const { fetch, searches } = fake(
      { result: [1], info: { hasMore: true } },
      { result: [2], info: { hasMore: false } },
    );
    const pagination = offset('page', ['result'], { more: ['info', 'hasMore'] });
    assert.deepEqual(await collect(fetch, pagination, {}), [1, 2]);
    assert.deepEqual(searches, ['', '?page=2']);
  });
});
