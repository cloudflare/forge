import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planStainlessRedirects, type StainlessSnapshot, stainlessResponse } from './stainless-redirects.ts';

const snapshot: StainlessSnapshot = {
  resources: ['/resources/zones/'],
  methods: { '/resources/zones/methods/list/': 'zones-get' },
  models: [],
  operations: { 'zones-get': 'get /zones' },
};

const site = {
  operations: { 'zones-get': 'zones/methods/list' },
  endpoints: { 'GET /zones': '/zones/methods/list/' },
  sections: new Set(['/zones/']),
};

test('an old method page redirects to the page of its operation', () => {
  const plan = planStainlessRedirects(snapshot, site);
  assert.equal(plan.lookup['/resources/zones/methods/list/'], '/zones/methods/list/');
});

test('an old resource page redirects to the deepest section holding all its methods', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/zero_trust/', '/resources/zero_trust/subresources/dex/'],
      methods: {
        '/resources/zero_trust/subresources/dex/methods/list/': 'dex-list',
        '/resources/zero_trust/subresources/dex/subresources/fleet_status/methods/get/': 'dex-fleet',
        '/resources/zero_trust/subresources/access/methods/get/': 'access-get',
      },
      models: [],
      operations: {},
    },
    {
      endpoints: {},
      operations: {
        'dex-list': 'zero-trust/dex/tests/methods/list',
        'dex-fleet': 'zero-trust/dex/devices/methods/get',
        'access-get': 'zero-trust/access/methods/get',
      },
      sections: new Set([
        '/zero-trust/',
        '/zero-trust/dex/',
        '/zero-trust/dex/tests/',
        '/zero-trust/dex/devices/',
        '/zero-trust/access/',
      ]),
    },
  );
  assert.equal(plan.lookup['/resources/zero_trust/subresources/dex/'], '/zero-trust/dex/');
  assert.equal(plan.lookup['/resources/zero_trust/'], '/zero-trust/');
});

test('what the site no longer publishes falls back to the nearest old ancestor that redirects', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/accounts/', '/resources/accounts/subresources/profile/'],
      methods: {
        '/resources/accounts/methods/list/': 'accounts-list',
        '/resources/accounts/subresources/profile/methods/get/': 'profile-get',
      },
      models: ['/resources/accounts/subresources/profile/models/profile/'],
      operations: { 'profile-get': 'get /accounts/{account_id}/profile' },
    },
    { operations: { 'accounts-list': 'accounts/methods/list' }, endpoints: {}, sections: new Set(['/accounts/']) },
  );
  assert.equal(plan.lookup['/resources/accounts/subresources/profile/methods/get/'], '/accounts/');
  assert.equal(plan.lookup['/resources/accounts/subresources/profile/'], '/accounts/');
  assert.deepEqual(plan.fallbacks.sort(), [
    '/operations/profile-get/',
    '/resources/accounts/subresources/profile/',
    '/resources/accounts/subresources/profile/methods/get/',
    '/resources/accounts/subresources/profile/models/profile/',
  ]);
  assert.deepEqual(plan.gone, []);
});

test('an old operation whose id is gone takes the page at its endpoint, or the section of the nearest endpoints', () => {
  const plan = planStainlessRedirects(
    {
      resources: [],
      methods: {},
      models: [],
      operations: {
        'scan-v1': 'post /accounts/{account_id}/urlscanner/scan',
        'scan-get-v1': 'get /accounts/{account_id}/urlscanner/scan/{scan_id}',
        'brands-list': 'get /accounts/{account_id}/brand-protection/brands',
        'account-thing': 'get /accounts/{account_id}/thing',
      },
    },
    {
      operations: {},
      endpoints: {
        'POST /accounts/{account_id}/urlscanner/scan': '/url-scanner/scans/methods/create/',
        'GET /accounts/{account_id}/urlscanner/v2/result/{scan_id}': '/url-scanner/scans/methods/get/',
        'GET /accounts/{account_id}/brand-protection/alerts': '/brand-protection/alerts/methods/list/',
        'GET /accounts/{account_id}/brand-protection/queries': '/brand-protection/queries/methods/list/',
        'GET /accounts/{account_id}/members': '/accounts/members/methods/list/',
      },
      sections: new Set([
        '/url-scanner/',
        '/url-scanner/scans/',
        '/brand-protection/',
        '/brand-protection/alerts/',
        '/brand-protection/queries/',
        '/accounts/',
        '/accounts/members/',
      ]),
    },
  );
  assert.equal(plan.lookup['/operations/scan-v1/'], '/url-scanner/scans/methods/create/');
  assert.equal(plan.lookup['/operations/scan-get-v1/'], '/url-scanner/scans/');
  assert.equal(plan.lookup['/operations/brands-list/'], '/brand-protection/');
  // Sharing only the account scope says nothing about where it went.
  assert.equal(plan.lookup['/operations/account-thing/'], null);
  assert.deepEqual(plan.fallbacks.sort(), ['/operations/brands-list/', '/operations/scan-get-v1/']);
  assert.deepEqual(plan.gone, ['/operations/account-thing/']);
});

test("a model whose resource the old pages lack takes its nearest old ancestor's target, and so does that resource", () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/registrar/'],
      methods: { '/resources/registrar/methods/list/': 'registrar-list' },
      models: ['/resources/registrar/subresources/domains/models/domain/'],
      operations: { 'registrar-list': 'get /accounts/{account_id}/registrar' },
    },
    {
      operations: { 'registrar-list': 'registrar/methods/list' },
      endpoints: {},
      sections: new Set(['/registrar/']),
    },
  );
  assert.equal(plan.lookup['/resources/registrar/subresources/domains/'], '/registrar/');
  assert.equal(plan.lookup['/resources/registrar/subresources/domains/models/domain/'], '/registrar/');
  assert.deepEqual(plan.fallbacks.sort(), [
    '/resources/registrar/subresources/domains/',
    '/resources/registrar/subresources/domains/models/domain/',
  ]);
});

test('an old page nothing today stands for is gone, and only the overview redirects home', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/$shared/', '/resources/zones/'],
      methods: { '/resources/zones/methods/list/': 'zones-get' },
      models: ['/resources/$shared/models/asn/', '/resources/cloud_networking/subresources/on_ramps/models/on_ramp/'],
      operations: { 'zones-get': 'get /zones', gone: 'get /gone' },
    },
    site,
  );
  assert.deepEqual(plan.gone.sort(), [
    '/operations/gone/',
    '/resources/$shared/',
    '/resources/$shared/models/asn/',
    '/resources/cloud_networking/',
    '/resources/cloud_networking/subresources/on_ramps/',
    '/resources/cloud_networking/subresources/on_ramps/models/on_ramp/',
  ]);
  for (const path of plan.gone) assert.equal(plan.lookup[path], null, path);
  assert.deepEqual(
    Object.entries(plan.lookup).filter(([, target]) => target === '/'),
    [['/overview/', '/']],
  );
});

test('old model, operation and overview pages redirect too', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/zones/', '/resources/zones/subresources/holds/'],
      methods: {
        '/resources/zones/methods/list/': 'zones-get',
        '/resources/zones/subresources/holds/methods/get/': 'holds-get',
      },
      models: ['/resources/zones/models/zone/'],
      operations: { 'zones-get': 'get /zones', 'holds-get': 'get /zones/{zone_id}/hold' },
    },
    site,
  );
  assert.equal(plan.lookup['/resources/zones/models/zone/'], '/zones/');
  assert.equal(plan.lookup['/operations/zones-get/'], '/zones/methods/list/');
  assert.equal(plan.lookup['/operations/holds-get/'], '/zones/');
  assert.equal(plan.lookup['/overview/'], '/');
});

test('the request-time lookup redirects every old page, its Markdown twin and its language variants, or answers 410', () => {
  const lookup = {
    '/overview/': '/',
    '/resources/zones/': '/zones/',
    '/resources/zones/methods/list/': '/zones/methods/list/',
    '/resources/zones/models/zone/': '/zones/',
    '/resources/ai/subresources/models/': '/ai/models/',
    '/operations/zones-get/': '/zones/methods/list/',
    '/resources/$shared/': null,
    '/operations/gone/': null,
  };
  const cases: [path: string, search: string, target: string | 410 | undefined][] = [
    ['/resources/zones/', '', '/zones/'],
    ['/resources/zones/methods/list/', '?a=1', '/zones/methods/list/?a=1'],
    ['/resources/zones/models/zone/', '', '/zones/'],
    ['/operations/zones-get/', '', '/zones/methods/list/'],
    ['/overview/', '', '/'],
    ['/resources/zones/methods/list/index.md', '', '/zones/methods/list/index.md'],
    ['/resources/zones/index.md', '?a=1', '/zones/index.md?a=1'],
    ['/overview/index.md', '', '/index.md'],
    ['/terraform/', '', '/?lang=terraform'],
    ['/terraform/index.md', '', '/index.md'],
    ['/terraform/resources/zones/methods/list/', '?a=1', '/zones/methods/list/?a=1&lang=terraform'],
    ['/terraform/resources/zones/methods/list/index.md', '', '/zones/methods/list/index.md'],
    ['/terraform/resources/zones/models/zone/', '', '/zones/?lang=terraform'],
    ['/python/resources/zones/', '?a=1', '/zones/?a=1&lang=python'],
    ['/python/resources/zones/methods/list/', '?lang=go', '/zones/methods/list/?lang=python'],
    ['/typescript/resources/zones/methods/list/', '', '/zones/methods/list/?lang=typescript'],
    ['/node/resources/zones/methods/list/', '', '/zones/methods/list/?lang=typescript'],
    ['/node/resources/zones/methods/list/index.md', '', '/zones/methods/list/index.md'],
    ['/go/', '', '/?lang=go'],
    ['/typescript/index.md', '', '/index.md'],
    ['/python/operations/zones-get/', '', undefined],
    ['/ruby/resources/zones/', '', undefined],
    ['/resources/ai/subresources/models/', '', '/ai/models/'],
    ['/resources/ai/subresources/models/index.md', '', '/ai/models/index.md'],
    ['/resources/nope/', '', undefined],
    ['/resources/zones/models/nope/', '', undefined],
    ['/operations/zones-get/index.md', '', undefined],
    ['/terraform/operations/zones-get/', '', undefined],
    ['/resources/nope/index.md', '', undefined],
    ['/terraform/resources/nope/', '', undefined],
    ['/zones/', '', undefined],
    ['/zones/index.md', '', undefined],
    ['/', '', undefined],
    ['/index.md', '', undefined],
    ['/resources/$shared/', '?a=1', 410],
    ['/resources/$shared/index.md', '', 410],
    ['/python/resources/$shared/', '', 410],
    ['/operations/gone/', '', 410],
    ['/python/operations/gone/', '', undefined],
  ];
  for (const [path, search, target] of cases) {
    const expected =
      target === undefined ? undefined : target === 410 ? { status: 410 } : { status: 301, location: target };
    assert.deepEqual(stainlessResponse(path, search, lookup), expected, `${path}${search}`);
  }
});

test('the request-time lookup holds every old page', () => {
  const plan = planStainlessRedirects({ ...snapshot, models: ['/resources/zones/models/zone/'] }, site);
  assert.deepEqual(plan.lookup, {
    '/overview/': '/',
    '/resources/zones/': '/zones/',
    '/resources/zones/methods/list/': '/zones/methods/list/',
    '/resources/zones/models/zone/': '/zones/',
    '/operations/zones-get/': '/zones/methods/list/',
  });
});

test('an old resource whose methods moved to several products redirects within the one holding most', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/zones/'],
      methods: {
        '/resources/zones/methods/list/': 'zones-get',
        '/resources/zones/subresources/holds/methods/get/': 'holds-get',
        '/resources/zones/subresources/analytics/methods/get/': 'analytics-get',
      },
      models: [],
      operations: {},
    },
    {
      endpoints: {},
      operations: {
        'zones-get': 'zones/methods/list',
        'holds-get': 'zones/holds/methods/get',
        'analytics-get': 'observability/zones/methods/get',
      },
      sections: new Set(['/zones/', '/zones/holds/', '/observability/', '/observability/zones/']),
    },
  );
  assert.equal(plan.lookup['/resources/zones/'], '/zones/');
});

test('an old resource with no methods to follow takes the section named for it', () => {
  const plan = planStainlessRedirects(
    {
      resources: [
        '/resources/tenant_custom_nameservers/',
        '/resources/intel/',
        '/resources/intel/subresources/ip_lists/',
      ],
      methods: { '/resources/intel/methods/get/': 'intel-get' },
      models: [],
      operations: { 'intel-get': 'get /accounts/{account_id}/intel' },
    },
    {
      operations: { 'intel-get': 'intel/methods/get' },
      endpoints: {},
      sections: new Set(['/intel/', '/intel/ip-lists/', '/tenant-custom-nameservers/']),
    },
  );
  assert.equal(plan.lookup['/resources/tenant_custom_nameservers/'], '/tenant-custom-nameservers/');
  assert.equal(plan.lookup['/resources/intel/subresources/ip_lists/'], '/intel/ip-lists/');
});

test("a nearer section within the old ancestor's target wins over it, and one outside it doesn't", () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/brand_protection/', '/resources/zones/', '/resources/zones/subresources/settings/'],
      methods: {
        '/resources/brand_protection/methods/list/': 'alerts-list',
        '/resources/brand_protection/methods/query/': 'queries-list',
        '/resources/brand_protection/methods/logo_delete/': 'logo-delete-v1',
        '/resources/zones/subresources/settings/methods/get/': 'setting-get',
        '/resources/zones/subresources/settings/methods/list/': 'settings-list-v1',
      },
      models: [],
      operations: {
        'alerts-list': 'get /accounts/{account_id}/brand-protection/alerts',
        'queries-list': 'get /accounts/{account_id}/brand-protection/queries',
        'logo-delete-v1': 'delete /accounts/{account_id}/brand-protection/logos/{logo_id}',
        'setting-get': 'get /zones/{zone_id}/settings/{setting_id}',
        'settings-list-v1': 'get /zones/{zone_id}/settings',
      },
    },
    {
      operations: {
        'alerts-list': 'brand-protection/alerts/methods/list',
        'queries-list': 'brand-protection/queries/methods/list',
        'setting-get': 'zones/settings/methods/get',
      },
      endpoints: {
        'GET /accounts/{account_id}/brand-protection/alerts': '/brand-protection/alerts/methods/list/',
        'GET /accounts/{account_id}/brand-protection/logos': '/brand-protection/logos/methods/list/',
        'GET /zones/{zone_id}/settings/{setting_id}': '/zones/settings/methods/get/',
        'GET /zones/{zone_id}/settings/nel': '/nel/methods/get/',
      },
      sections: new Set([
        '/brand-protection/',
        '/brand-protection/alerts/',
        '/brand-protection/queries/',
        '/brand-protection/logos/',
        '/zones/',
        '/zones/settings/',
        '/nel/',
      ]),
    },
  );
  assert.equal(plan.lookup['/resources/brand_protection/'], '/brand-protection/');
  assert.equal(plan.lookup['/resources/brand_protection/methods/logo_delete/'], '/brand-protection/logos/');
  assert.equal(plan.lookup['/operations/logo-delete-v1/'], '/brand-protection/logos/');
  assert.equal(plan.lookup['/resources/zones/subresources/settings/methods/list/'], '/zones/settings/');
});

test('merged account and zone endpoints match the old account and zone paths', () => {
  const plan = planStainlessRedirects(
    {
      resources: [],
      methods: {},
      models: [],
      operations: {
        'access-apps-list-v1': 'get /accounts/{account_id}/access/apps',
        'access-app-get-v1': 'get /zones/{zone_id}/access/apps/{app_id}/policies',
      },
    },
    {
      operations: {},
      endpoints: {
        'GET /{accounts_or_zones}/{account_or_zone_id}/access/apps': '/zero-trust/access/apps/methods/list/',
      },
      sections: new Set(['/zero-trust/', '/zero-trust/access/', '/zero-trust/access/apps/']),
    },
  );
  assert.equal(plan.lookup['/operations/access-apps-list-v1/'], '/zero-trust/access/apps/methods/list/');
  assert.equal(plan.lookup['/operations/access-app-get-v1/'], '/zero-trust/access/apps/');
});

test('an account or zone path without an id names no product', () => {
  const plan = planStainlessRedirects(
    { resources: [], methods: {}, models: [], operations: { 'accounts-list-v1': 'get /accounts' } },
    {
      operations: {},
      endpoints: { 'GET /accounts/{account_id}/workers/scripts': '/workers/scripts/methods/list/' },
      sections: new Set(['/workers/', '/workers/scripts/']),
    },
  );
  assert.equal(plan.lookup['/operations/accounts-list-v1/'], null);
});

test('an old resource takes the section named for it when that holds half its own methods', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/zero_trust/', '/resources/zero_trust/subresources/access/', '/resources/turnstile/'],
      methods: {
        '/resources/zero_trust/subresources/access/methods/list/': 'access-list',
        '/resources/zero_trust/subresources/access/methods/get/': 'access-get',
        '/resources/zero_trust/subresources/access/methods/moved/': 'access-moved',
        '/resources/turnstile/methods/list/': 'widgets-list',
      },
      models: [],
      operations: {},
    },
    {
      operations: {
        'access-list': 'zero-trust/access/apps/methods/list',
        'access-get': 'zero-trust/access/methods/get',
        'access-moved': 'zero-trust/gateway/methods/get',
        'widgets-list': 'turnstile/widgets/methods/list',
      },
      endpoints: {},
      sections: new Set([
        '/zero-trust/',
        '/zero-trust/access/',
        '/zero-trust/access/apps/',
        '/zero-trust/gateway/',
        '/turnstile/',
        '/turnstile/widgets/',
      ]),
    },
  );
  // One method of three moved out: the common section is /zero-trust/, but the namesake holds two.
  assert.equal(plan.lookup['/resources/zero_trust/subresources/access/'], '/zero-trust/access/');
  assert.equal(plan.lookup['/resources/turnstile/'], '/turnstile/');
});

test("a namesake that holds none of the resource's methods is a coincidence, and loses", () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/dex/', '/resources/dex/subresources/devices/'],
      methods: { '/resources/dex/subresources/devices/methods/list/': 'isps-list' },
      models: [],
      operations: {},
    },
    {
      operations: { 'isps-list': 'dex/isps/methods/list' },
      endpoints: {},
      sections: new Set(['/dex/', '/dex/devices/', '/dex/isps/']),
    },
  );
  assert.equal(plan.lookup['/resources/dex/subresources/devices/'], '/dex/isps/');
});

test('an old resource that a few moved methods pull up to its product goes where two thirds of its own went', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/intel/subresources/threat_events/'],
      methods: {
        '/resources/intel/subresources/threat_events/methods/list/': 'events-list',
        '/resources/intel/subresources/threat_events/methods/get/': 'events-get',
        '/resources/intel/subresources/threat_events/methods/create/': 'events-create',
        '/resources/intel/subresources/threat_events/subresources/crons/methods/list/': 'crons-list',
      },
      models: [],
      operations: {},
    },
    {
      operations: {
        'events-list': 'intel/threat-intel/events/methods/list',
        'events-get': 'intel/threat-intel/events/methods/get',
        'events-create': 'intel/threat-intel/events/methods/create',
        'crons-list': 'intel/crons/methods/list',
      },
      endpoints: {},
      sections: new Set(['/intel/', '/intel/threat-intel/', '/intel/threat-intel/events/', '/intel/crons/']),
    },
  );
  assert.equal(plan.lookup['/resources/intel/subresources/threat_events/'], '/intel/threat-intel/events/');
});

test('a resource whose methods all sit on its subresources counts them all for its namesake, from exactly half', () => {
  const plan = planStainlessRedirects(
    {
      resources: ['/resources/zero_trust/subresources/access/'],
      methods: {
        '/resources/zero_trust/subresources/access/subresources/apps/methods/list/': 'apps-list',
        '/resources/zero_trust/subresources/access/subresources/moved/methods/list/': 'moved-list',
      },
      models: [],
      operations: {},
    },
    {
      operations: {
        'apps-list': 'zero-trust/access/apps/methods/list',
        'moved-list': 'zero-trust/gateway/methods/list',
      },
      endpoints: {},
      sections: new Set(['/zero-trust/', '/zero-trust/access/', '/zero-trust/access/apps/', '/zero-trust/gateway/']),
    },
  );
  assert.equal(plan.lookup['/resources/zero_trust/subresources/access/'], '/zero-trust/access/');
});

test('below the common section, a resource needs two thirds of its own methods, or stays', () => {
  const site = {
    operations: {
      'a-list': 'intel/events/methods/list',
      'a-get': 'intel/events/methods/get',
      'a-moved': 'intel/crons/methods/list',
    },
    endpoints: {},
    sections: new Set(['/intel/', '/intel/events/', '/intel/crons/']),
  };
  const resource = '/resources/intel/subresources/threat_events/';
  const methods = (ids: string[]) => Object.fromEntries(ids.map((id) => [`${resource}methods/${id}/`, id]));
  const twoThirds = planStainlessRedirects(
    { resources: [resource], methods: methods(['a-list', 'a-get', 'a-moved']), models: [], operations: {} },
    site,
  );
  assert.equal(twoThirds.lookup[resource], '/intel/events/');
  const half = planStainlessRedirects(
    { resources: [resource], methods: methods(['a-list', 'a-moved']), models: [], operations: {} },
    site,
  );
  assert.equal(half.lookup[resource], '/intel/');
});

test('own methods that moved to another product pull no resource there', () => {
  const resource = '/resources/intel/subresources/threat_events/';
  const plan = planStainlessRedirects(
    {
      resources: [resource],
      methods: {
        [`${resource}methods/list/`]: 'moved-list',
        [`${resource}methods/get/`]: 'moved-get',
        [`${resource}subresources/crons/methods/list/`]: 'crons-list',
        [`${resource}subresources/tags/methods/list/`]: 'tags-list',
        [`${resource}subresources/tags/methods/get/`]: 'tags-get',
      },
      models: [],
      operations: {},
    },
    {
      operations: {
        'moved-list': 'radar/events/methods/list',
        'moved-get': 'radar/events/methods/get',
        'crons-list': 'intel/crons/methods/list',
        'tags-list': 'intel/tags/methods/list',
        'tags-get': 'intel/tags/methods/get',
      },
      endpoints: {},
      sections: new Set(['/intel/', '/intel/crons/', '/intel/tags/', '/radar/', '/radar/events/']),
    },
  );
  assert.equal(plan.lookup[resource], '/intel/');
});

test('a product that moved keeps the deepest common section', () => {
  const resource = '/resources/zero_trust/subresources/networks/subresources/routes/';
  const plan = planStainlessRedirects(
    {
      resources: [resource],
      methods: {
        [`${resource}methods/list/`]: 'cidr-list',
        [`${resource}methods/get/`]: 'cidr-get',
        [`${resource}subresources/ips/methods/get/`]: 'resolve',
      },
      models: [],
      operations: {},
    },
    {
      operations: {
        'cidr-list': 'network/routes/cidr/methods/list',
        'cidr-get': 'network/routes/cidr/methods/get',
        resolve: 'network/routes/methods/resolve',
      },
      endpoints: {},
      sections: new Set(['/network/', '/network/routes/', '/network/routes/cidr/']),
    },
  );
  assert.equal(plan.lookup[resource], '/network/routes/');
});

test("a child resource with no methods of its own takes its parent's improved target", () => {
  const parent = '/resources/intel/subresources/threat_events/';
  const plan = planStainlessRedirects(
    {
      resources: [parent, `${parent}subresources/crons/`],
      methods: {
        [`${parent}methods/list/`]: 'a-list',
        [`${parent}methods/get/`]: 'a-get',
        [`${parent}methods/moved/`]: 'a-moved',
      },
      models: [`${parent}subresources/crons/models/cron/`],
      operations: {},
    },
    {
      operations: {
        'a-list': 'intel/events/methods/list',
        'a-get': 'intel/events/methods/get',
        'a-moved': 'intel/crons/methods/list',
      },
      endpoints: {},
      sections: new Set(['/intel/', '/intel/events/', '/intel/crons/']),
    },
  );
  assert.equal(plan.lookup[`${parent}subresources/crons/`], '/intel/events/');
  assert.equal(plan.lookup[`${parent}subresources/crons/models/cron/`], '/intel/events/');
});
