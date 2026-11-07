import { defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'forge-playground',
    compatibilityDate: '2026-10-06',
    previewUrls: true,
    observability: {
      enabled: true,
    },
  },
});
