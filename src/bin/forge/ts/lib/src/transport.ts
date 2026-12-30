import { type Codec, isRecord, parse, set, toBase64 } from './codec.js';
import { ApiError, errorMessage } from './error.js';
import { unwrapEnvelope } from './hooks/envelope.js';

/**
 * The options every client takes.
 */
export interface BaseClientOptions {
  /**
   * The API token, sent as `Authorization: Bearer <token>`.
   */
  token: string;
  /**
   * The URL the paths of the API are relative to.
   */
  baseUrl?: string;
  /**
   * The fetch function to send requests with; the global one by default.
   */
  fetch?: typeof fetch;
  /**
   * Headers sent with every request.
   */
  headers?: HeadersInit;
  /**
   * Query parameters sent with every request.
   */
  query?: URLSearchParams;
  /**
   * How many times to retry a request that fails with a retryable status
   * (408, 429, or, except for POST and PATCH, 5XX), or a GET, HEAD or OPTIONS
   * request that fails with a connection error. 2 by default. 0 or less turns
   * retries off, and a value that isn't a finite number, such as NaN, uses the
   * default.
   */
  maxRetries?: number;
}

/**
 * The options of a call. Every member is optional.
 */
export interface RequestOptions {
  /**
   * Aborts the request.
   */
  signal?: AbortSignal;
  /**
   * Headers sent with the request, which replace those of the client.
   */
  headers?: HeadersInit;
  /**
   * Query parameters appended after those of the client.
   */
  query?: URLSearchParams;
  /**
   * Called with the response before its body is read.
   */
  onResponse?: (response: Response) => void;
  /**
   * How many times to retry the request, in place of the client's
   * `maxRetries`.
   */
  maxRetries?: number;
}

/**
 * How a paginated operation moves from one page to the next. Each function
 * reads the response of a page, and the value of `param` that picked it.
 */
export interface Pagination {
  /**
   * Returns the items of a page.
   */
  items(response: unknown): readonly unknown[] | undefined;
  /**
   * The request field that picks the page.
   */
  param: string;
  /**
   * Returns the value of `param` for the next page.
   */
  next(response: unknown, param: unknown): unknown;
  /**
   * Returns whether there is a next page.
   */
  more(response: unknown, param: unknown): unknown;
}

/**
 * An operation of the API, as the generated clients describe it.
 */
export interface Operation {
  /**
   * The HTTP method.
   */
  method: string;
  /**
   * The path of the URL, with each path parameter as `{field}`.
   */
  route: string;
  /**
   * The path parameters that fall back to the client's options.
   */
  variables?: readonly string[];
  /**
   * The wire names of the query parameters, by field.
   */
  query?: { readonly [field: string]: string };
  /**
   * The query parameters whose arrays are joined with commas.
   */
  joined?: readonly string[];
  /**
   * Where the body is: the fields of the request that are not parameters
   * ("flat"), or its `body` field ("nested"). No body when absent.
   */
  body?: 'flat' | 'nested';
  /**
   * The media type of the body, when not application/json.
   */
  contentType?: string;
  /**
   * The codec of the body, when it has something to convert.
   */
  request?: Codec;
  /**
   * The codec of the response body, null when it has nothing to convert,
   * and absent when the operation has no response body.
   */
  response?: Codec | null;
  /**
   * The declared error responses, by status, range such as "4XX", or
   * "default": the codec of the body, true for a JSON body with nothing to
   * convert, and false for a body that is not JSON.
   */
  errors?: { readonly [status: string]: Codec | boolean };
  /**
   * How the operation pages.
   */
  pagination?: Pagination;
}

type Fields = { [key: string]: unknown };

// The fields of each operation that are parameters rather than body.
const paramFields = new WeakMap<Operation, Set<string>>();

function paramsOf(operation: Operation): Set<string> {
  let fields = paramFields.get(operation);
  if (fields === undefined) {
    fields = new Set(Object.keys(operation.query ?? {}));
    for (const [, field] of operation.route.matchAll(/\{([^}]+)\}/g)) {
      fields.add(field!);
    }
    paramFields.set(operation, fields);
  }
  return fields;
}

function toParam(value: unknown): string {
  if (value instanceof Uint8Array) {
    return toBase64(value);
  }
  if (isRecord(value)) {
    return JSON.stringify(value);
  }
  return String(value);
}

function lookup(errors: Operation['errors'], status: number): Codec | boolean | undefined {
  if (errors === undefined) {
    return undefined;
  }
  for (const key of [String(status), `${Math.floor(status / 100)}XX`]) {
    if (Object.hasOwn(errors, key)) {
      return errors[key];
    }
  }
  return Object.hasOwn(errors, 'default') ? errors['default'] : undefined;
}

async function apiError(operation: Operation, response: Response): Promise<ApiError> {
  const text = await response.text();
  let body: unknown;
  let json = false;
  if (text !== '') {
    try {
      body = parse(text);
      json = true;
    } catch {
      // The body is kept as text.
    }
  }
  const declared = lookup(operation.errors, response.status);
  let details: unknown = text === '' ? undefined : text;
  if (json && declared !== undefined && declared !== false) {
    details = declared === true ? body : declared.decode(body);
  }
  const message = (json ? errorMessage(body) : undefined) ?? `${response.status} ${response.statusText}`.trim();
  return new ApiError(message, response, details);
}

// Whether a failed response is worth sending the request again for. The
// server can decide with x-should-retry; otherwise timeouts, rate limits and
// server errors are. A POST or PATCH isn't resent on a server error, since the
// server may have applied it before failing, and a repeat could apply it twice.
function retryable(method: string, response: Response): boolean {
  if (response.ok) {
    return false;
  }
  const should = response.headers.get('x-should-retry');
  if (should === 'true' || should === 'false') {
    return should === 'true';
  }
  if (response.status >= 500) {
    return method !== 'POST' && method !== 'PATCH';
  }
  return response.status === 408 || response.status === 429;
}

// How long to wait before retry number attempt (from 0), from the first of
// retry-after-ms, Retry-After (seconds or an HTTP-date), and on a 429 only
// x-ratelimit-reset (Unix seconds, as GitHub sends it) that holds a usable
// value. A wait of more than a minute returns undefined, so the caller gets
// the response rather than a silent long wait. Without one, back off.
function retryDelay(attempt: number, response: Response): number | undefined {
  const ms = serverDelay(response);
  if (ms === undefined) {
    return backoff(attempt);
  }
  return ms > 60_000 ? undefined : ms;
}

function serverDelay(response: Response): number | undefined {
  const headers = response.headers;
  // An empty header is absent, not 0ms: Number('') is 0.
  const ms = Number(headers.get('retry-after-ms') || NaN);
  if (Number.isFinite(ms) && ms >= 0) {
    return ms;
  }
  const after = headers.get('retry-after');
  if (after) {
    const seconds = Number(after);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    // Only a non-number is a date: Date.parse also reads '-5' as a year.
    const date = Number.isNaN(seconds) ? Date.parse(after) : NaN;
    if (Number.isFinite(date)) {
      return Math.max(date - Date.now(), 0);
    }
  }
  // Many APIs send x-ratelimit-reset on every response, so it only says when
  // to retry a rate limit. Up to a fifth more spreads out waiting clients,
  // capped at the minute so jitter can't turn a wait under it into a give-up.
  if (response.status === 429) {
    const reset = Number(headers.get('x-ratelimit-reset') ?? NaN) * 1000 - Date.now();
    if (reset > 0) {
      return reset > 60_000 ? reset : Math.min(reset * (1 + Math.random() * 0.2), 60_000);
    }
  }
  return undefined;
}

// Exponential backoff from half a second to 8 seconds, less up to a quarter
// for jitter.
function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8000) * (1 - Math.random() * 0.25);
}

// Methods that don't change anything, so sending them twice is harmless.
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/**
 * Sends the requests of the generated clients.
 */
export class Transport {
  readonly #options: BaseClientOptions;
  readonly #baseUrl: string;

  /**
   * Checks the options of a client. `baseUrl` is used when the options have
   * none.
   */
  constructor(options: BaseClientOptions, baseUrl?: string) {
    if (typeof options?.token !== 'string' || options.token === '') {
      throw new TypeError('createClient: token is required');
    }
    const url = options.baseUrl ?? baseUrl;
    if (url === undefined || url === '') {
      throw new TypeError('createClient: baseUrl is required');
    }
    this.#options = options;
    this.#baseUrl = url.replace(/\/+$/, '');
  }

  /**
   * Sends a request for operation and returns its decoded response.
   */
  send<T>(operation: Operation, request: object | undefined, options: RequestOptions | undefined): Promise<T> {
    return this.#send(operation, (request ?? {}) as Fields, options) as Promise<T>;
  }

  /**
   * Sends a request for a paginated operation. Awaiting the result gives
   * the first page, and iterating it gives every item of every page.
   */
  paginate<T, I>(
    operation: Operation,
    request: object | undefined,
    options: RequestOptions | undefined,
  ): Promise<T> & AsyncIterable<I> {
    const fields = (request ?? {}) as Fields;
    const first = this.#send(operation, fields, options);
    return Object.assign(first as Promise<T>, {
      [Symbol.asyncIterator]: () => this.#items(operation, fields, options, first) as AsyncIterator<I>,
    });
  }

  async *#items(
    operation: Operation,
    request: Fields,
    options: RequestOptions | undefined,
    first: Promise<unknown>,
  ): AsyncGenerator<unknown> {
    const pagination = operation.pagination!;
    let current = request;
    let response = await first;
    for (;;) {
      yield* pagination.items(response) ?? [];
      const param = current[pagination.param];
      if (!pagination.more(response, param)) {
        return;
      }
      const next = pagination.next(response, param);
      // A next page that is the one just fetched would loop forever.
      if (next === undefined || next === null || next === param) {
        return;
      }
      current = { ...current, [pagination.param]: next };
      response = await this.#send(operation, current, options);
    }
  }

  async #send(operation: Operation, request: Fields, options: RequestOptions | undefined): Promise<unknown> {
    const url = this.#url(operation, request, options);
    const headers = new Headers({ accept: 'application/json' });
    headers.set('authorization', `Bearer ${this.#options.token}`);
    const init: RequestInit = { method: operation.method, headers };
    const body = this.#body(operation, request);
    if (body !== undefined) {
      headers.set('content-type', operation.contentType ?? 'application/json');
      init.body = JSON.stringify(body);
    }
    new Headers(this.#options.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    new Headers(options?.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    if (options?.signal !== undefined) {
      init.signal = options.signal;
    }
    const fetcher = this.#options.fetch ?? fetch;
    // NaN, say from Number() on an unset variable, would never stop a GET
    // that keeps throwing, so anything not finite takes the default.
    const requested = options?.maxRetries ?? this.#options.maxRetries ?? 2;
    const maxRetries = Number.isFinite(requested) ? requested : 2;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetcher(url, init);
      } catch (error) {
        // A thrown fetch may have reached the server, so only a request that
        // changes nothing is sent again, and never one the caller aborted.
        const aborted = options?.signal?.aborted || (error instanceof Error && error.name === 'AbortError');
        if (attempt >= maxRetries || aborted || !safeMethods.has(operation.method)) {
          throw error;
        }
        await sleep(backoff(attempt), options?.signal);
        continue;
      }
      const delay =
        attempt < maxRetries && retryable(operation.method, response) ? retryDelay(attempt, response) : undefined;
      if (delay === undefined) {
        break;
      }
      // A failed cancel, such as a reset stream, shouldn't stop the retry.
      await response.body?.cancel().catch(() => {});
      await sleep(delay, options?.signal);
    }
    options?.onResponse?.(response);
    if (response.status < 200 || response.status > 299) {
      throw await apiError(operation, response);
    }
    if (operation.response === undefined) {
      return undefined;
    }
    const text = await response.text();
    if (text === '') {
      return undefined;
    }
    let value: unknown;
    try {
      value = parse(text);
    } catch (e) {
      throw new ApiError('the response body is not valid JSON', response, text, {
        cause: e,
      });
    }
    value = unwrapEnvelope(response, value);
    return operation.response === null ? value : operation.response.decode(value);
  }

  #url(operation: Operation, request: Fields, options: RequestOptions | undefined): URL {
    const client = this.#options as unknown as Fields;
    const path = operation.route.replace(/\{([^}]+)\}/g, (_, field: string) => {
      let value = request[field];
      if (value === undefined && operation.variables?.includes(field)) {
        value = client[field];
      }
      if (value === undefined || value === null || value === '') {
        throw new TypeError(`${field} is required: set it in the request or the client options`);
      }
      return encodeURIComponent(toParam(value));
    });
    const url = new URL(this.#baseUrl + path);
    const query = url.searchParams;
    for (const [field, wire] of Object.entries(operation.query ?? {})) {
      const value = request[field];
      if (value === undefined || value === null) {
        continue;
      }
      if (!Array.isArray(value)) {
        query.append(wire, toParam(value));
      } else if (operation.joined?.includes(field)) {
        query.append(wire, value.map(toParam).join(','));
      } else {
        for (const item of value) {
          query.append(wire, toParam(item));
        }
      }
    }
    this.#options.query?.forEach((value, key) => {
      query.append(key, value);
    });
    options?.query?.forEach((value, key) => {
      query.append(key, value);
    });
    return url;
  }

  #body(operation: Operation, request: Fields): unknown {
    let body: unknown;
    if (operation.body === 'nested') {
      body = request['body'];
    } else if (operation.body === 'flat') {
      const params = paramsOf(operation);
      const fields: Fields = {};
      for (const key of Object.keys(request)) {
        if (!params.has(key)) {
          set(fields, key, request[key]);
        }
      }
      body = fields;
    }
    if (body === undefined || operation.request === undefined) {
      return body;
    }
    return operation.request.encode(body);
  }
}
