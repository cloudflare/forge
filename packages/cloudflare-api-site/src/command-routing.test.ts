import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandDirectoryMarkdown, commandMarkdown } from './command-markdown.ts';
import { cfCommandCatalog } from './command-reference/cf-commands.ts';
import { assertToolingRouteNamespace, commandHref, commandTitle } from './command-reference/routing.ts';
import type { CommandCatalog, CommandMetadata } from './command-reference/schema.ts';
import { toolingLoader } from './command-reference/tooling-loader.ts';

const command = (fullPath: string[], extra: Partial<CommandMetadata> = {}): CommandMetadata => ({
  command: `cf ${fullPath.join(' ')}`,
  name: fullPath.at(-1)!,
  fullPath,
  description: 'Glob for migration files. Defaults to "<dir>/*.sql"; the table is d1_migrations.',
  usage: `cf ${fullPath.join(' ')}`,
  arguments: [],
  options: [],
  category: 'action',
  ...extra,
});

type Entry = { id: string; data: Record<string, unknown>; body: string; filePath: string };

async function load(catalog: CommandCatalog, entries = new Map<string, Entry>()) {
  await toolingLoader(
    () => catalog,
    (commands) => commands.filter((item) => item.fullPath[0] !== 'd1'),
  ).load({
    generateDigest: () => 'digest',
    store: {
      clear: () => entries.clear(),
      set: (entry: Entry) => entries.set(entry.id, entry),
    },
  } as never);
  return entries;
}

test('every command is a page under /tooling/, at its command path', () => {
  assert.equal(commandHref({ fullPath: ['deploy'] }), '/tooling/deploy/');
  assert.equal(commandHref({ fullPath: ['d1', 'migrations', 'apply'] }), '/tooling/d1/migrations/apply/');
});

test('command titles humanize kebab and snake case names', () => {
  assert.equal(commandTitle({ name: 'set-value' }), 'Set Value');
  assert.equal(commandTitle({ name: 'who_am_i' }), 'Who Am I');
});

test('the tooling namespace rejects a colliding API product', () => {
  assert.throws(() => assertToolingRouteNamespace([{ id: 'Tools', slug: 'tooling' }]), /conflicts/);
  assert.doesNotThrow(() => assertToolingRouteNamespace([{ id: 'd1', slug: 'd1' }]));
});

test('the loader stores the directory and each visible command as Markdown pages', async () => {
  const entries = await load({
    ...cfCommandCatalog,
    commands: [command(['deploy']), command(['d1', 'migrations', 'apply']), command(['tools'], { hideCommand: true })],
  });
  assert.deepEqual([...entries.keys()], ['index', 'deploy', 'd1/migrations/apply']);
  assert.equal(entries.get('d1/migrations/apply')?.filePath, 'tooling/d1/migrations/apply.md');
  assert.match(entries.get('d1/migrations/apply')!.body, /"<dir>\/\*\.sql"; the table is d1_migrations\./);
  const directory = entries.get('index')!.body;
  assert.match(directory, /\[`cf deploy`\]\(\/tooling\/deploy\/index\.md\)/);
  assert.doesNotMatch(directory, /cf d1/);
});

test('a command hidden or removed since the last load leaves no page', async () => {
  const entries = new Map<string, Entry>();
  await load({ ...cfCommandCatalog, commands: [command(['deploy']), command(['dev']), command(['build'])] }, entries);
  assert.deepEqual([...entries.keys()], ['index', 'deploy', 'dev', 'build']);
  await load(
    { ...cfCommandCatalog, commands: [command(['deploy']), command(['dev'], { hideCommand: true })] },
    entries,
  );
  assert.deepEqual([...entries.keys()], ['index', 'deploy']);
});

test('a command that would replace a tooling page fails the load', async () => {
  await assert.rejects(load({ ...cfCommandCatalog, commands: [command(['index'])] }), /would replace/);
  await assert.rejects(load({ ...cfCommandCatalog, commands: [command(['auth', 'index'])] }), /would replace/);
});

test('a command page lists its usage, arguments and options', () => {
  const markdown = commandMarkdown(
    command(['d1', 'migrations', 'apply'], {
      usage: 'cf d1 migrations apply <database>',
      arguments: [{ name: 'database', position: 0, type: 'string', required: true, description: 'D1 database ID' }],
      options: [{ name: 'dir', type: 'string', required: false, description: 'Directory', default: './migrations' }],
    }),
  );
  assert.match(markdown, /^```sh\ncf d1 migrations apply <database>\n```/);
  assert.match(markdown, /## Arguments\n\n- `<database>` \(string, required\) — D1 database ID/);
  assert.match(markdown, /## Options\n\n- `--dir` \(string, optional\) — Directory\n {2}- default: `".\/migrations"`/);
  assert.match(
    commandDirectoryMarkdown([command(['auth', 'login'])], { auth: 'Manage auth.' }),
    /## Auth\n\nManage auth\./,
  );
});
