import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EMPTY_PLAYGROUND_CONFIG, parsePlaygroundConfig, resolvePluginQueryParam } from '../ui/config.ts';

describe('parsePlaygroundConfig', () => {
  const configHref = 'https://playground.example.com/playground/playground.config.json';

  it('returns empty config for empty or malformed payloads', () => {
    assert.deepEqual(parsePlaygroundConfig(null, configHref), EMPTY_PLAYGROUND_CONFIG);
    assert.deepEqual(parsePlaygroundConfig({}, configHref), EMPTY_PLAYGROUND_CONFIG);
    assert.deepEqual(parsePlaygroundConfig({ plugins: 'nope' }, configHref), EMPTY_PLAYGROUND_CONFIG);
  });

  it('accepts valid same-origin plugins and resolves relative URLs against configHref', () => {
    const config = parsePlaygroundConfig(
      {
        plugins: [
          { id: 'cli', label: 'CLI Plugin', url: '/plugins/cli.wasm', default: true },
          { id: 'docs', label: 'Docs Plugin', url: './plugins/docs.wasm', default: true },
        ],
      },
      configHref,
    );

    assert.deepEqual(config, {
      plugins: [
        {
          id: 'cli',
          label: 'CLI Plugin',
          url: 'https://playground.example.com/plugins/cli.wasm',
          default: true,
        },
        {
          id: 'docs',
          label: 'Docs Plugin',
          url: 'https://playground.example.com/playground/plugins/docs.wasm',
        },
      ],
    });
  });

  it('rejects cross-origin, non-HTTP(S), incomplete, and duplicate plugin entries', () => {
    const config = parsePlaygroundConfig(
      {
        plugins: [
          { id: 'evil', label: 'Evil', url: 'https://evil.example.net/plugin.wasm' },
          { id: 'js', label: 'JS', url: 'javascript:alert(1)' },
          { id: '', label: 'Empty ID', url: '/plugins/a.wasm' },
          { id: 'good', label: 'Good', url: '/plugins/good.wasm' },
          { id: 'good', label: 'Duplicate', url: '/plugins/dup.wasm' },
        ],
      },
      configHref,
    );

    assert.deepEqual(config, {
      plugins: [
        {
          id: 'good',
          label: 'Good',
          url: 'https://playground.example.com/plugins/good.wasm',
        },
      ],
    });
  });
});

describe('resolvePluginQueryParam', () => {
  const pageHref = 'https://playground.example.com/playground/';
  const config = parsePlaygroundConfig(
    {
      plugins: [{ id: 'cli', label: 'CLI Plugin', url: '/plugins/cli.wasm', default: true }],
    },
    'https://playground.example.com/playground/playground.config.json',
  );

  it('matches configured plugin by id or resolved URL', () => {
    assert.deepEqual(resolvePluginQueryParam('cli', pageHref, config), {
      kind: 'config',
      plugin: config.plugins[0],
    });
    assert.deepEqual(resolvePluginQueryParam('/plugins/cli.wasm', pageHref, config), {
      kind: 'config',
      plugin: config.plugins[0],
    });
  });

  it('classifies same-origin relative and absolute URLs as same-origin', () => {
    assert.deepEqual(resolvePluginQueryParam('/plugins/other.wasm', pageHref, config), {
      kind: 'same-origin',
      url: 'https://playground.example.com/plugins/other.wasm',
    });
    assert.deepEqual(resolvePluginQueryParam('https://playground.example.com/custom.wasm', pageHref, config), {
      kind: 'same-origin',
      url: 'https://playground.example.com/custom.wasm',
    });
  });

  it('classifies third-party URLs as cross-origin with exact origin', () => {
    assert.deepEqual(resolvePluginQueryParam('https://cdn.other.dev/my-plugin.wasm?v=1', pageHref, config), {
      kind: 'cross-origin',
      url: 'https://cdn.other.dev/my-plugin.wasm?v=1',
      origin: 'https://cdn.other.dev',
    });
  });

  it('rejects empty and non-HTTP(S) schemes', () => {
    assert.equal(resolvePluginQueryParam('   ', pageHref, config).kind, 'invalid');
    assert.equal(resolvePluginQueryParam('javascript:alert(1)', pageHref, config).kind, 'invalid');
    assert.equal(resolvePluginQueryParam('data:application/wasm;base64,AA==', pageHref, config).kind, 'invalid');
  });
});
