/**
 * Runs forge's `openapi` subcommands as an async Node API.
 *
 * ```ts
 * import { applyOverlay } from "@cloudflare/forge/openapi";
 *
 * const merged = await applyOverlay(spec, "overlay.yaml");
 * ```
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../bin/forge.cjs', import.meta.url));

/**
 * Applies one or more OpenAPI Overlay documents to `spec` with
 * `forge openapi overlay` and returns the merged spec as a parsed object.
 *
 * Forge applies the overlays in order, following the semantics of OpenAPI
 * Overlay 1.0, 1.1, and 1.2. Does no network access; the overlays may
 * only reference other local files through `$self` and `extends`.
 *
 * Throws with forge's own message on parse or apply failures. The
 * overlay path is always included in the message so callers can tell
 * which overlay failed.
 */
export async function applyOverlay(spec: unknown, ...overlayPaths: readonly string[]): Promise<unknown> {
  if (overlayPaths.length === 0) {
    throw new Error('applyOverlay: at least one overlay path is required');
  }
  const { stdout, stderr, code } = await run(
    process.execPath,
    [launcher, 'openapi', 'overlay', '-', ...overlayPaths],
    JSON.stringify(spec),
  );
  if (code !== 0) {
    let message = stderr.replace(/^forge: /, '').trim() || `forge exited ${code}`;
    if (!overlayPaths.some((p) => message.includes(p))) {
      message = `${overlayPaths.join(', ')}: ${message}`;
    }
    throw new Error(message);
  }
  return JSON.parse(stdout);
}

interface Result {
  stdout: string;
  stderr: string;
  code: number | null;
}

function run(bin: string, args: readonly string[], input: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args as string[], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) =>
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        code,
      }),
    );
    child.stdin.end(input);
  });
}
