import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutTokenPermissions } from './token-permissions.ts';

const sentence = '<p>Accepted token permissions (at least one required): <code>Workers Scripts Read</code>.</p>';

test('drops the token permissions sentence that ends a description', () => {
  assert.equal(withoutTokenPermissions(`<p>Lists the Workers.</p>\n${sentence}`), '<p>Lists the Workers.</p>');
});

test('leaves nothing of a description that is only the sentence', () => {
  assert.equal(withoutTokenPermissions(sentence), undefined);
});

test('keeps a description without the sentence as it is', () => {
  assert.equal(withoutTokenPermissions('<p>Lists the Workers.</p>'), '<p>Lists the Workers.</p>');
  assert.equal(withoutTokenPermissions(undefined), undefined);
});
