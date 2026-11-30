import { getCollection } from 'astro:content';
import type { CommandMetadata } from './schema.ts';

export interface ToolingCatalog {
  commands: readonly CommandMetadata[];
  groups: Readonly<Record<string, string>>;
}

let catalog: ToolingCatalog | undefined;

export async function getToolingCatalog(): Promise<ToolingCatalog> {
  if (catalog) return catalog;
  const entries = await getCollection('tooling');
  catalog = {
    commands: entries.flatMap((entry) => (entry.data.command ? [entry.data.command] : [])),
    groups: entries.find((entry) => entry.id === 'index')?.data.groups ?? {},
  };
  return catalog;
}
