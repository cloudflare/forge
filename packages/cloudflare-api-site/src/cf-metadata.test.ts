import assert from 'node:assert/strict';
import { test } from 'node:test';
import sitePackage from '../package.json' with { type: 'json' };
import { cfMetadataUrl, cfRevision } from './cf-metadata.ts';

test('reads cf metadata at the tag of the cf version the site depends on', () => {
  assert.equal(cfRevision(), `cf@${sitePackage.dependencies.cf}`);
  assert.equal(cfRevision('1.0.0-beta.27'), 'cf@1.0.0-beta.27');
});

test('builds the raw cloudflare/cf URL of a metadata file', () => {
  assert.equal(
    cfMetadataUrl('commands.json', 'cf@1.0.0-beta.27').href,
    'https://raw.githubusercontent.com/cloudflare/cf/cf%401.0.0-beta.27/packages/cli/src/commands/_generated/_meta/commands.json',
  );
});
