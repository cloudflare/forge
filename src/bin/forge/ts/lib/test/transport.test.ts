import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { int64, object, instant } from '../src/codec.js';
import { ApiError } from '../src/error.js';
import { type BaseClientOptions, type Operation, type Pagination, Transport } from '../src/transport.js';

interface Call {
  url: URL;
  method: string | undefined;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

interface ClientOptions extends BaseClientOptions {
  account_id?: string;
}

// Returns a fetch that answers with responses in turn, and the calls it got.
function fake(...responses: (Response | (() => Response))[]): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(input instanceof URL, 'fetch is called with a URL');
    calls.push({
      url: input,
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body,
      signal: init?.signal,
    });
    const next = responses.shift();
    assert.ok(next !== undefined, `unexpected request to ${input.href}`);
    return typeof next === 'function' ? next() : next;
  };
  return { fetch: fetcher as typeof fetch, calls };
}

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function client(fetcher: typeof fetch, options: Partial<ClientOptions> = {}): Transport {
  const all: ClientOptions = {
    token: 'secret',
    baseUrl: 'https://api.test/v1',
    fetch: fetcher,
    ...options,
  };
  return new Transport(all);
}

const get: Operation = { method: 'GET', route: '/things', response: null };

// Sends a request that fails, and returns the error it rejects with.
async function failure(response: Response, errors?: Operation['errors']): Promise<ApiError> {
  const { fetch } = fake(response);
  const operation: Operation = { ...get };
  if (errors !== undefined) {
    operation.errors = errors;
  }
  // One response each: these tests are about the error, not about retrying.
  const error: unknown = await client(fetch, { maxRetries: 0 })
    .send(operation, undefined, undefined)
    .catch((e: unknown) => e);
  assert.ok(error instanceof ApiError, 'the call rejects with an ApiError');
  return error;
}

// Returns every item of an async iterable.
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) {
    out.push(item);
  }
  return out;
}

describe('Transport constructor', () => {
  test('requires a token', () => {
    for (const options of [{}, { token: '' }, { token: 1 }, undefined, null] as unknown as BaseClientOptions[]) {
      assert.throws(() => new Transport(options, 'https://api.test'), {
        name: 'TypeError',
        message: 'createClient: token is required',
      });
    }
  });

  test('requires a base URL', () => {
    for (const [options, fallback] of [
      [{ token: 't' }, undefined],
      [{ token: 't', baseUrl: '' }, undefined],
      [{ token: 't' }, ''],
    ] as const) {
      assert.throws(() => new Transport(options, fallback), {
        name: 'TypeError',
        message: 'createClient: baseUrl is required',
      });
    }
  });

  test('prefers the base URL of the options', async () => {
    const { fetch, calls } = fake(json({}), json({}));
    await new Transport({ token: 't', fetch }, 'https://default.test').send(get, undefined, undefined);
    await new Transport({ token: 't', fetch, baseUrl: 'https://custom.test' }, 'https://default.test').send(
      get,
      undefined,
      undefined,
    );
    assert.equal(calls[0]?.url.href, 'https://default.test/things');
    assert.equal(calls[1]?.url.href, 'https://custom.test/things');
  });

  test('drops trailing slashes of the base URL', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch, { baseUrl: 'https://api.test/v1//' }).send(get, undefined, undefined);
    assert.equal(calls[0]?.url.href, 'https://api.test/v1/things');
  });

  test('uses the global fetch by default', async (t) => {
    const { fetch, calls } = fake(json({ ok: true }));
    t.mock.method(globalThis, 'fetch', fetch);
    const transport = new Transport({ token: 't', baseUrl: 'https://a.test' });
    assert.deepEqual(await transport.send(get, undefined, undefined), {
      ok: true,
    });
    assert.equal(calls.length, 1);
  });
});

describe('Transport URL', () => {
  test('fills in path parameters', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      { method: 'GET', route: '/accounts/{account_id}/items/{id}' },
      { account_id: 'a/b c', id: 7 },
      undefined,
    );
    assert.equal(calls[0]?.url.href, 'https://api.test/v1/accounts/a%2Fb%20c/items/7');
  });

  test('falls back to client options for variables', async () => {
    const operation: Operation = {
      method: 'GET',
      route: '/accounts/{account_id}',
      variables: ['account_id'],
    };
    const { fetch, calls } = fake(json({}), json({}));
    const transport = client(fetch, { account_id: 'client' });
    await transport.send(operation, {}, undefined);
    await transport.send(operation, { account_id: 'request' }, undefined);
    assert.equal(calls[0]?.url.pathname, '/v1/accounts/client');
    assert.equal(calls[1]?.url.pathname, '/v1/accounts/request');
  });

  test('does not fall back for parameters that are not variables', async () => {
    const { fetch, calls } = fake();
    await assert.rejects(
      client(fetch, { account_id: 'client' }).send({ method: 'GET', route: '/accounts/{account_id}' }, {}, undefined),
      {
        name: 'TypeError',
        message: 'account_id is required: set it in the request or the client options',
      },
    );
    assert.equal(calls.length, 0);
  });

  test('rejects missing path parameters', async () => {
    const { fetch } = fake();
    const transport = client(fetch);
    const operation: Operation = {
      method: 'GET',
      route: '/items/{id}',
      variables: ['id'],
    };
    for (const request of [undefined, {}, { id: null }, { id: '' }]) {
      await assert.rejects(transport.send(operation, request, undefined), {
        name: 'TypeError',
        message: 'id is required: set it in the request or the client options',
      });
    }
  });

  test('encodes bytes and objects in parameters', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      {
        method: 'GET',
        route: '/blobs/{key}',
        query: { filter: 'filter', raw: 'raw' },
      },
      { key: new Uint8Array([0xfb, 0xff]), filter: { a: 1 }, raw: false },
      undefined,
    );
    const url = calls[0]!.url;
    assert.equal(url.pathname, '/v1/blobs/%2B%2F8%3D');
    assert.equal(url.searchParams.get('filter'), '{"a":1}');
    assert.equal(url.searchParams.get('raw'), 'false');
  });

  test('adds query parameters by their wire names', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      {
        method: 'GET',
        route: '/things',
        query: {
          perPage: 'per_page',
          ids: 'id',
          tags: 'tags',
          missing: 'missing',
          none: 'none',
          empty: 'empty',
        },
        joined: ['tags'],
      },
      {
        perPage: 10,
        ids: [1, 2],
        tags: ['a', 'b'],
        none: null,
        empty: '',
        other: 'x',
      },
      undefined,
    );
    assert.deepEqual(
      [...calls[0]!.url.searchParams],
      [
        ['per_page', '10'],
        ['id', '1'],
        ['id', '2'],
        ['tags', 'a,b'],
        ['empty', ''],
      ],
    );
  });

  test('appends the query of the client, then of the call', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch, {
      query: new URLSearchParams('a=client&b=client'),
    }).send(
      { method: 'GET', route: '/things', query: { a: 'a' } },
      { a: 'request' },
      { query: new URLSearchParams('a=call') },
    );
    assert.deepEqual(
      [...calls[0]!.url.searchParams],
      [
        ['a', 'request'],
        ['a', 'client'],
        ['b', 'client'],
        ['a', 'call'],
      ],
    );
  });

  test('keeps the query of the route', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      { method: 'GET', route: '/things?view=full', query: { page: 'page' } },
      { page: 2 },
      undefined,
    );
    assert.equal(calls[0]?.url.search, '?view=full&page=2');
  });
});

describe('Transport headers', () => {
  test('sends accept and authorization', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(get, undefined, undefined);
    const headers = calls[0]!.headers;
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('authorization'), 'Bearer secret');
    assert.equal(headers.has('content-type'), false);
  });

  test('lets the client, then the call, replace headers', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch, {
      headers: { accept: 'text/plain', 'x-a': 'client', 'x-b': 'client' },
    }).send(get, undefined, {
      headers: [
        ['x-b', 'call'],
        ['authorization', 'Basic abc'],
      ],
    });
    const headers = calls[0]!.headers;
    assert.equal(headers.get('accept'), 'text/plain');
    assert.equal(headers.get('authorization'), 'Basic abc');
    assert.equal(headers.get('x-a'), 'client');
    assert.equal(headers.get('x-b'), 'call');
  });

  test('passes the method and signal', async () => {
    const { fetch, calls } = fake(json({}), json({}));
    const controller = new AbortController();
    await client(fetch).send({ method: 'DELETE', route: '/things' }, undefined, {
      signal: controller.signal,
    });
    await client(fetch).send(get, undefined, undefined);
    assert.equal(calls[0]?.method, 'DELETE');
    assert.equal(calls[0]?.signal, controller.signal);
    assert.equal(calls[1]?.signal, undefined);
  });
});

describe('Transport body', () => {
  test('sends the fields that are not parameters', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      {
        method: 'POST',
        route: '/items/{id}',
        query: { dryRun: 'dry_run' },
        body: 'flat',
      },
      { id: 1, dryRun: true, name: 'n', tags: ['a'], note: null },
      undefined,
    );
    assert.equal(calls[0]?.headers.get('content-type'), 'application/json');
    assert.equal(calls[0]?.body, '{"name":"n","tags":["a"],"note":null}');
    assert.equal(calls[0]?.url.search, '?dry_run=true');
  });

  test('sends an empty object for a flat body with no fields', async () => {
    const { fetch, calls } = fake(json({}), json({}));
    const operation: Operation = { method: 'POST', route: '/a', body: 'flat' };
    await client(fetch).send(operation, undefined, undefined);
    await client(fetch).send(operation, {}, undefined);
    assert.equal(calls[0]?.body, '{}');
    assert.equal(calls[1]?.body, '{}');
  });

  test('keeps a __proto__ field in a flat body', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      { method: 'POST', route: '/a', body: 'flat' },
      JSON.parse('{"__proto__":{"a":1}}') as object,
      undefined,
    );
    assert.equal(calls[0]?.body, '{"__proto__":{"a":1}}');
  });

  test('sends the body field of a nested body', async () => {
    const { fetch, calls } = fake(json({}), json({}));
    const operation: Operation = {
      method: 'PUT',
      route: '/items/{id}',
      body: 'nested',
    };
    await client(fetch).send(operation, { id: 1, body: [1, 2], other: 3 }, undefined);
    await client(fetch).send(operation, { id: 1 }, undefined);
    assert.equal(calls[0]?.body, '[1,2]');
    assert.equal(calls[1]?.body, undefined);
    assert.equal(calls[1]?.headers.has('content-type'), false);
  });

  test('sends no body when the operation has none', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(get, { name: 'n', body: {} }, undefined);
    assert.equal(calls[0]?.body, undefined);
    assert.equal(calls[0]?.headers.has('content-type'), false);
  });

  test('encodes the body with the request codec', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      {
        method: 'POST',
        route: '/events',
        body: 'flat',
        request: object([
          ['createdAt', null, instant],
          ['big_id', 'bigId', int64],
        ]),
      },
      {
        createdAt: Temporal.Instant.from('2024-01-02T03:04:05Z'),
        bigId: 9223372036854775807n,
      },
      undefined,
    );
    assert.equal(calls[0]?.body, '{"createdAt":"2024-01-02T03:04:05Z","big_id":9223372036854775807}');
  });

  test('sends the declared content type', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch, { headers: { 'x-a': 'b' } }).send(
      {
        method: 'PATCH',
        route: '/a',
        body: 'nested',
        contentType: 'application/merge-patch+json',
      },
      { body: { a: null } },
      undefined,
    );
    assert.equal(calls[0]?.headers.get('content-type'), 'application/merge-patch+json');
    assert.equal(calls[0]?.body, '{"a":null}');
  });

  test('lets headers replace the content type', async () => {
    const { fetch, calls } = fake(json({}));
    await client(fetch).send(
      { method: 'POST', route: '/a', body: 'nested' },
      { body: {} },
      { headers: { 'content-type': 'application/vnd.test+json' } },
    );
    assert.equal(calls[0]?.headers.get('content-type'), 'application/vnd.test+json');
  });
});

describe('Transport response', () => {
  test('returns the parsed body when there is no codec', async () => {
    const { fetch } = fake(json({ a: [1, 'b'] }));
    assert.deepEqual(await client(fetch).send(get, undefined, undefined), {
      a: [1, 'b'],
    });
  });

  test('decodes the body with the response codec', async () => {
    const { fetch } = fake(new Response('{"big_id":12345678901234567890,"at":"2024-01-02T03:04:05Z"}'));
    const result = await client(fetch).send<{ bigId: bigint; at: unknown }>(
      {
        method: 'GET',
        route: '/a',
        response: object([
          ['big_id', 'bigId', int64],
          ['at', null, instant],
        ]),
      },
      undefined,
      undefined,
    );
    assert.equal(result.bigId, 12345678901234567890n);
    assert.ok(result.at instanceof Temporal.Instant);
  });

  test('returns undefined without reading the body when the operation has no response', async () => {
    const { fetch } = fake(json({ a: 1 }));
    let response: Response | undefined;
    const result = await client(fetch).send({ method: 'POST', route: '/a' }, undefined, {
      onResponse: (r) => (response = r),
    });
    assert.equal(result, undefined);
    assert.equal(response?.bodyUsed, false);
  });

  test('returns undefined for an empty body', async () => {
    const { fetch } = fake(new Response(null, { status: 204 }), new Response(''));
    const transport = client(fetch);
    assert.equal(await transport.send(get, undefined, undefined), undefined);
    assert.equal(await transport.send(get, undefined, undefined), undefined);
  });

  test('calls onResponse before reading the body', async () => {
    const { fetch } = fake(json({ a: 1 }, { status: 201 }));
    const seen: [number, boolean][] = [];
    await client(fetch).send(get, undefined, {
      onResponse: (r) => seen.push([r.status, r.bodyUsed]),
    });
    assert.deepEqual(seen, [[201, false]]);
  });

  test('rejects a body that is not JSON', async () => {
    const { fetch } = fake(new Response('<html>', { status: 200 }));
    const error: unknown = await client(fetch)
      .send(get, undefined, undefined)
      .catch((e: unknown) => e);
    assert.ok(error instanceof ApiError);
    assert.equal(error.message, 'the response body is not valid JSON');
    assert.equal(error.status, 200);
    assert.equal(error.details, '<html>');
    assert.ok(error.cause instanceof SyntaxError);
    assert.equal(error.response.bodyUsed, true);
  });

  test('propagates fetch errors', async () => {
    const cause = new TypeError('network down');
    const transport = client(
      async () => {
        throw cause;
      },
      { maxRetries: 0 },
    );
    await assert.rejects(transport.send(get, undefined, undefined), cause);
  });
});

describe('Transport errors', () => {
  test('rejects statuses outside 2XX', async () => {
    for (const status of [300, 304, 400, 404, 500, 599]) {
      const response = new Response(status === 304 ? null : '', { status });
      const error = await failure(response);
      assert.equal(error.status, status);
      assert.equal(error.response, response);
    }
  });

  test('takes the message from a JSON body', async () => {
    const error = await failure(json({ errors: [{ message: 'a' }, { message: 'b' }] }, { status: 400 }));
    assert.equal(error.message, 'a; b');
    assert.equal(error.details, '{"errors":[{"message":"a"},{"message":"b"}]}');
  });

  test('falls back to the status for the message', async () => {
    const cases: [Response, string][] = [
      [json({ code: 1 }, { status: 409, statusText: 'Conflict' }), '409 Conflict'],
      [new Response('oops', { status: 500, statusText: 'Boom' }), '500 Boom'],
      [new Response('{"message":"m"', { status: 500 }), '500'],
      [new Response('', { status: 502 }), '502'],
    ];
    for (const [response, message] of cases) {
      assert.equal((await failure(response)).message, message);
    }
  });

  test('gives the text of an undeclared error as details', async () => {
    assert.equal((await failure(json({ a: 1 }, { status: 400 }))).details, '{"a":1}');
    assert.equal((await failure(new Response('oops', { status: 400 }))).details, 'oops');
    assert.equal((await failure(new Response('', { status: 400 }))).details, undefined);
  });

  test('decodes a declared error by status, range, then default', async () => {
    const errors: Operation['errors'] = {
      '404': object([['code', 'exact']]),
      '4XX': object([['code', 'range']]),
      default: object([['code', 'fallback']]),
    };
    const body = { code: 1 };
    assert.deepEqual((await failure(json(body, { status: 404 }), errors)).details, { exact: 1 });
    assert.deepEqual((await failure(json(body, { status: 400 }), errors)).details, { range: 1 });
    assert.deepEqual((await failure(json(body, { status: 503 }), errors)).details, { fallback: 1 });
  });

  test('keeps the text of an error that matches no declaration', async () => {
    const error = await failure(json({ a: 1 }, { status: 500 }), {
      '4XX': true,
    });
    assert.equal(error.details, '{"a":1}');
  });

  test('gives the parsed body of an error declared as JSON', async () => {
    const error = await failure(
      new Response('{"id":12345678901234567890,"message":"m"}', {
        status: 400,
      }),
      { '400': true },
    );
    assert.deepEqual(error.details, {
      id: Number('12345678901234567890'),
      message: 'm',
    });
    assert.equal(error.message, 'm');
  });

  test('keeps the text of an error declared as not JSON', async () => {
    const error = await failure(json({ message: 'm' }, { status: 400 }), {
      '4XX': false,
      default: true,
    });
    assert.equal(error.details, '{"message":"m"}');
    assert.equal(error.message, 'm');
  });

  test('keeps the text of a declared error whose body is not JSON', async () => {
    const error = await failure(new Response('oops', { status: 400, statusText: 'Bad Request' }), {
      '400': object([]),
    });
    assert.equal(error.details, 'oops');
    assert.equal(error.message, '400 Bad Request');
  });

  test('gives undefined details for an empty declared error', async () => {
    const error = await failure(new Response(null, { status: 404 }), {
      '404': true,
    });
    assert.equal(error.details, undefined);
  });

  test('ignores inherited keys of the declarations', async () => {
    const errors = Object.create({ '400': true }) as Operation['errors'];
    const error = await failure(json({ a: 1 }, { status: 400 }), errors);
    assert.equal(error.details, '{"a":1}');
  });
});

describe('Transport paginate', () => {
  interface Page {
    items?: number[];
    next?: string | null;
    more?: boolean;
  }

  const cursor: Pagination = {
    items: (r) => (r as Page).items,
    param: 'cursor',
    next: (r) => (r as Page).next,
    more: (r) => (r as Page).more,
  };

  const operation: Operation = {
    method: 'GET',
    route: '/items',
    query: { cursor: 'cursor', limit: 'limit' },
    response: null,
    pagination: cursor,
  };

  test('resolves to the first page', async () => {
    const { fetch, calls } = fake(json({ items: [1], next: 'b', more: true }));
    const page = await client(fetch).paginate<Page, number>(operation, { limit: 1 }, undefined);
    assert.deepEqual(page, { items: [1], next: 'b', more: true });
    assert.equal(calls.length, 1);
  });

  test('iterates the items of every page', async () => {
    const { fetch, calls } = fake(
      json({ items: [1, 2], next: 'b', more: true }),
      json({ items: [3], next: 'c', more: true }),
      json({ items: [4], next: 'd', more: false }),
    );
    const items = await collect(client(fetch).paginate<Page, number>(operation, { limit: 2 }, undefined));
    assert.deepEqual(items, [1, 2, 3, 4]);
    assert.deepEqual(
      calls.map((c) => c.url.search),
      ['?limit=2', '?cursor=b&limit=2', '?cursor=c&limit=2'],
    );
  });

  test('fetches the first page once when awaited and iterated', async () => {
    const { fetch, calls } = fake(json({ items: [1], next: 'b', more: true }), json({ items: [2], more: false }));
    const pages = client(fetch).paginate<Page, number>(operation, undefined, undefined);
    assert.deepEqual(await pages, { items: [1], next: 'b', more: true });
    assert.deepEqual(await collect(pages), [1, 2]);
    assert.equal(calls.length, 2);
  });

  test('stops when there is no next page', async () => {
    for (const last of [
      { items: [2], next: null, more: true },
      { items: [2], more: true },
      { items: [2], next: 'a', more: true },
    ]) {
      const { fetch, calls } = fake(json({ items: [1], next: 'a', more: true }), json(last));
      const items = await collect(client(fetch).paginate<Page, number>(operation, {}, undefined));
      assert.deepEqual(items, [1, 2]);
      assert.equal(calls.length, 2);
    }
  });

  test('continues past pages without items', async () => {
    const { fetch } = fake(
      json({ next: 'b', more: true }),
      json({ items: [], next: 'c', more: true }),
      json({ items: [1], more: false }),
    );
    const items = await collect(client(fetch).paginate<Page, number>(operation, {}, undefined));
    assert.deepEqual(items, [1]);
  });

  test('passes the current param to the pagination', async () => {
    const seen: unknown[] = [];
    const offset: Operation = {
      method: 'GET',
      route: '/items',
      query: { page: 'page' },
      response: null,
      pagination: {
        items: (r) => r as number[],
        param: 'page',
        next: (_, page) => ((page as number | undefined) ?? 1) + 1,
        more: (r, page) => {
          seen.push(page);
          return (r as number[]).length > 0;
        },
      },
    };
    const { fetch, calls } = fake(json([1, 2]), json([3]), json([]));
    const items = await collect(client(fetch).paginate<number[], number>(offset, {}, undefined));
    assert.deepEqual(items, [1, 2, 3]);
    assert.deepEqual(seen, [undefined, 2, 3]);
    assert.deepEqual(
      calls.map((c) => c.url.search),
      ['', '?page=2', '?page=3'],
    );
  });

  test('decodes each page and sends the call options', async () => {
    const { fetch, calls } = fake(json({ items: [1], next_page: 'b' }), json({ items: [2] }));
    const decoded: Operation = {
      ...operation,
      response: object([['next_page', 'nextPage']]),
      pagination: {
        ...cursor,
        next: (r) => (r as { nextPage?: string }).nextPage,
        more: (r) => (r as { nextPage?: string }).nextPage !== undefined,
      },
    };
    const items = await collect(
      client(fetch).paginate<unknown, number>(
        decoded,
        {},
        {
          headers: { 'x-a': 'b' },
        },
      ),
    );
    assert.deepEqual(items, [1, 2]);
    assert.deepEqual(
      calls.map((c) => c.headers.get('x-a')),
      ['b', 'b'],
    );
  });

  test('rejects the iteration when a page fails', async () => {
    const { fetch } = fake(json({ items: [1], next: 'b', more: true }), json({ message: 'gone' }, { status: 410 }));
    const seen: number[] = [];
    await assert.rejects(
      (async () => {
        for await (const item of client(fetch).paginate<Page, number>(operation, {}, undefined)) {
          seen.push(item);
        }
      })(),
      (error: unknown) => error instanceof ApiError && error.status === 410,
    );
    assert.deepEqual(seen, [1]);
  });
});

// A retryable response. Retry-After: 0 keeps the tests from waiting on backoff.
function busy(status = 503, headers: HeadersInit = { 'retry-after': '0' }): Response {
  return json({ message: 'busy' }, { status, headers });
}

// An x-ratelimit-reset value, in Unix seconds, ms from now.
function resetIn(ms: number): string {
  return String(Math.ceil((Date.now() + ms) / 1000));
}

describe('Transport retries', () => {
  test('retries a retryable status, then returns the response', async () => {
    const { fetch, calls } = fake(busy(503), busy(429), json({ ok: true }));
    assert.deepEqual(await client(fetch).send(get, undefined, undefined), { ok: true });
    assert.equal(calls.length, 3);
  });

  test('retries 408 and 5XX but not other 4XX', async () => {
    for (const status of [408, 500, 502, 504]) {
      const { fetch, calls } = fake(busy(status), json({}));
      await client(fetch).send(get, undefined, undefined);
      assert.equal(calls.length, 2, `status ${status}`);
    }
    for (const status of [400, 404, 409, 422]) {
      const { fetch, calls } = fake(busy(status));
      await assert.rejects(client(fetch).send(get, undefined, undefined));
      assert.equal(calls.length, 1, `status ${status}`);
    }
  });

  test('stops after maxRetries and rejects with the last response', async () => {
    const { fetch, calls } = fake(busy(), busy(), busy(502));
    await assert.rejects(
      client(fetch).send(get, undefined, undefined),
      (error: unknown) => error instanceof ApiError && error.status === 502,
    );
    assert.equal(calls.length, 3);
  });

  test('takes maxRetries from the call, then the client', async () => {
    const one = fake(busy(), busy());
    await assert.rejects(client(one.fetch, { maxRetries: 1 }).send(get, undefined, undefined));
    assert.equal(one.calls.length, 2);
    const none = fake(busy());
    await assert.rejects(client(none.fetch, { maxRetries: 5 }).send(get, undefined, { maxRetries: 0 }));
    assert.equal(none.calls.length, 1);
  });

  test('follows x-should-retry over the status', async () => {
    const no = fake(busy(503, { 'retry-after': '0', 'x-should-retry': 'false' }));
    await assert.rejects(client(no.fetch).send(get, undefined, undefined));
    assert.equal(no.calls.length, 1);
    const yes = fake(busy(400, { 'retry-after': '0', 'x-should-retry': 'true' }), json({}));
    await client(yes.fetch).send(get, undefined, undefined);
    assert.equal(yes.calls.length, 2);
  });

  test('does not retry a POST or PATCH on a 5XX unless the server asks', async () => {
    for (const method of ['POST', 'PATCH']) {
      const write: Operation = { method, route: '/things', response: null };
      const failed = fake(busy(502));
      await assert.rejects(client(failed.fetch).send(write, undefined, undefined));
      assert.equal(failed.calls.length, 1, method);
      for (const status of [408, 429]) {
        const limited = fake(busy(status), json({}));
        await client(limited.fetch).send(write, undefined, undefined);
        assert.equal(limited.calls.length, 2, `${method} ${status}`);
      }
      const asked = fake(busy(503, { 'retry-after': '0', 'x-should-retry': 'true' }), json({}));
      await client(asked.fetch).send(write, undefined, undefined);
      assert.equal(asked.calls.length, 2, method);
    }
    for (const method of ['PUT', 'DELETE']) {
      const { fetch, calls } = fake(busy(502), json({}));
      await client(fetch).send({ method, route: '/things', response: null }, undefined, undefined);
      assert.equal(calls.length, 2, method);
    }
  });

  test('ignores x-should-retry on a success', async () => {
    const { fetch, calls } = fake(json({ ok: true }, { headers: { 'x-should-retry': 'true', 'retry-after': '0' } }));
    assert.deepEqual(await client(fetch).send(get, undefined, undefined), { ok: true });
    assert.equal(calls.length, 1);
  });

  test('retries fetch errors on a GET', async () => {
    let attempts = 0;
    const transport = client(async () => {
      attempts++;
      if (attempts === 1) {
        throw new TypeError('network down');
      }
      return json({ ok: true });
    });
    assert.deepEqual(await transport.send(get, undefined, undefined), { ok: true });
    assert.equal(attempts, 2);
  });

  test('does not retry fetch errors on a POST', async () => {
    let attempts = 0;
    const post: Operation = { method: 'POST', route: '/things', response: null };
    const transport = client(async () => {
      attempts++;
      throw new TypeError('network down');
    });
    await assert.rejects(transport.send(post, undefined, undefined), /network down/);
    assert.equal(attempts, 1);
  });

  test('does not retry a fetch the caller aborted', async () => {
    let attempts = 0;
    const controller = new AbortController();
    controller.abort();
    const thrown = new TypeError('network down');
    const transport = client(async () => {
      attempts++;
      throw thrown;
    });
    // The fetch's own error, not the signal's reason that a backoff sleep would reject with.
    await assert.rejects(transport.send(get, undefined, { signal: controller.signal }), (error) => error === thrown);
    assert.equal(attempts, 1);
  });

  test('does not retry an AbortError', async () => {
    let attempts = 0;
    const transport = client(async () => {
      attempts++;
      throw new DOMException('timed out', 'AbortError');
    });
    await assert.rejects(transport.send(get, undefined, undefined), /timed out/);
    assert.equal(attempts, 1);
  });

  test('takes the default for a maxRetries that is not a finite number', { timeout: 10_000 }, async () => {
    const status = fake(busy(), busy(), busy(502));
    await assert.rejects(client(status.fetch, { maxRetries: NaN }).send(get, undefined, undefined));
    assert.equal(status.calls.length, 3);
    let attempts = 0;
    const transport = client(async () => {
      attempts++;
      throw new TypeError('network down');
    });
    await assert.rejects(transport.send(get, undefined, { maxRetries: NaN }), /network down/);
    assert.equal(attempts, 3);
  });

  test('retries when cancelling the body fails', async () => {
    const stream = new ReadableStream({
      cancel() {
        throw new Error('reset');
      },
    });
    const { fetch, calls } = fake(new Response(stream, { status: 503, headers: { 'retry-after': '0' } }), json({}));
    await client(fetch).send(get, undefined, undefined);
    assert.equal(calls.length, 2);
  });

  test('waits for a short Retry-After, and returns the response for a long one', async () => {
    const short = fake(busy(503, { 'retry-after': '0.05' }), json({}));
    const start = Date.now();
    await client(short.fetch).send(get, undefined, undefined);
    assert.ok(Date.now() - start >= 40);
    assert.equal(short.calls.length, 2);
    const long = fake(busy(429, { 'retry-after': '120' }));
    await assert.rejects(
      client(long.fetch).send(get, undefined, undefined),
      (error: unknown) => error instanceof ApiError && error.status === 429,
    );
    assert.equal(long.calls.length, 1);
  });

  test('takes retry-after-ms over Retry-After', async () => {
    const { fetch, calls } = fake(busy(503, { 'retry-after-ms': '10', 'retry-after': '120' }), json({}));
    await client(fetch).send(get, undefined, undefined);
    assert.equal(calls.length, 2);
  });

  test('reads an empty retry-after-ms as absent', async () => {
    const { fetch, calls } = fake(busy(429, { 'retry-after-ms': '', 'retry-after': '120' }));
    await assert.rejects(
      client(fetch).send(get, undefined, undefined),
      (error: unknown) => error instanceof ApiError && error.status === 429,
    );
    assert.equal(calls.length, 1, 'Retry-After: 120 is past the cap, so no retry');
  });

  test('reads Retry-After as an HTTP-date', async () => {
    const past = fake(busy(503, { 'retry-after': new Date(Date.now() - 5000).toUTCString() }), json({}));
    const start = Date.now();
    await client(past.fetch).send(get, undefined, undefined);
    assert.ok(Date.now() - start < 300, 'a date in the past retries at once, without backoff');
    assert.equal(past.calls.length, 2);
    const later = fake(busy(429, { 'retry-after': new Date(Date.now() + 120_000).toUTCString() }));
    await assert.rejects(
      client(later.fetch).send(get, undefined, undefined),
      (error: unknown) => error instanceof ApiError && error.status === 429,
    );
    assert.equal(later.calls.length, 1);
  });

  test('backs off for a negative Retry-After', async () => {
    const { fetch, calls } = fake(busy(503, { 'retry-after': '-5' }), json({}));
    const start = Date.now();
    await client(fetch).send(get, undefined, undefined);
    assert.ok(Date.now() - start >= 350, 'waits the backoff, not 0ms');
    assert.equal(calls.length, 2);
  });

  test('follows x-ratelimit-reset on a 429 only', async () => {
    const soon = fake(busy(429, { 'x-ratelimit-reset': resetIn(0) }), json({}));
    await client(soon.fetch).send(get, undefined, undefined);
    assert.equal(soon.calls.length, 2);
    const later = fake(busy(429, { 'x-ratelimit-reset': resetIn(120_000) }));
    await assert.rejects(
      client(later.fetch).send(get, undefined, undefined),
      (error: unknown) => error instanceof ApiError && error.status === 429,
    );
    assert.equal(later.calls.length, 1);
    const server = fake(busy(503, { 'x-ratelimit-reset': resetIn(120_000) }), json({}));
    await client(server.fetch).send(get, undefined, undefined);
    assert.equal(server.calls.length, 2, 'a 5XX ignores x-ratelimit-reset');
  });

  test('waits for an x-ratelimit-reset just under the cap, whatever the jitter', async (t) => {
    // The most jitter, which would take a 55-second wait past the minute.
    t.mock.method(Math, 'random', () => 0.99);
    const controller = new AbortController();
    const { fetch, calls } = fake(busy(429, { 'x-ratelimit-reset': resetIn(55_000) }));
    const sent = client(fetch).send(get, undefined, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('stop')), 50);
    // Waiting means the abort ends it; giving up would reject with the 429.
    await assert.rejects(sent, /stop/);
    assert.equal(calls.length, 1);
  });

  test('resends the body', async () => {
    const post: Operation = { method: 'POST', route: '/things', body: 'nested', response: null };
    const { fetch, calls } = fake(busy(429), json({}));
    await client(fetch).send(post, { body: { a: 1 } }, undefined);
    assert.deepEqual(
      calls.map((c) => c.body),
      ['{"a":1}', '{"a":1}'],
    );
  });

  test('calls onResponse once, with the final response', async () => {
    const { fetch } = fake(busy(), json({}, { status: 201 }));
    const seen: number[] = [];
    await client(fetch).send(get, undefined, { onResponse: (r) => seen.push(r.status) });
    assert.deepEqual(seen, [201]);
  });

  test('stops waiting when the signal aborts', async () => {
    const controller = new AbortController();
    const { fetch, calls } = fake(busy(503, { 'retry-after': '30' }));
    const sent = client(fetch).send(get, undefined, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('stop')), 10);
    await assert.rejects(sent, /stop/);
    assert.equal(calls.length, 1);
  });
});
