import { defineMiddleware } from 'astro:middleware';
import redirects from '../.forge/redirects.json';
import stainlessLookup from '../.forge/stainless-lookup.json';
import { isCacheablePage, PAGE_CACHE, PAGE_CACHE_CONTROL } from './page-cache.ts';
import { stainlessRedirect } from './stainless-redirects.ts';

const base = import.meta.env.BASE_URL.replace(/\/$/, '');
const moved: Record<string, string | undefined> = redirects;
const stainless: Record<string, string | undefined> = stainlessLookup;

/**
 * Section ids, alias operation URLs and moved products 302 to the pages Nimbus
 * draws. The retired Stainless site's pages, their Markdown twins and their
 * language variants 301 to theirs.
 *
 * Rendered pages are cached in Cloudflare's Worker cache, and sent with the
 * production site's browser `Cache-Control`. Any other response drops the cache
 * options a page set: a share card renders its page with `rewrite()`, and keeps
 * its own caching.
 */
export const onRequest = defineMiddleware(async ({ url, request, redirect, cache }, next) => {
  if (url.pathname.startsWith(`${base}/`)) {
    const path = url.pathname.slice(base.length);
    const target = moved[path];
    if (target) return redirect(`${base}${target}${url.search}`, 302);
    const stainlessTarget = stainlessRedirect(path, url.search, stainless);
    if (stainlessTarget) return redirect(`${base}${stainlessTarget}`, 301);
  }
  const response = await next();
  if (isCacheablePage(request, response)) {
    cache.set(PAGE_CACHE);
    response.headers.set('Cache-Control', PAGE_CACHE_CONTROL);
  } else {
    cache.set(false);
  }
  return response;
});
