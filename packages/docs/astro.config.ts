import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';
import nimbus, { defineConfig as defineNimbusConfig } from '@cloudflare/nimbus-docs';
import { tableScroll, type HastPluginDefinition } from '@cloudflare/nimbus-docs/markdown';

const REPO = 'https://github.com/cloudflare/forge';

// Gives section headings Pagefind's highest search weight.
const headingSearchWeight: HastPluginDefinition = {
  name: 'forge:heading-search-weight',
  element: {
    filter: ['h2', 'h3', 'h4'],
    visit(node) {
      return { ...node, properties: { ...node.properties, dataPagefindWeight: '10' } };
    },
  },
};

// Turns a `mermaid` code fence into the `<pre class="mermaid">` that `src/scripts/mermaid.ts` draws.
const mermaidFence: HastPluginDefinition = {
  name: 'forge:mermaid-fence',
  element: {
    filter: ['pre'],
    visit(node, ctx) {
      const [code] = node.children;
      if (code?.type !== 'element' || code.tagName !== 'code') return;
      const classes = code.properties.className;
      if (!Array.isArray(classes) || !classes.includes('language-mermaid')) return;
      return {
        type: 'element',
        tagName: 'pre',
        properties: { className: ['mermaid'] },
        children: [{ type: 'text', value: ctx.textContent(code) }],
      };
    },
  },
};

const nimbusConfig = defineNimbusConfig({
  // The canonical origin: canonical URLs, absolute OG image URLs, robots.txt,
  // the sitemap and the links in /llms.txt. Set `DOCS_SITE_URL` for any build
  // that is deployed; the fallback is only good for local work.
  site: process.env.DOCS_SITE_URL || 'http://localhost:4321',
  title: 'Forge',
  description:
    'Change your API as fast as you want without breaking the people who depend on it. Forge turns API descriptions into SDKs, CLIs, MCP servers and docs, with plugins you can write in any language.',
  locale: 'en',
  github: REPO,
  editPattern: `${REPO}/edit/main/packages/docs/{path}`,
  socialImageAlt: 'Forge documentation',
  // Groups follow the reading order of the project, not the directory tree.
  // `sidebar.order` in each page's frontmatter decides its place in a group.
  sidebar: {
    items: [
      { label: 'Start Here', autogenerate: { directory: 'start' } },
      { label: 'The Forge Approach', autogenerate: { directory: 'approach' } },
      { label: 'Core Concepts', autogenerate: { directory: 'concepts' } },
      { label: 'Writing Plugins', autogenerate: { directory: 'plugins' } },
      { label: 'Targets', autogenerate: { directory: 'targets' } },
      { label: 'Authoring OpenAPI', autogenerate: { directory: 'openapi' } },
      { label: 'Compatibility Modes', autogenerate: { directory: 'compatibility' } },
      { label: 'Guides', autogenerate: { directory: 'guides' } },
      {
        label: 'Reference',
        items: [{ autogenerate: { directory: 'reference' } }, { label: 'Releases', link: `${REPO}/releases` }],
      },
    ],
  },
});

export default defineConfig({
  output: 'static',
  // Every page is prerendered. The adapter is here because `cf` builds an Astro site through
  // it: it writes the Build Output that `cf deploy` uploads, with the pages as assets. Images are
  // optimized at build time and the site keeps no sessions, so the Worker has no bindings beyond
  // its assets.
  adapter: cloudflare({ prerenderEnvironment: 'node', imageService: 'compile' }),
  session: false,
  vite: {
    plugins: [tailwindcss()],
  },
  // Pull the next page into the HTTP cache while the pointer rests on its
  // link. `public/_headers` gives pages a minute of freshness so the
  // prefetched copy is reused on the click.
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },
  // Leaves `mermaid` fences unhighlighted, for `mermaidFence`.
  markdown: {
    syntaxHighlight: { type: 'shiki', excludeLangs: ['mermaid'] },
  },
  integrations: [
    nimbus(nimbusConfig, {
      // Frontmatter has to validate for a page to render, and a broken
      // internal link is a 404 for a reader: both are errors. `nimbus-docs
      // lint`, which the `build` script runs after building, reports them.
      rules: {
        'nimbus/frontmatter-shape': 'error',
        'nimbus/internal-link': 'error',
      },
      markdown: {
        // Wide tables scroll instead of overflowing the measure.
        hastPlugins: [tableScroll(), headingSearchWeight, mermaidFence],
        features: { headingAttributes: true },
      },
    }),
  ],
});
