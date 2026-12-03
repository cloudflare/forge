import { defineMiddleware } from 'astro:middleware';
import redirects from '../.forge/redirects.json';
import stainlessLookup from '../.forge/stainless-lookup.json';
import { isCacheablePage, PAGE_CACHE, PAGE_CACHE_CONTROL } from './page-cache.ts';
import { stainlessResponse } from './stainless-redirects.ts';

const base = import.meta.env.BASE_URL.replace(/\/$/, '');
const moved: Record<string, string | undefined> = redirects;
const stainless: Record<string, string | null | undefined> = stainlessLookup;

/**
 * Section ids, alias operation URLs and moved products 302 to the pages Nimbus
 * draws. The retired Stainless site's pages, their Markdown twins and their
 * language variants 301 to theirs, or answer 410 Gone with the not-found page
 * when nothing today stands for them.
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
    const stainlessAnswer = stainlessResponse(path, url.search, stainless);
    if (stainlessAnswer?.status === 301) return redirect(`${base}${stainlessAnswer.location}`, 301);
    if (stainlessAnswer?.status === 410) return gone(url);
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

/**
 * 410 Gone, with the prerendered not-found page the adapter serves for a 404.
 * Imported on demand: pages prerender in Node, which has no `cloudflare:workers`.
 */
async function gone(url: URL): Promise<Response> {
  const { env } = await import('cloudflare:workers');
  const assets = (env as { ASSETS?: { fetch: (url: URL) => Promise<Response> } }).ASSETS;
  const page = await assets?.fetch(new URL(`${base}/404`, url));
  if (!page?.ok) return new Response('Gone', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  // The page's own validators (ETag, Last-Modified) would describe the 404, not this URL.
  const headers = new Headers();
  for (const name of ['Content-Type', 'Cache-Control']) {
    const value = page.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(page.body, { status: 410, statusText: 'Gone', headers });
}
