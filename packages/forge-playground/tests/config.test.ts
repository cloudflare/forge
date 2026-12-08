import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAuthLoginHref,
  EMPTY_PLAYGROUND_CONFIG,
  isProtectedAuthUrl,
  parsePlaygroundAuthClaim,
  parsePlaygroundAuthStatus,
  parsePlaygroundConfig,
  resolvePluginQueryParam,
} from '../ui/config.ts';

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
  it('parses valid same-origin auth config and rejects cross-origin auth endpoints', () => {
    const valid = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          statusUrl: '/auth/status',
          loginUrl: '/auth/login',
          logoutUrl: '/auth/logout',
          label: 'SSO',
          protectedPathPrefixes: ['/private/', '/private/', '//evil.com', 'relative/nope'],
        },
      },
      configHref,
    );
    assert.deepEqual(valid, {
      plugins: [],
      auth: {
        statusUrl: 'https://playground.example.com/auth/status',
        loginUrl: 'https://playground.example.com/auth/login',
        logoutUrl: 'https://playground.example.com/auth/logout',
        label: 'SSO',
        protectedPathPrefixes: ['/private/'],
      },
    });

    const crossOriginAuth = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          statusUrl: 'https://evil.example.net/auth/status',
          loginUrl: '/auth/login',
        },
      },
      configHref,
    );
    assert.deepEqual(crossOriginAuth, EMPTY_PLAYGROUND_CONFIG);

    const crossOriginLogout = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          statusUrl: '/auth/status',
          loginUrl: '/auth/login',
          logoutUrl: 'https://evil.example.net/auth/logout',
        },
      },
      configHref,
    );
    assert.deepEqual(crossOriginLogout, EMPTY_PLAYGROUND_CONFIG);
  });
  it('parses valid same-origin baseline config and rejects cross-origin or invalid URLs', () => {
    const valid = parsePlaygroundConfig(
      {
        plugins: [],
        baseline: {
          url: '/baselines/api.json.gz',
          label: '  Cloudflare API  ',
        },
      },
      configHref,
    );
    assert.deepEqual(valid, {
      plugins: [],
      baseline: {
        url: 'https://playground.example.com/baselines/api.json.gz',
        label: 'Cloudflare API',
      },
    });

    const relativeWithoutLabel = parsePlaygroundConfig(
      {
        plugins: [],
        baseline: {
          url: './openapi.json',
        },
      },
      configHref,
    );
    assert.deepEqual(relativeWithoutLabel, {
      plugins: [],
      baseline: {
        url: 'https://playground.example.com/playground/openapi.json',
      },
    });

    const crossOrigin = parsePlaygroundConfig(
      {
        plugins: [],
        baseline: {
          url: 'https://evil.example.net/openapi.json',
          label: 'Evil',
        },
      },
      configHref,
    );
    assert.deepEqual(crossOrigin, EMPTY_PLAYGROUND_CONFIG);

    const invalidScheme = parsePlaygroundConfig(
      {
        plugins: [],
        baseline: {
          url: 'javascript:alert(1)',
        },
      },
      configHref,
    );
    assert.deepEqual(invalidScheme, EMPTY_PLAYGROUND_CONFIG);
  });

  it('parses valid same-origin examples and rejects cross-origin, duplicate, or invalid entries', () => {
    const valid = parsePlaygroundConfig(
      {
        plugins: [],
        examples: [
          {
            id: 'add-endpoint',
            label: 'Add Zone Endpoint',
            url: '/examples/add-endpoint.json',
            hint: 'zones',
            useBaseline: true,
          },
          {
            id: 'add-endpoint',
            label: 'Duplicate ID',
            url: '/examples/dup.json',
          },
          {
            id: 'evil',
            label: 'Cross Origin',
            url: 'https://evil.example.net/examples/evil.json',
          },
          {
            id: 'standalone',
            label: 'Standalone Spec',
            url: '/examples/standalone.yaml',
            useBaseline: false,
          },
        ],
      },
      configHref,
    );
    assert.deepEqual(valid, {
      plugins: [],
      examples: [
        {
          id: 'add-endpoint',
          label: 'Add Zone Endpoint',
          url: 'https://playground.example.com/examples/add-endpoint.json',
          hint: 'zones',
          useBaseline: true,
        },
        {
          id: 'standalone',
          label: 'Standalone Spec',
          url: 'https://playground.example.com/examples/standalone.yaml',
          useBaseline: false,
        },
      ],
    });
  });

  it('parses tab-scoped on-demand claimUrl auth config and rejects invalid claimUrl or tokenHeader', () => {
    const valid = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          loginUrl: '/auth/login',
          claimUrl: '/auth/claim',
          logoutUrl: '/auth/logout',
          tokenHeader: 'X-Playground-Auth',
          onDemand: true,
          label: 'GitLab',
          protectedPathPrefixes: ['/gitlab/'],
        },
      },
      configHref,
    );
    assert.deepEqual(valid, {
      plugins: [],
      auth: {
        loginUrl: 'https://playground.example.com/auth/login',
        claimUrl: 'https://playground.example.com/auth/claim',
        logoutUrl: 'https://playground.example.com/auth/logout',
        tokenHeader: 'X-Playground-Auth',
        onDemand: true,
        label: 'GitLab',
        protectedPathPrefixes: ['/gitlab/'],
      },
    });

    const invalidHeader = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          loginUrl: '/auth/login',
          claimUrl: '/auth/claim',
          tokenHeader: 'Bad Header: Name',
        },
      },
      configHref,
    );
    assert.deepEqual(invalidHeader, EMPTY_PLAYGROUND_CONFIG);

    const crossOriginClaim = parsePlaygroundConfig(
      {
        plugins: [],
        auth: {
          loginUrl: '/auth/login',
          claimUrl: 'https://evil.example.net/auth/claim',
        },
      },
      configHref,
    );
    assert.deepEqual(crossOriginClaim, EMPTY_PLAYGROUND_CONFIG);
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
describe('auth helpers', () => {
  const pageHref = 'https://playground.example.com/?before=%2Fprivate%2Fartifacts%2Fb.yaml';
  const auth = parsePlaygroundConfig(
    {
      plugins: [],
      auth: {
        statusUrl: '/auth/status',
        loginUrl: '/auth/login',
        logoutUrl: '/auth/logout',
        label: 'SSO',
        protectedPathPrefixes: ['/private/'],
      },
    },
    'https://playground.example.com/playground.config.json',
  ).auth!;

  it('identifies protected same-origin URLs and ignores public/cross-origin URLs', () => {
    assert.equal(isProtectedAuthUrl('/private/artifacts/bundle.yaml', pageHref, auth), true);
    assert.equal(
      isProtectedAuthUrl('https://playground.example.com/private/artifacts/bundle.yaml', pageHref, auth),
      true,
    );
    assert.equal(isProtectedAuthUrl('/plugins/cli.wasm', pageHref, auth), false);
    assert.equal(isProtectedAuthUrl('https://evil.example.net/private/artifacts/a.yaml', pageHref, auth), false);
    assert.equal(isProtectedAuthUrl('/private/artifacts/a.yaml', pageHref, undefined), false);
  });

  it('builds same-origin login href preserving query parameters in return_to', () => {
    const loginHref = buildAuthLoginHref(auth, pageHref);
    const parsed = new URL(loginHref);
    assert.equal(parsed.origin, 'https://playground.example.com');
    assert.equal(parsed.pathname, '/auth/login');
    assert.equal(parsed.searchParams.get('return_to'), '/?before=%2Fprivate%2Fartifacts%2Fb.yaml');

    const crossOriginReturn = buildAuthLoginHref(auth, 'https://evil.example.net/steal');
    assert.equal(crossOriginReturn, 'https://playground.example.com/auth/login');
  });

  it('parses auth status payloads safely', () => {
    assert.deepEqual(parsePlaygroundAuthStatus(null), { authenticated: false });
    assert.deepEqual(parsePlaygroundAuthStatus({ authenticated: false }), { authenticated: false });
    assert.deepEqual(parsePlaygroundAuthStatus({ authenticated: true }), { authenticated: true });
    assert.deepEqual(parsePlaygroundAuthStatus({ authenticated: true, user: { username: 'alice', name: 'Alice' } }), {
      authenticated: true,
      user: { username: 'alice', name: 'Alice' },
    });
  });

  it('parses auth claim payloads safely', () => {
    assert.deepEqual(parsePlaygroundAuthClaim(null), { authenticated: false });
    assert.deepEqual(parsePlaygroundAuthClaim({ authenticated: true }), { authenticated: false });
    assert.deepEqual(parsePlaygroundAuthClaim({ authenticated: true, token: '   ' }), { authenticated: false });
    assert.deepEqual(
      parsePlaygroundAuthClaim({
        authenticated: true,
        token: 'v1.tab-token',
        user: { username: 'alice', name: 'Alice' },
      }),
      {
        authenticated: true,
        token: 'v1.tab-token',
        user: { username: 'alice', name: 'Alice' },
      },
    );
  });
});
