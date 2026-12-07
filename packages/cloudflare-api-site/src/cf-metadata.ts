import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Reads one of the command metadata files the cf package ships in
 * `dist/_meta/`, such as `commands.json` (every command, with the positionals
 * and options `cf <command> --help` shows) or `hand-written-commands.json`.
 * The package doesn't export them, so they are read from its directory.
 */
export function readCfMetadata(file: string): unknown {
  const packageJson = createRequire(import.meta.url).resolve('cf/package.json');
  return JSON.parse(readFileSync(join(dirname(packageJson), 'dist', '_meta', file), 'utf8'));
}
