// @ts-check
import cloudflare from '@astrojs/cloudflare';
import nimbus, { defineConfig as defineNimbusConfig } from '@cloudflare/nimbus-docs';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';
import { forgeApi, prepareForgeSpec } from './src/forge-api.ts';
import { forgeOpenApiSource } from './src/openapi-source.ts';

function siteUrl(value = '') {
  if (!value.trim()) return 'https://docs.cf-api-docs.workers.dev';
  const url = URL.parse(value.trim());
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`SITE_URL must be an https origin such as https://developers.cloudflare.com, not "${value}"`);
  }
  return url.origin;
}

const site = siteUrl(process.env['SITE_URL']);

const internalSiteDomain = process.env['INTERNAL_SITE_DOMAIN']?.trim();
// `*.cloudflare.com` only one sub domain on purpose
const allowedDomains = [
  { protocol: 'https', hostname: '*.cloudflare.com' },
  { protocol: 'https', hostname: '**.cloudflare.dev' },
];
if (internalSiteDomain) {
  allowedDomains.push({ protocol: 'https', hostname: internalSiteDomain });
}

const { sources, spec } = forgeOpenApiSource();

const base = '/api';

const nimbusConfig = defineNimbusConfig({
  site,
  title: 'Cloudflare API',
  description:
    'Reference for every Cloudflare API endpoint: parameters, request and response schemas, permissions and code samples.',
  locale: 'en',
  github: null,
  search: false,
  rendering: { default: 'request', collections: { tooling: 'request' } },
  ...(sources ? { sources } : {}),
  api: [forgeApi(spec)],
});

export default defineConfig({
  base,
  output: 'server',
  trailingSlash: 'always',
  adapter: cloudflare({ prerenderEnvironment: 'node' }),
  security: { allowedDomains },
  vite: {
    plugins: [tailwindcss()],
  },
  integrations: [
    nimbus(nimbusConfig, {
      // Nimbus prepares the spec with this in Node; it never reaches the Worker.
      api: { api: { transform: prepareForgeSpec } },
      icons: {
        include: {
          ph: [
            'caret-down',
            'caret-right',
            'check',
            'clock',
            'copy',
            'git-branch',
            'github-logo',
            'info',
            'lightbulb',
            'list',
            'markdown-logo',
            'monitor',
            'moon',
            'pencil-simple',
            'sun',
            'warning',
            'warning-circle',
            'x',
          ],
          'simple-icons': ['go', 'python', 'terraform', 'typescript'],
        },
      },
      validateMdx: false,
      rules: {
        'nimbus/frontmatter-shape': 'error',
        'nimbus/internal-link': 'error',
      },
    }),
  ],
});
