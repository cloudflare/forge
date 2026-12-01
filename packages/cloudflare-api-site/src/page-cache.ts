/**
 * How long Cloudflare's Worker cache keeps a rendered page: an hour fresh, then
 * a day served stale while the Worker renders it again. Each Worker version has
 * its own cache, so a deploy starts from an empty one.
 */
export const PAGE_CACHE = { maxAge: 3600, swr: 86400 } as const;

/** The browser `Cache-Control` of the API pages on developers.cloudflare.com. */
export const PAGE_CACHE_CONTROL = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';

/**
 * Whether a response is a rendered page to cache: a successful `GET` or `HEAD`
 * that doesn't set its own `Cache-Control` or a cookie. Redirects, errors and
 * routes with their own caching, such as the share cards, are left as they are.
 */
export function isCacheablePage(request: Request, response: Response): boolean {
  return (
    (request.method === 'GET' || request.method === 'HEAD') &&
    response.status === 200 &&
    !response.headers.has('Cache-Control') &&
    !response.headers.has('Set-Cookie')
  );
}
