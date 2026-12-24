import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cfMetadataUrl } from './cf-metadata.ts';

test('reads cf metadata from the main branch of cloudflare/cf by default', () => {
  const main =
    'https://raw.githubusercontent.com/cloudflare/cf/main/packages/cli/src/commands/_generated/_meta/commands.json';
  assert.equal(cfMetadataUrl('commands.json', undefined).href, main);
  assert.equal(cfMetadataUrl('commands.json', ' ').href, main);
});

test('reads cf metadata at an exact cloudflare/cf commit when pinned', () => {
  assert.equal(
    cfMetadataUrl('commands.json', '0123456789abcdef0123456789abcdef01234567').href,
    'https://raw.githubusercontent.com/cloudflare/cf/0123456789abcdef0123456789abcdef01234567/packages/cli/src/commands/_generated/_meta/commands.json',
  );
});
