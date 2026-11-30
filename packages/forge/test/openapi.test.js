import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { applyOverlay } from '../plugin/openapi.js';

const WIN32 = process.platform === 'win32';

/** Writes an executable POSIX stub binary at `path`. */
function writeStub(path, body) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** Runs `fn` with FORGE_BINARY pointed at a temporary stub binary. */
async function withForgeStub(stubBody, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-overlay-test-'));
  const stub = join(dir, 'forge-stub');
  writeStub(stub, stubBody);
  const prev = process.env.FORGE_BINARY;
  process.env.FORGE_BINARY = stub;
  try {
    return await fn(stub);
  } finally {
    if (prev === undefined) {
      delete process.env.FORGE_BINARY;
    } else {
      process.env.FORGE_BINARY = prev;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('applyOverlay pipes the spec through forge and returns the merged document', { skip: WIN32 }, async () => {
  await withForgeStub(
    '#!/bin/sh\ncat > /dev/null\nprintf \'{"openapi":"3.1.0","info":{"title":"stub"}}\'\n',
    async () => {
      const merged = await applyOverlay({ openapi: '3.1.0' }, 'ignored.yaml');
      assert.deepEqual(merged, { openapi: '3.1.0', info: { title: 'stub' } });
    },
  );
});

test('applyOverlay surfaces forge stderr and prefixes the overlay path when missing', { skip: WIN32 }, async () => {
  await withForgeStub("#!/bin/sh\ncat > /dev/null\nprintf 'forge: overlay apply failed\\n' >&2\nexit 1\n", async () => {
    await assert.rejects(
      () => applyOverlay({}, '/tmp/my-overlay.yaml'),
      (err) => err.message === '/tmp/my-overlay.yaml: overlay apply failed',
    );
  });
});

test("applyOverlay leaves forge's own path prefix untouched", { skip: WIN32 }, async () => {
  await withForgeStub(
    "#!/bin/sh\ncat > /dev/null\nprintf 'forge: /tmp/my-overlay.yaml: parse error\\n' >&2\nexit 1\n",
    async () => {
      await assert.rejects(
        () => applyOverlay({}, '/tmp/my-overlay.yaml'),
        (err) => err.message === '/tmp/my-overlay.yaml: parse error',
      );
    },
  );
});

test('applyOverlay rejects when no overlay paths are given', async () => {
  await assert.rejects(() => applyOverlay({}), /at least one overlay path/);
});
