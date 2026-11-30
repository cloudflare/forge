import { defineCollection } from 'astro:content';
import { withNimbusMarkdown } from '@cloudflare/nimbus-docs/content';
import { cfCommandCatalog } from './command-reference/cf-commands.ts';
import { directoryCommands } from './command-reference/products.ts';
import { toolingLoader } from './command-reference/tooling-loader.ts';

export const collections = {
  tooling: defineCollection({ loader: withNimbusMarkdown(toolingLoader(() => cfCommandCatalog, directoryCommands)) }),
};
