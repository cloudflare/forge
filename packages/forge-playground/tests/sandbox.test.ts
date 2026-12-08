import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { CliSandboxService, tokenizeShellCommand } from '../ui/cli_sandbox.ts';
import { parsePlaygroundConfig } from '../ui/config.ts';
import {
  selectPreviewFile,
  renderFilePreviewHtml,
  renderJsonPreviewHtml,
  renderMarkdownPreviewHtml,
} from '../ui/preview_sandbox.ts';
import {
  CAPNWEB_AMBIENT_DTS,
  CLI_MANIFEST_PATH,
  parseSandboxConfig,
  resolvePluginSandbox,
  SANDBOX_MANIFEST_PATH,
} from '../ui/sandbox.ts';
import type { PlaygroundFileEntry } from '../ui/arena.ts';
import { buildDefaultScratchpadCode, TsScratchpadService } from '../ui/ts_scratchpad.ts';

function fakeFile(path: string, content: string, status: PlaygroundFileEntry['status'] = 'added'): PlaygroundFileEntry {
  return {
    path,
    status,
    addedLines: content.split('\n').length,
    removedLines: 0,
    contentByteLen: content.length,
    beforeByteLen: 0,
    getContent: () => content,
    getBeforeContent: () => undefined,
  };
}

describe('parseSandboxConfig & parsePlaygroundConfig sandbox integration', () => {
  it('parses valid typescript, preview, and cli sandbox configs and rejects invalid fields', () => {
    assert.equal(parseSandboxConfig(null), undefined);
    assert.equal(parseSandboxConfig({ kind: 'unknown' }), undefined);

    const cli = parseSandboxConfig({
      kind: 'cli',
      label: 'Try Acme CLI',
      cli: {
        binName: 'acme',
        defaultBaseUrl: 'https://api.acme.example/v1',
        authHeader: 'X-Api-Key',
        authEnvVar: 'ACME_API_KEY',
      },
    });
    assert.deepEqual(cli, {
      kind: 'cli',
      label: 'Try Acme CLI',
      cli: {
        binName: 'acme',
        defaultBaseUrl: 'https://api.acme.example/v1',
        authHeader: 'X-Api-Key',
        authEnvVar: 'ACME_API_KEY',
      },
    });

    // Rejects javascript: base URLs and unsafe bin/header/env names
    const sanitized = parseSandboxConfig({
      kind: 'cli',
      cli: {
        binName: 'bad bin; rm -rf',
        defaultBaseUrl: 'javascript:alert(1)',
        authHeader: 'Bad Header\r\nEvil: 1',
        authEnvVar: '123-INVALID',
      },
    });
    assert.deepEqual(sanitized, { kind: 'cli' });
  });

  it('preserves sandbox descriptor on playground.config.json plugins', () => {
    const config = parsePlaygroundConfig(
      {
        plugins: [
          {
            id: 'acme-cli',
            label: 'Acme CLI',
            url: '/plugins/acme.wasm',
            sandbox: {
              kind: 'cli',
              label: 'Try Acme CLI',
              cli: { binName: 'acme' },
            },
          },
        ],
      },
      'https://playground.example.com/playground.config.json',
    );
    assert.equal(config.plugins.length, 1);
    assert.deepEqual(config.plugins[0]?.sandbox, {
      kind: 'cli',
      label: 'Try Acme CLI',
      cli: { binName: 'acme' },
    });
  });
});

describe('resolvePluginSandbox', () => {
  it('resolves built-in TypeScript SDK, Capn Web RPC, and IR Inspector sandboxes', () => {
    const tsSandbox = resolvePluginSandbox({
      pluginId: 0,
      configPluginId: null,
      files: [],
      hasForgeIr: true,
    });
    assert.equal(tsSandbox?.kind, 'typescript');
    assert.equal(tsSandbox?.source, 'builtin');
    assert.equal(tsSandbox?.label, 'Try in TS');

    const capnSandbox = resolvePluginSandbox({
      pluginId: 1,
      configPluginId: null,
      files: [],
      hasForgeIr: true,
    });
    assert.equal(capnSandbox?.kind, 'typescript');
    assert.equal(capnSandbox?.source, 'builtin');
    assert.equal(capnSandbox?.label, "Try Cap'n Web");
    assert.equal(capnSandbox?.typescript?.mountTsSdkPrefix, '/_sdk');
    assert.deepEqual(capnSandbox?.typescript?.moduleAliases, { '#sdk': '/_sdk' });
    assert.equal(capnSandbox?.typescript?.ambientDts, CAPNWEB_AMBIENT_DTS);

    const irSandbox = resolvePluginSandbox({
      pluginId: 2,
      configPluginId: null,
      files: [],
      hasForgeIr: true,
    });
    assert.equal(irSandbox?.kind, 'preview');
    assert.equal(irSandbox?.source, 'builtin');
    assert.equal(irSandbox?.label, 'Explore IR');
    assert.equal(irSandbox?.preview?.defaultTab, 'ir');
  });

  it('auto-detects CLI, TypeScript (with shims), Markdown/JSON Preview, and IR fallback for arbitrary plugins', () => {
    const cliAuto = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: 'custom-cli',
      files: [
        fakeFile('package.json', JSON.stringify({ name: '@acme/cli', bin: { acme: './dist/cli.js' } })),
        fakeFile('src/commands/pets/list.ts', 'export const cmd = {};'),
      ],
      hasForgeIr: true,
    });
    assert.equal(cliAuto?.kind, 'cli');
    assert.equal(cliAuto?.source, 'auto');
    assert.equal(cliAuto?.cli?.binName, 'acme');

    const tsCapnAuto = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      files: [
        fakeFile(
          'pets/server.ts',
          'import { RpcTarget } from "capnweb";\nimport type * as sdk from "#sdk/pets/client.ts";\nexport class PetsApi extends RpcTarget {}',
        ),
      ],
      hasForgeIr: true,
    });
    assert.equal(tsCapnAuto?.kind, 'typescript');
    assert.equal(tsCapnAuto?.source, 'auto');
    assert.equal(tsCapnAuto?.typescript?.mountTsSdkPrefix, '/_sdk');
    assert.equal(tsCapnAuto?.typescript?.ambientDts, CAPNWEB_AMBIENT_DTS);

    const mdAuto = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      files: [fakeFile('README.md', '# Hello')],
      hasForgeIr: true,
    });
    assert.equal(mdAuto?.kind, 'preview');
    assert.equal(mdAuto?.preview?.defaultTab, 'rendered');

    const irFallback = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      files: [fakeFile('src/client.go', 'package client')],
      hasForgeIr: true,
    });
    assert.equal(irFallback?.kind, 'preview');
    assert.equal(irFallback?.preview?.defaultTab, 'ir');

    const none = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      files: [],
      hasForgeIr: false,
    });
    assert.equal(none, null);
  });

  it('honors precedence: config > exported custom sandbox > emitted manifest > auto-detect', () => {
    const manifestFile = fakeFile(
      SANDBOX_MANIFEST_PATH,
      JSON.stringify({ kind: 'preview', label: 'Manifest Preview' }),
    );
    const fromManifest = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      files: [fakeFile('index.ts', 'export const x = 1;'), manifestFile],
      hasForgeIr: true,
    });
    assert.equal(fromManifest?.source, 'manifest');
    assert.equal(fromManifest?.label, 'Manifest Preview');

    const fromExport = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: null,
      exportedSandbox: { kind: 'cli', label: 'Exported CLI', cli: { binName: 'exp' } },
      files: [manifestFile],
      hasForgeIr: true,
    });
    assert.equal(fromExport?.source, 'export');
    assert.equal(fromExport?.label, 'Exported CLI');

    const fromConfig = resolvePluginSandbox({
      pluginId: 3,
      configPluginId: 'hosted-cli',
      configSandbox: { kind: 'cli', label: 'Config CLI', cli: { binName: 'cfg' } },
      exportedSandbox: { kind: 'preview', label: 'Exported Preview' },
      files: [manifestFile],
      hasForgeIr: true,
    });
    assert.equal(fromConfig?.source, 'config');
    assert.equal(fromConfig?.label, 'Config CLI');
    assert.equal(fromConfig?.cli?.binName, 'cfg');
  });
});

describe('TsScratchpadService generalized ambientDts & moduleAliases', () => {
  it('typechecks Capn Web RPC server files importing capnweb and #sdk with zero errors', () => {
    const svc = new TsScratchpadService(ts as unknown as Parameters<typeof TsScratchpadService>[0]);
    const entries = [
      {
        path: 'options.ts',
        status: 'added' as const,
        getContent: () =>
          'import type { RequestOptions } from "#sdk";\nexport interface Options { query?: Record<string, string>; }\nexport function requestOptions(options: Options | undefined): RequestOptions | undefined { return options; }',
      },
      {
        path: '_sdk/index.ts',
        status: 'added' as const,
        getContent: () =>
          'export interface RequestOptions { query?: Record<string, string>; }\nexport class Client { constructor(public baseUrl: string) {} }',
      },
      {
        path: '_sdk/pets/client.ts',
        status: 'added' as const,
        getContent: () =>
          'import type { RequestOptions } from "../index.ts";\nexport class PetsClient { async list(_opts?: RequestOptions): Promise<string[]> { return []; } }',
      },
      {
        path: 'pets/server.ts',
        status: 'added' as const,
        getContent: () =>
          'import { RpcTarget } from "capnweb";\nimport { PetsClient } from "#sdk/pets/client.ts";\nimport { type Options, requestOptions } from "../options.ts";\nexport class PetsApi extends RpcTarget {\n  readonly #client: PetsClient;\n  constructor(client: PetsClient) {\n    super();\n    this.#client = client;\n  }\n  list(options?: Options): Promise<string[]> { return this.#client.list(requestOptions(options)); }\n}',
      },
    ];
    svc.updateSdkEntries(entries, 'standalone', {
      ambientDts: CAPNWEB_AMBIENT_DTS,
      moduleAliases: { '#sdk': '/_sdk' },
    });
    const starter = buildDefaultScratchpadCode(
      'pets/server.ts',
      { entries, changedPaths: new Set(['pets/server.ts']) },
      false,
      { label: "Try Cap'n Web" },
    );
    assert.match(starter, /newHttpBatchRpcSession/);
    assert.match(starter, /PetsApi/);
    assert.match(starter, /typeof rpc\.list/);
    assert.doesNotMatch(starter, /typeof rpc\.super/);
    svc.setPlaygroundCode(starter);
    const { diagnostics } = svc.check();
    assert.deepEqual(diagnostics, []);
    svc.dispose();
  });

  it('generates generic starter code for non-SDK TypeScript plugins', () => {
    const entries = [
      {
        path: 'types.ts',
        status: 'added' as const,
        getContent: () =>
          'export interface Widget { id: string; }\nexport function makeWidget(): Widget { return { id: "1" }; }',
      },
    ];
    const starter = buildDefaultScratchpadCode('types.ts', { entries, changedPaths: new Set(['types.ts']) }, false, {
      label: 'Try Custom TS',
    });
    assert.match(starter, /makeWidget/);
    assert.match(starter, /Widget/);
  });
});

describe('preview_sandbox safe rendering', () => {
  it('renders markdown safely without raw HTML injection or javascript: links', () => {
    const md = [
      '# Title <script>alert(1)</script>',
      '',
      'Safe [docs](https://example.com/docs) and bad [xss](javascript:alert(1)).',
      '',
      '| Method | Path |',
      '| --- | --- |',
      '| `GET` | `/pets` |',
    ].join('\n');
    const html = renderMarkdownPreviewHtml(md);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /href="https:\/\/example\.com\/docs"/);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.doesNotMatch(html, /<a[^>]+javascript:/i);
    assert.match(html, /<table class="pv-table">/);
  });

  it('renders interactive JSON tree and picks preferred preview files', () => {
    const jsonHtml = renderJsonPreviewHtml('{"pets":[{"id":"p1"}]}');
    assert.match(jsonHtml, /pv-json-tree/);
    assert.match(jsonHtml, />"pets"</);

    const files = [
      fakeFile('src/index.ts', 'export {};'),
      fakeFile('IR_OVERVIEW.md', '# Overview'),
      fakeFile('schema.json', '{"a":1}'),
    ];
    assert.equal(selectPreviewFile(files[0]!, files)?.path, 'IR_OVERVIEW.md');
    assert.equal(selectPreviewFile(files[2]!, files)?.path, 'schema.json');

    const resolved = resolvePluginSandbox({
      pluginId: 2,
      configPluginId: null,
      files,
      hasForgeIr: true,
    });
    assert.ok(resolved);
    const rendered = renderFilePreviewHtml(files[1]!, resolved);
    assert.match(rendered, /IR_OVERVIEW\.md/);
    assert.match(rendered, /<h1 class="pv-h pv-h1">Overview<\/h1>/);
  });
});

describe('cli_sandbox generic dry-run simulator', () => {
  it('tokenizes shell quotes and escapes cleanly', () => {
    const ok = tokenizeShellCommand(`acme pets create --name "Fluffy Dog" --tag 'v1'`);
    assert.equal(ok.error, undefined);
    assert.deepEqual(
      ok.tokens.map((t) => t.value),
      ['acme', 'pets', 'create', '--name', 'Fluffy Dog', '--tag', 'v1'],
    );
    const bad = tokenizeShellCommand(`acme pets --name "unterminated`);
    assert.match(bad.error ?? '', /Unterminated/);
  });

  it('evaluates manifest-driven CLI commands with zero vendor-specific defaults', () => {
    const cli = new CliSandboxService();
    const manifest = JSON.stringify({
      binName: 'acme',
      defaultBaseUrl: 'https://api.acme.example/v1',
      authHeader: 'Authorization',
      authEnvVar: 'ACME_TOKEN',
      commands: [
        {
          command: 'pets get',
          summary: 'Fetch a pet by ID',
          method: 'GET',
          path: '/pets/{pet_id}',
          positionals: [{ name: 'pet_id', type: 'string', required: true }],
          options: [
            {
              name: 'format',
              origin: 'query',
              type: 'string',
              choices: ['short', 'full'],
            },
          ],
        },
        {
          command: 'pets delete',
          summary: 'Delete a pet',
          method: 'DELETE',
          path: '/pets/{pet_id}',
          confirmation: 'Confirm deleting this pet',
          positionals: [{ name: 'pet_id', type: 'string', required: true }],
        },
      ],
    });
    cli.updateModel(null, { commandsJsonPath: CLI_MANIFEST_PATH }, manifest);
    assert.equal(cli.getBinName(), 'acme');

    const dry = cli.evaluate('acme pets get pet-42 --format full --json');
    assert.equal(dry.kind, 'dry-run');
    if (dry.kind === 'dry-run') {
      assert.equal(dry.http.method, 'GET');
      assert.equal(dry.http.url, 'https://api.acme.example/v1/pets/pet-42?format=full');
      assert.match(dry.http.curlSnippet, /\$ACME_TOKEN/);
      assert.doesNotMatch(dry.http.curlSnippet, /CLOUDFLARE/i);
      assert.equal(dry.jsonFlag, true);
    }

    const badChoice = cli.evaluate('acme pets get pet-42 --format bogus');
    assert.equal(badChoice.kind, 'dry-run');
    if (badChoice.kind === 'dry-run') {
      assert.match(badChoice.errors[0] ?? '', /Invalid value/);
    }

    const confirmWarn = cli.evaluate('acme pets delete pet-42');
    assert.equal(confirmWarn.kind, 'dry-run');
    if (confirmWarn.kind === 'dry-run') {
      assert.equal(confirmWarn.forceBypassed, false);
      assert.match(confirmWarn.warnings[0] ?? '', /--force/);
    }

    const typo = cli.evaluate('acme pets gt');
    assert.equal(typo.kind, 'error');
    if (typo.kind === 'error') {
      assert.equal(typo.suggestion, 'get');
    }

    const comps = cli.getCompletions('acme pets ', 'acme pets '.length);
    assert.ok(comps.some((c) => c.label === 'get'));
    assert.ok(comps.some((c) => c.label === 'delete'));
  });
});
