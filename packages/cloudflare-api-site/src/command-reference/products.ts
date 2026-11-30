import products from '../../.forge/products.json';
import type { CommandProductRoute } from './routing.ts';
import type { CommandMetadata } from './schema.ts';

export const commandProducts: readonly (CommandProductRoute & { title: string })[] = products;

const productIds = new Set(commandProducts.map((product) => product.id));

export function commandProduct(command: CommandMetadata) {
  return commandProducts.find((product) => product.id === command.fullPath[0]);
}

export function directoryCommands(commands: readonly CommandMetadata[]): readonly CommandMetadata[] {
  return commands.filter((command) => !productIds.has(command.fullPath[0]!));
}
