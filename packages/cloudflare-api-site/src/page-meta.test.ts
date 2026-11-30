import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApiSectionPage } from '@cloudflare/nimbus-docs/api';
import { metaDescription, sectionDescription } from './page-meta.ts';

type Section = ApiSectionPage;
const section = (partial: Partial<Section>) =>
  ({ kind: 'section', title: 'Records', breadcrumbs: [], operations: [], ...partial }) as unknown as Section;
const refs = (...labels: string[]) => labels.map((label) => ({ label, href: '/' }));

test('a short description stays whole', () => {
  assert.equal(metaDescription('Lists the zone’s DNS records.'), 'Lists the zone’s DNS records.');
});

test('a long description keeps whole sentences up to about 160 characters', () => {
  const text =
    "List, search, sort, and filter a zone's DNS records. Requests with cursor or prev_cursor use cursor pagination. Otherwise, the endpoint uses offset pagination. To start cursor pagination, set cursor to an empty value.";
  const meta = metaDescription(text);
  assert.equal(
    meta,
    "List, search, sort, and filter a zone's DNS records. Requests with cursor or prev_cursor use cursor pagination. Otherwise, the endpoint uses offset pagination.",
  );
  assert.ok(meta.length <= 160);
});

test('a single long sentence is cut at a word, with an ellipsis', () => {
  const meta = metaDescription(`Returns ${'every matching record and its settings, '.repeat(8)}in order.`);
  assert.ok(meta.length <= 160);
  assert.ok(meta.endsWith('…'));
  assert.ok(!/[\s,]…$/.test(meta));
});

test('the token-permissions sentence stays on the page, out of search results', () => {
  assert.equal(
    metaDescription(
      "List a zone's DNS records.\n\nAccepted token permissions (at least one required): DNS Read, DNS Write.",
    ),
    "List a zone's DNS records.",
  );
});

test('abbreviations and version numbers do not end a sentence', () => {
  const text = `Use a filter, e.g. the name. Version v1.2 is current. ${'More detail follows here. '.repeat(8)}`;
  assert.ok(metaDescription(text).startsWith('Use a filter, e.g. the name. Version v1.2 is current.'));
});

test('a section without a description names what it holds, in its product', () => {
  const page = section({
    breadcrumbs: refs('API Reference', 'DNS'),
    operations: refs(
      'List DNS Records',
      'Create DNS Record',
      'Update DNS Record',
      'Delete DNS Record',
    ) as Section['operations'],
  });
  assert.equal(
    sectionDescription(page),
    'Records endpoints in DNS: List DNS Records, Create DNS Record, Update DNS Record and 1 more.',
  );
});

test('a nested section names every parent, so same-named sections differ', () => {
  const page = section({
    title: 'Settings',
    breadcrumbs: refs('API Reference', 'Zero Trust', 'Access', 'Applications'),
    operations: refs('Update Access application settings') as Section['operations'],
  });
  assert.equal(
    sectionDescription(page),
    'Settings endpoints in Zero Trust › Access › Applications: Update Access application settings.',
  );
});

test('a product whose description is only its name lists its sections', () => {
  const page = section({ title: 'DNS', breadcrumbs: refs('API Reference'), sections: refs('Records', 'Settings') });
  assert.equal(sectionDescription(page, 'DNS API'), 'DNS resources: Records, Settings.');
});

test('a section with its own description keeps it', () => {
  assert.equal(sectionDescription(section({}), 'Manage the zone’s records.'), 'Manage the zone’s records.');
});

test('an operation label with stray spaces lists without a gap before the comma', () => {
  const page = section({
    title: 'Override Codes',
    operations: refs('Get override codes (deprecated) ', 'Generate an override code') as Section['operations'],
  });
  assert.equal(
    sectionDescription(page),
    'Override Codes endpoints: Get override codes (deprecated), Generate an override code.',
  );
});

test('a sentence ends before one that starts with an identifier', () => {
  assert.equal(
    metaDescription(
      'Creates a direct upload endpoint that allows an end-user to upload a video without an API key. encodingMode is fixed when the upload URL is created and cannot be changed later by any request.',
    ),
    'Creates a direct upload endpoint that allows an end-user to upload a video without an API key.',
  );
});

test('a section that only holds resources says resources, without doubled periods', () => {
  assert.equal(
    sectionDescription(section({ title: 'Access', sections: refs('Applications', 'Logs') as Section['sections'] })),
    'Access resources: Applications, Logs.',
  );
  assert.equal(
    sectionDescription(
      section({ title: 'Crawl', operations: refs('Get crawl result.', 'Crawl websites.') as Section['operations'] }),
    ),
    'Crawl endpoints: Get crawl result, Crawl websites.',
  );
});

test('a long unbroken word after a short one is cut after the short one', () => {
  assert.equal(metaDescription(`See ${'x'.repeat(200)}`), 'See…');
});

test('a description that is only the permissions sentence leaves nothing', () => {
  assert.equal(metaDescription('Accepted token permissions (at least one required): `DNS Read`.'), '');
});
