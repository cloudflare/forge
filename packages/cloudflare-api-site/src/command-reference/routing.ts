import type { CommandMetadata } from './schema.ts';

const TOOLING_SEGMENT = 'tooling';

export interface CommandProductRoute {
  id: string;
  slug: string;
}

export const TOOLING_DIRECTORY_HREF = `/${TOOLING_SEGMENT}/`;

export const TOOLING_DIRECTORY = {
  title: 'Developer Tooling',
  description: 'Reference for commands implemented directly by the cf CLI.',
};

export function commandId(command: Pick<CommandMetadata, 'fullPath'>): string {
  return command.fullPath.join('/');
}

export function commandHref(command: Pick<CommandMetadata, 'fullPath'>): string {
  return `/${TOOLING_SEGMENT}/${command.fullPath.map(encodeURIComponent).join('/')}/`;
}

export function assertToolingRouteNamespace(products: readonly CommandProductRoute[]): void {
  const conflict = products.find((product) => product.slug === TOOLING_SEGMENT);
  if (conflict) throw new Error(`API product "${conflict.id}" conflicts with the /${TOOLING_SEGMENT}/ route`);
}

export function commandTitle(command: Pick<CommandMetadata, 'name'>): string {
  return command.name
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}
