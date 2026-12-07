import { readCfMetadata } from '../cf-metadata.ts';
import { commandCatalogSchema } from './schema.ts';

// The hand-written commands of the cf version the site depends on, so the
// tooling pages follow the `cf` pin in package.json. `handWritten` describes
// the CLI generator layout and `search` tunes `cf cli search`; neither is part
// of the docs model.
const source = readCfMetadata('hand-written-commands.json') as {
  commands: { handWritten?: unknown; search?: unknown }[];
};
const catalog = {
  ...source,
  commands: source.commands.map(({ handWritten: _handWritten, search: _search, ...command }) => command),
};

export const cfCommandCatalog = commandCatalogSchema.parse(catalog);
