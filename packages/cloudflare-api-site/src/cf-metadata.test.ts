import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cfMetadataUrl } from './cf-metadata.ts';

test('reads cf metadata from the main branch of cloudflare/cf', () => {
  assert.equal(
    cfMetadataUrl('commands.json').href,
    'https://raw.githubusercontent.com/cloudflare/cf/main/packages/cli/src/commands/_generated/_meta/commands.json',
  );
});
