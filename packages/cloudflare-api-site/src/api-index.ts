import { getApiRoot } from '@cloudflare/nimbus-docs/runtime';
import type { ApiIndexSection } from '@cloudflare/nimbus-docs/api';

type Context = Parameters<typeof getApiRoot>[0];
type Index = Map<string, ApiIndexSection>;

const indexes = new Map<string, Promise<Index>>();
import.meta.hot?.on('astro:content-changed', () => indexes.clear());

async function readIndex(context: Context, collection: string, version: string | null): Promise<Index> {
  const root = await getApiRoot(context, { collection, version });
  const index: Index = new Map();
  const walk = (sections: ApiIndexSection[]) => {
    for (const section of sections) {
      index.set(section.ref.href, section);
      walk(section.sections);
    }
  };
  walk(root?.index.groups.flatMap((group) => group.sections) ?? []);
  return index;
}

/**
 * Every section of the API index by its page's `href`, each with its endpoints and resources.
 * Read once per version and kept.
 */
export async function apiIndex(context: Context, collection: string, version: string | null): Promise<Index> {
  const key = `${collection}@${version ?? ''}`;
  let index = indexes.get(key);
  if (!index) {
    index = readIndex(context, collection, version);
    indexes.set(key, index);
    index.catch(() => indexes.delete(key));
  }
  return index;
}
