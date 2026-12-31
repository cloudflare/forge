import type { Loader } from 'astro/loaders';
import { z } from 'astro/zod';
import { commandDirectoryMarkdown, commandMarkdown } from '../command-markdown.ts';
import { commandId, commandTitle, TOOLING_DIRECTORY } from './routing.ts';
import { type CommandCatalog, type CommandMetadata, commandMetadataSchema } from './schema.ts';

const toolingEntrySchema = z.object({
  title: z.string(),
  description: z.string(),
  command: commandMetadataSchema.optional(),
  groups: z.record(z.string(), z.string()).optional(),
});

export function toolingLoader(
  catalog: () => CommandCatalog,
  directoryCommands: (commands: readonly CommandMetadata[]) => readonly CommandMetadata[],
): Loader {
  return {
    name: 'cf-tooling',
    schema: toolingEntrySchema,
    async load(context) {
      const { commands, descriptions } = catalog();
      const visible = commands.filter((command) => command.hideCommand !== true);
      const entries: { id: string; data: z.infer<typeof toolingEntrySchema>; body: string }[] = [
        {
          id: 'index',
          data: { ...TOOLING_DIRECTORY, groups: descriptions },
          body: commandDirectoryMarkdown(directoryCommands(visible), descriptions),
        },
        ...visible.map((command) => {
          const id = commandId(command);
          if (id === 'index' || id.endsWith('/index')) {
            throw new Error(`cf command "${command.command}" would replace a tooling page`);
          }
          return {
            id,
            data: { title: commandTitle(command), description: command.description, command },
            body: commandMarkdown(command),
          };
        }),
      ];
      context.store.clear();
      for (const entry of entries) {
        context.store.set({ ...entry, filePath: `tooling/${entry.id}.md`, digest: context.generateDigest(entry) });
      }
    },
  };
}
