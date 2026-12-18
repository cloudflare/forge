import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('https://ot.www.cloudflare.com/**', (route) => route.abort());
});

const operation = '/api/zero-trust/devices/ip-profiles/methods/list/';

test.describe('routes', () => {
  const routes: [path: string, status: number, contentType: string, location?: string][] = [
    ['/api/', 200, 'text/html'],
    ['/api/zero-trust/', 200, 'text/html'],
    ['/api/zero-trust/devices/ip-profiles/', 200, 'text/html'],
    ['/api/zero-trust/devices/ip-profiles/?version=2027-04-01.air', 200, 'text/html'],
    ['/api/tags/zero-trust/', 404, 'text/html'],
    ['/api/tagging/', 200, 'text/html'],
    [operation, 200, 'text/html'],
    [`${operation}?lang=terraform`, 200, 'text/html'],
    [`${operation}?lang=python`, 200, 'text/html'],
    [`${operation}?lang=nope`, 200, 'text/html'],
    [`${operation}?version=2027-04-01.air`, 200, 'text/html'],
    [`${operation}?version=nope`, 404, 'text/html'],
    [
      '/api/zero-trust/devices/ip-profiles/methods/list.md',
      301,
      '',
      '/api/zero-trust/devices/ip-profiles/methods/list/index.md',
    ],
    ['/api/zero-trust/devices/ip-profiles/methods/list/index.md', 200, 'text/markdown'],
    ['/api/index.md', 200, 'text/markdown'],
    ['/api.md', 301, '', '/api/index.md'],
    ['/api/o11y/agents/traces/methods/list/', 302, '', '/api/observability/agents/traces/methods/list/'],
    ['/api/hyperdrive/integration/planetscale/', 302, '', '/api/hyperdrive/'],
    ['/api/tags/', 302, '', '/api/tagging/'],
    ['/api/tags/keys/methods/list/', 302, '', '/api/tagging/keys/methods/list/'],
    // The retired Stainless site, redirected by the middleware.
    ['/api/resources/zones/', 301, '', '/api/zones/'],
    ['/api/resources/zones/?a=1', 301, '', '/api/zones/?a=1'],
    ['/api/operations/zones-get/', 301, '', '/api/zones/methods/list/'],
    ['/api/python/resources/zones/', 301, '', '/api/zones/?lang=python'],
    ['/api/node/resources/zones/methods/list/', 301, '', '/api/zones/methods/list/?lang=typescript'],
    ['/api/resources/zones/methods/list/index.md', 301, '', '/api/zones/methods/list/index.md'],
    ['/api/terraform/resources/zones/methods/list/', 301, '', '/api/zones/methods/list/?lang=terraform'],
    ['/api/operations/urlscanner-create-scan/', 301, '', '/api/url-scanner/'],
    ['/api/resources/registrar/subresources/domains/models/domain/', 301, '', '/api/registrar/'],
    ['/api/resources/$shared/models/asn/', 410, 'text/html'],
    ['/api/python/resources/$shared/models/asn/', 410, 'text/html'],
    ['/api/resources/nope/', 404, 'text/html'],
    ['/api/llms.txt', 200, 'text/plain'],
    ['/api/zero-trust/llms.txt', 200, 'text/plain'],
    ['/api/tooling/', 200, 'text/html'],
    ['/api/tooling/d1/migrations/list/', 200, 'text/html'],
    ['/api/tooling/llms.txt', 200, 'text/plain'],
    ['/api/.well-known/ard.json', 200, 'application/json'],
    ['/api/nope.txt', 404, 'text/html'],
  ];

  for (const [path, status, contentType, location] of routes) {
    test(`${path} responds ${status}${location ? ` → ${location}` : ` ${contentType}`}`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status()).toBe(status);
      if (location)
        expect(
          new URL(response.headers()['location']!, 'http://x').pathname +
            new URL(response.headers()['location']!, 'http://x').search,
        ).toBe(location);
      else expect(response.headers()['content-type']).toContain(contentType);
    });
  }
});

test.describe('caching', () => {
  const browser = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';
  const edge = 'public, max-age=3600, stale-while-revalidate=86400';

  for (const path of [
    '/api/',
    operation,
    `${operation}index.md`,
    '/api/llms.txt',
    '/api/tooling/d1/migrations/list/',
  ]) {
    test(`${path} is cached at the edge and in the browser`, async ({ request }) => {
      const headers = (await request.get(path)).headers();
      expect(headers['cache-control']).toBe(browser);
      expect(headers['cloudflare-cdn-cache-control']).toBe(edge);
    });
  }

  for (const path of ['/api/resources/zones/', '/api/resources/nope/', '/api/resources/$shared/']) {
    test(`${path} is not cached at the edge`, async ({ request }) => {
      const headers = (await request.get(path, { maxRedirects: 0 })).headers();
      expect(headers['cloudflare-cdn-cache-control']).toBe('no-store');
    });
  }

  test('a share card renders its page, and keeps its own caching', async ({ request }) => {
    const headers = (await request.get('/api/og/zones.png')).headers();
    expect(headers['cache-control']).toBe('public, max-age=300');
    expect(headers['cloudflare-cdn-cache-control']).toBe('no-store');
  });
});

test("home keeps its title and description, opens with its hero, and keeps the sidebar's top entries", async ({
  page,
}) => {
  await page.goto('/api/');
  await expect(page).toHaveTitle('API Reference | Cloudflare API');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Reference for every Cloudflare API endpoint: parameters, request and response schemas, permissions and code samples.',
  );
  const hero = page.locator('main #hero');
  await expect(hero.locator('h1')).toHaveText('Cloudflare API Reference');
  await expect(page.locator('main [data-slot="page-header"]')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('Welcome to Cloudflare');
  await hero.getByRole('link', { name: 'Browse endpoints' }).click();
  await expect(page.locator('[data-nb-ix-input]')).toBeFocused();
  const nav = page.locator('[data-nb-api-nav]');
  await expect(nav.locator('> ul > li').first().locator('a[href="/api/"]')).toHaveAttribute('aria-current', 'page');
  await expect(nav.locator('> ul > li').nth(1).locator('> details > summary')).toHaveText('Developer Tooling');
  await expect(nav.locator('a[href="/api/tooling/"]').first()).toBeAttached();
  await expect(nav.locator('a[href="/api/zero-trust/"]').first()).toBeAttached();
});

for (const theme of ['light', 'dark'] as const) {
  test(`the TypeScript logo has white lettering in ${theme} mode`, async ({ page }) => {
    await page.addInitScript((mode) => localStorage.setItem('ui-mode', mode), theme);
    await page.goto('/api/');
    const logo = page.locator('[data-install-card="typescript"] .install-logo');
    await expect(logo).toHaveCSS('background-image', 'linear-gradient(rgb(255, 255, 255), rgb(255, 255, 255))');
    await expect(logo).toHaveCSS('background-size', '90% 90%');
    await expect(logo.locator('svg')).toHaveCSS('color', 'rgb(49, 120, 198)');
  });

  test(`the Python logo is square, with white eyes and no shadow in ${theme} mode`, async ({ page }) => {
    await page.addInitScript((mode) => localStorage.setItem('ui-mode', mode), theme);
    await page.goto('/api/');
    const logo = page.locator('[data-install-card="python"] .install-logo img');
    await expect(logo).toBeVisible();
    const result = await logo.evaluate((image: HTMLImageElement) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 128;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0, 128, 128);
      const pixels = context.getImageData(0, 0, 128, 128).data;
      let blue = 0;
      let yellow = 0;
      let shadow = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b, a] = pixels.subarray(i, i + 4);
        if (a! > 128 && b! > r! && b! > g!) blue++;
        if (a! > 128 && r! > 180 && g! > 150 && b! < 150) yellow++;
        if (a! > 10 && r! < 240 && Math.abs(r! - g!) < 3 && Math.abs(g! - b!) < 3) shadow++;
      }
      return {
        square: image.naturalWidth === image.naturalHeight,
        blue,
        yellow,
        shadow,
        eyes: [
          [0.3651, 0.1187],
          [0.6334, 0.8756],
        ].map(([x, y]) => Array.from(context.getImageData(Math.floor(x! * 128), Math.floor(y! * 128), 1, 1).data)),
      };
    });
    expect(result.square).toBe(true);
    expect(result.blue).toBeGreaterThan(0);
    expect(result.yellow).toBeGreaterThan(0);
    expect(result.shadow).toBe(0);
    expect(result.eyes).toEqual([
      [255, 255, 255, 255],
      [255, 255, 255, 255],
    ]);
  });
}

test("the home's Copy prompt copies its prompt, and its marks follow the site's theme", async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('ui-mode', 'light'));
  // Hold the clock so the copied state can't time out before it's checked.
  await page.clock.install();
  await page.goto('/api/');
  await page.clock.pauseAt(Date.now() + 60_000);
  const button = page.locator('#hero [data-copy-prompt]');
  await expect(button).toHaveAccessibleName('Copy prompt');
  await expect(button.locator('img[src$="/claude/light.svg"]')).toBeVisible();
  await expect(button.locator('img[src$="/claude/dark.svg"]')).toBeHidden();
  await button.click();
  await expect(button).toHaveAccessibleName('Prompt copied!');
  await expect(page.locator('[data-copy-prompt-status]')).toHaveText('Prompt copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await button.getAttribute('data-copy-prompt'));
});

test("the home's endpoint browser filters inside its card, which keeps its place and size", async ({ page }) => {
  // Without motion, "Browse endpoints" lands at once, so the field's place is final.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/api/');
  await page.locator('#hero').getByRole('link', { name: 'Browse endpoints' }).click();
  const input = page.locator('[data-nb-ix-input]');
  await expect(input).toBeFocused();
  await expect.poll(() => input.evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBeLessThan(150);
  const top = await input.evaluate((el) => el.getBoundingClientRect().top);
  const body = page.locator('[data-nb-ix-body]');
  const height = await body.evaluate((el) => el.clientHeight);
  await input.pressSequentially('zzzzqq');
  await expect(page.locator('[data-nb-ix-note]')).toHaveText('No endpoints match.');
  expect(await input.evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  expect(await body.evaluate((el) => el.clientHeight)).toBe(height);
});

test("the home's later parts keep the page header, without the hero or the home's grid", async ({ page }) => {
  await page.goto('/api/');
  const next = await page.locator('[data-nb-ix-more]').getAttribute('href');
  expect(next).toBeTruthy();
  await page.goto(next!);
  await expect(page.locator('main [data-slot="page-header"] h1')).toContainText('endpoints');
  await expect(page.locator('main #hero')).toHaveCount(0);
  await expect(page.locator('main > [aria-hidden="true"]')).toHaveCount(0);
});

test('a product with commands lists its CLI commands after its resources', async ({ page }) => {
  await page.goto('/api/d1/');
  const group = page
    .locator('details[data-nb-nav-group="tags.d1"] > ul > li:last-child > details')
    .filter({ has: page.locator('summary', { hasText: 'CLI commands' }) });
  await expect(group.locator('a[href^="/api/tooling/d1/"]').first()).toBeAttached();
  await page.goto('/api/');
  const d1 = page.locator('details[data-nb-nav-group="tags.d1"]');
  await expect(d1.locator('> ul > li')).toHaveCount(1);
  await d1.locator('> summary').click();
  await expect(d1.locator('> ul > li:last-child > details > summary')).toHaveText('CLI commands');
});

test('operation page renders the operation, its samples, its response example, with no version switcher', async ({
  page,
}) => {
  await page.goto(operation);
  await expect(page).toHaveTitle('List IP profiles | Cloudflare API');
  await expect(page.locator('h1')).toHaveText('List IP profiles');
  await expect(page.locator('main nav[aria-label="Breadcrumb"] a').first()).toHaveText('API Reference');
  await expect(page.locator('[data-nb-api-coderail]')).toContainText('https://api.cloudflare.com/client/v4/accounts/');
  await expect(page.locator('[data-nb-api-coderail] [data-nb-choice-kind="curl"]').first()).toBeAttached();
  await expect(page.locator('[data-nb-api-coderail] [data-nb-choice-kind="cf"]').first()).toBeVisible();
  await expect(page.locator('[data-nb-api-coderail] [data-nb-choice-kind="cf"]').first()).toContainText(
    'cf zero-trust devices ip-profiles list',
  );
  await expect(page.locator('[data-nb-api-coderail]')).toContainText('Response example');
  await expect(page.locator('header [data-slot="version-switcher"]')).toHaveCount(0);
  const groupRow = page.locator('[data-nb-api-nav] details > summary').first();
  expect(await groupRow.evaluate((el) => getComputedStyle(el).listStyleType)).toBe('none');
});

test('the pinned code rail stops above previous/next', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(operation);
  const card = page.locator('[data-nb-api-coderail]');
  const bar = page.locator('main [data-slot="pagination-bar"]');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(bar).toBeInViewport();
  const rail = (await card.boundingBox())!;
  expect(rail.y + rail.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
});

test('the API token lists its permissions, folded after eight, and the Markdown keeps them all', async ({
  page,
  request,
}) => {
  await page.goto('/api/workers/methods/list/');
  await expect(page.locator('.nb-md-intro')).not.toContainText('Accepted token permissions');
  const summary = page.locator('main summary', { hasText: /^\+\d+ more permissions$/ });
  const more = summary.locator('..');
  await expect(page.locator('main').getByText(/^Token permissions · any one of \d+$/)).toBeVisible();
  const folded = more.locator('li').last();
  await expect(folded).toBeHidden();
  await summary.click();
  await expect(folded).toBeVisible();
  await expect(summary).toBeFocused();
  const name = (await folded.innerText()).replace(/^\W+/, '');
  const markdown = await (await request.get('/api/workers/methods/list/index.md')).text();
  expect(markdown).toMatch(/^Accepted token permissions \(at least one required\):.*$/m);
  expect(markdown).toContain(`\`${name}\``);
});

test('code sample picker defaults to the cf CLI and switches samples', async ({ page }) => {
  await page.goto(operation);
  const picker = page.locator('[data-nb-api-coderail] select[data-nb-choice-select]').first();
  await expect(picker).toHaveValue('cf');
  await expect(picker.locator('option')).toHaveText(['cf CLI', 'curl', 'TypeScript', 'Python', 'Go', 'Terraform']);
  await picker.selectOption('curl');
  await expect(page).toHaveURL(/[?&]lang=curl\b/);
  await expect(page.locator('[data-nb-api-coderail] [data-nb-choice-kind="curl"]').first()).toBeVisible();
});

test('operation links its agent Markdown, which carries the cURL sample', async ({ page, request }) => {
  await page.goto(operation);
  const href = await page.locator('link[rel="alternate"][type="text/markdown"]').getAttribute('href');
  expect(href).not.toBeNull();
  const response = await request.get(new URL(href!).pathname);
  expect(response.status()).toBe(200);
  const markdown = await response.text();
  expect(markdown).toContain('title: "List IP profiles"');
  expect(markdown.split('\n---\n')[0]).not.toContain('description:');
  expect(markdown).toContain('Lists WARP Device IP profiles.');
  expect(markdown).toContain('```bash');
  expect(markdown).toContain('/accounts/{account_id}/devices/ip-profiles');
});

test('the SDK samples are the retired Stainless snippets, selected by ?lang=', async ({ page }) => {
  await page.goto('/api/zones/methods/list/?lang=python');
  const sample = page.locator('[data-nb-choice-panel]:visible');
  await expect(sample).toContainText('client.zones.list()');
  await page.locator('[data-nb-choice-select]').selectOption('typescript');
  await expect(page).toHaveURL(/\/list\/\?lang=typescript$/);
  await expect(sample).toContainText('client.zones.list()');
  await expect(sample).toContainText("import Cloudflare from 'cloudflare'");
  await page.locator('[data-nb-choice-select]').selectOption('go');
  await expect(sample).toContainText('client.Zones.List(');
});

test('the Terraform view shows the declarations in place of the HTTP reference', async ({ page, request }) => {
  await page.goto('/api/dns/records/methods/create/');
  await expect(page.locator('[data-api-terraform]')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Returns' })).toBeVisible();
  await page.locator('[data-nb-choice-select]').selectOption('terraform');
  await expect(page).toHaveURL(/\/create\/\?lang=terraform$/);
  await expect(page.locator('[data-api-terraform] h3').first()).toContainText('cloudflare_dns_record');
  await expect(page.getByRole('heading', { name: 'Authorization' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Returns' })).toHaveCount(0);
  const markdown = await (await request.get('/api/dns/records/methods/create/index.md')).text();
  expect(markdown).toContain('```terraform');
});

test('the Terraform view follows links, and another sample leaves it', async ({ page }) => {
  await page.goto('/api/dns/records/methods/create/?lang=terraform');
  await page
    .locator('[data-nb-api-nav]:visible')
    .getByRole('link', { name: 'DNS Record Details', exact: true })
    .click();
  await expect(page).toHaveURL(/\/get\/\?lang=terraform$/);
  await expect(page.locator('[data-api-terraform] .forge-terraform-declaration')).toHaveCount(2);
  await page.locator('[data-nb-choice-select]').selectOption('curl');
  await expect(page).toHaveURL(/\/get\/\?lang=curl$/);
  await expect(page.getByRole('heading', { name: 'Returns' })).toBeVisible();
  await expect(page.locator('[data-api-terraform]')).toBeHidden();
  // Terraform is never the saved sample: a plain URL opens the HTTP reference.
  await page.goto('/api/dns/records/methods/create/');
  await expect(page.locator('[data-api-terraform]')).toBeHidden();
});

test('a link to a Terraform heading lands on it', async ({ page }) => {
  await page.goto('/api/dns/records/methods/create/?lang=terraform#terraform-1');
  await expect(page.locator('#terraform-1')).toBeInViewport();
});

test("a resource page lists its endpoints, then its child resources' endpoints", async ({ page }) => {
  await page.goto('/api/zero-trust/devices/');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Devices endpoints in Zero Trust: List devices, Get device, Update device and 2 more.',
  );
  const headings = page.locator('main h2');
  await expect(headings.nth(0)).toHaveText(/^Endpoints\s*5 endpoints$/);
  await expect(headings.nth(1)).toHaveText(/^Resources\s*\d+ resources$/);
  const resource = page.locator('main h3', { has: page.locator('a[href="/api/zero-trust/devices/ip-profiles/"]') });
  await expect(resource).toHaveText(/^IP Profiles\s*5 endpoints$/);
  await expect(page.locator('main a[href="/api/zero-trust/devices/ip-profiles/methods/list/"]')).toContainText(
    'List IP profiles',
  );
});

test("a resource with no endpoints of its own lists its resources' endpoints", async ({ page }) => {
  await page.goto('/api/workers/legacy/');
  await expect(page.locator('main h2')).toHaveText([/^Resources/]);
  await expect(page.locator('main [data-slot="api-operation-row"]').first()).toBeVisible();
  await expect(page.locator('main a[href="/api/workers/legacy/scripts/subdomain/"]')).toBeVisible();
});

test('a resource marks its deprecated endpoints', async ({ page }) => {
  await page.goto('/api/accounts/roles/');
  const row = page.locator('main [data-slot="api-operation-list"] li').first();
  await expect(row).toContainText('List Roles');
  await expect(row.getByText('Deprecated', { exact: true })).toBeVisible();
});

test('a resource lists its endpoints in lifecycle order, on the page and in the sidebar', async ({ page }) => {
  await page.goto('/api/zero-trust/devices/ip-profiles/');
  const lifecycle = [
    'List IP profiles',
    'Get IP profile',
    'Create IP profile',
    'Update IP profile',
    'Delete IP profile',
  ];
  await expect(page.locator('main [data-slot="api-operation-name"]')).toHaveText(lifecycle);
  await expect(page.locator('[data-nb-api-nav] a[href^="/api/zero-trust/devices/ip-profiles/methods/"]')).toHaveText(
    lifecycle,
  );
});

test('a request body opens a nested union down to its record types', async ({ page }) => {
  await page.goto('/api/dns/records/methods/create/');
  const body = page.locator('main section[data-api-section]', { hasText: 'Request body' }).first();
  const groups = body.locator('.fl-list').first().locator('> li');
  await expect(groups).toHaveCount(2);
  await expect(groups.first().locator('.fl-count-text').first()).toHaveText('8 variants');
  const records = groups.first().locator('.fl-children--union').first();
  await expect(records.locator('.fl-union-label').first()).toHaveText('One of the following:');
  const record = records.locator('.fl-list').first().locator('> li').first();
  await expect(record.locator('.fl-name').first()).toHaveText('A Record');
  await expect(record.locator('.fl-count-text').first()).toHaveText('9 properties');
});

test('an empty object body still shows its Request body section', async ({ page }) => {
  await page.goto('/api/cloudforce-one/threat-signals/articles/skills/methods/run/');
  const body = page.locator('main section[data-api-section]', { hasText: 'Request body' }).first();
  await expect(body).toContainText('No documented fields.');
});

test('a command page marks itself in the sidebar, its groups open', async ({ page }) => {
  await page.goto('/api/tooling/d1/migrations/list/');
  await expect(page.locator('h1')).toBeVisible();
  const current = page.locator('[data-nb-api-nav] a[aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('href', '/api/tooling/d1/migrations/list/');
  await expect(current).toBeVisible();
  await page.goto('/api/tooling/deploy/');
  await expect(page.locator('[data-nb-api-nav] a[aria-current="page"]')).toHaveAttribute(
    'href',
    '/api/tooling/deploy/',
  );
});

test('a command page is badged CLI, and the tooling directory is not', async ({ page }) => {
  await page.goto('/api/tooling/d1/migrations/list/');
  await expect(page.locator('[data-slot="page-header"] [data-slot="badge"]')).toHaveText('CLI');
  await page.goto('/api/tooling/');
  await expect(page.locator('[data-slot="page-header"] [data-slot="badge"]')).toHaveCount(0);
});

test('a long command stays on one line and scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/api/tooling/d1/migrations/list/');
  const command = page.locator('code.command-line');
  const { height, scrollWidth, clientWidth } = await command.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(Math.round(height)).toBe(42);
  expect(scrollWidth).toBeGreaterThan(clientWidth);
  await command.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => command.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
});

test('command pages have a Markdown version, listed in llms.txt', async ({ page, request }) => {
  await page.goto('/api/tooling/d1/migrations/list/');
  await expect(page.getByRole('link', { name: 'View as Markdown' })).toHaveAttribute(
    'href',
    '/api/tooling/d1/migrations/list/index.md',
  );
  const markdown = await request.get('/api/tooling/d1/migrations/list/index.md');
  expect(markdown.headers()['content-type']).toContain('text/markdown');
  const body = await markdown.text();
  expect(body).toContain('# List');
  expect(body).toContain('cf d1 migrations list');
  const llms = await (await request.get('/api/llms.txt')).text();
  expect(llms).toContain('/api/tooling/llms.txt');
  expect(llms).not.toContain('/tooling/deploy/index.md');
  const tooling = await (await request.get('/api/tooling/llms-full.txt')).text();
  expect(tooling).toContain('cf d1 migrations list');
});

test('the tooling directory has a Markdown version listing its commands', async ({ page, request }) => {
  await page.goto('/api/tooling/');
  await expect(page.getByRole('link', { name: 'View as Markdown' })).toHaveAttribute('href', '/api/tooling/index.md');
  const markdown = await request.get('/api/tooling/index.md');
  expect(markdown.headers()['content-type']).toContain('text/markdown');
  const body = await markdown.text();
  expect(body).toContain('# Developer Tooling');
  expect(body).toContain('/api/tooling/deploy/index.md');
  expect(body).not.toContain('/api/api/');
  expect(body).not.toContain('cf d1 migrations');
});

test('the sidebar filter finds cf commands beside API pages', async ({ page }) => {
  await page.goto('/api/tooling/');
  await page.getByPlaceholder('Filter sidebar').first().fill('migrations list');
  const results = page.locator('[data-nb-nav-results] a');
  const result = results.filter({ hasText: 'cf d1 migrations list' });
  await expect(result).toHaveAttribute('href', '/api/tooling/d1/migrations/list/');
  await result.click();
  await expect(page).toHaveURL(/\/api\/tooling\/d1\/migrations\/list\/$/);
});

test('sidebar filter results look like tree rows and open at the top', async ({ page }) => {
  await page.goto('/api/dns/records/methods/create/');
  const row = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((a) => {
        const s = getComputedStyle(a);
        return [s.fontSize, s.fontWeight, s.color, s.paddingLeft, s.minHeight].join(' ');
      });
  const treeRow = await row('[data-nb-api-nav] li > a:not([aria-current])');
  const scroller = page.locator('[data-nb-api-tree]');
  await scroller.evaluate((el) => (el.scrollTop = 1500));

  await page.locator('[data-nb-sidebar-filter-input]').fill('dns record');
  const status = page.locator('[data-nb-nav-status]');
  await expect(status).toHaveText(/^\d+ pages$/);
  expect(await row('[data-nb-nav-results] li > a')).toBe(treeRow);
  // The status line sits below the sticky filter bar, not under it.
  const barBottom = await page.locator('.sb-filter-bar').evaluate((el) => el.getBoundingClientRect().bottom);
  expect(await status.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(barBottom - 1);

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-nb-api-nav]')).toBeVisible();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(1500);
});

test('the phone menu fills the screen with the logo bar, filter and tree', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/api/dns/records/methods/get/');
  await page.locator('[data-menu-btn]').click();
  const menu = page.locator('dialog[open] [data-mobile-sidebar-panel]');
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.getBoundingClientRect().width)).toBe(390);
  await expect(menu.getByRole('link', { name: 'Cloudflare API' })).toBeVisible();
  await expect(menu.getByRole('button', { name: 'Close sidebar' })).toBeFocused();
  await expect(menu.locator('[data-nb-sidebar-filter-input]')).toBeVisible();
  await expect(menu.getByText('Navigation', { exact: true })).toHaveCount(0);
  await expect(menu.locator('.site-links')).toHaveCount(0);
  await expect(menu.locator('a[aria-current="page"]')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-menu-btn]')).toBeFocused();
});

test('the sidebar shows from 1024px and the menu button below it', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto('/api/dns/records/methods/get/');
  await expect(page.locator('aside[aria-label="Sidebar"]')).toBeHidden();
  await expect(page.locator('[data-menu-btn]')).toBeVisible();
  await page.locator('[data-menu-btn]').click();
  await expect(page.locator('dialog[open]')).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('[data-menu-btn]')).toBeHidden();
  await expect(page.locator('aside[aria-label="Sidebar"] [data-nb-api-tree]')).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
});

test('llms.txt indexes the API', async ({ request }) => {
  const response = await request.get('/api/llms.txt');
  expect(await response.text()).toMatch(/^# Cloudflare API\n/);
});

test('unknown pages render the not-found page', async ({ page }) => {
  const response = await page.goto('/api/nope.txt');
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle('Page not found | Cloudflare API');
});

test('retired Stainless pages with nothing today render the not-found page as 410 Gone', async ({ page }) => {
  const response = await page.goto('/api/resources/$shared/');
  expect(response?.status()).toBe(410);
  await expect(page).toHaveTitle('Page not found | Cloudflare API');
});
