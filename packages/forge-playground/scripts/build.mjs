#!/usr/bin/env node
// Builds (and optionally serves + watches with `--serve`) the Forge Web Playground:
// 1. Compiles `packages/forge-playground/` (`forge-web-wasm`) to `wasm32-unknown-unknown`
// 2. Bundles `packages/forge-playground/ui/app.ts` with esbuild (wiring `forge:plugin/forge@0.5.0` to `arena_host.ts`)
// 3. Compresses the public Cloudflare `openapi.json` baseline to `dist/openapi.baseline.json.gz`

import { execFileSync, execSync } from 'node:child_process';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(webDir, '..', '..');
const distDir = join(webDir, 'dist');
const docsPlaygroundDir = join(repoRoot, 'packages', 'docs', 'public', 'playground');
const isServe = process.argv.includes('--serve');
const isSyncDocs = process.argv.includes('--sync-docs');

mkdirSync(distDir, { recursive: true });

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

function resolveCargoCommand(homeDir) {
  const cargoHomeBin = join(homeDir, '.cargo', 'bin');
  const checkCmd = process.platform === 'win32' ? 'where cargo' : 'command -v cargo';
  let cargoBin = null;
  let pathEnv = process.env.PATH || '';
  try {
    execSync(checkCmd, { stdio: 'ignore' });
    cargoBin = 'cargo';
  } catch {
    const fallbackCargo = join(cargoHomeBin, process.platform === 'win32' ? 'cargo.exe' : 'cargo');
    if (existsSync(fallbackCargo)) {
      cargoBin = fallbackCargo;
      pathEnv = `${cargoHomeBin}${delimiter}${pathEnv}`;
    }
  }
  if (!cargoBin) {
    if (process.platform === 'win32') {
      throw new Error('cargo not found on PATH; install rustup (https://rustup.rs) with target wasm32-unknown-unknown');
    }
    const toolchainTomlPath = join(repoRoot, 'rust-toolchain.toml');
    let channel = 'stable';
    if (existsSync(toolchainTomlPath)) {
      const m = readFileSync(toolchainTomlPath, 'utf8').match(/channel\s*=\s*"([^"]+)"/);
      if (m?.[1]) {
        channel = m[1];
      }
    }
    console.log(`[forge-web] cargo not found on PATH; bootstrapping rustup (${channel} + wasm32-unknown-unknown)...`);
    execFileSync(
      'sh',
      [
        '-c',
        `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "${channel}" --target wasm32-unknown-unknown`,
      ],
      { stdio: 'inherit', env: process.env },
    );
    cargoBin = join(cargoHomeBin, 'cargo');
    pathEnv = `${cargoHomeBin}${delimiter}${pathEnv}`;
  } else if (process.platform !== 'win32') {
    try {
      const installedTargets = execFileSync('rustup', ['target', 'list', '--installed'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, PATH: pathEnv },
      });
      if (!installedTargets.split(/\s+/).includes('wasm32-unknown-unknown')) {
        execFileSync('rustup', ['target', 'add', 'wasm32-unknown-unknown'], {
          cwd: repoRoot,
          stdio: 'inherit',
          env: { ...process.env, PATH: pathEnv },
        });
      }
    } catch {
      // Non-rustup cargo installation; proceed directly to cargo build.
    }
  }
  return { cargoBin, pathEnv };
}

function buildWasm() {
  console.log('[forge-web] Building wasm32-unknown-unknown core...');
  const homeDir = process.env.HOME || '/Users/me';
  const { cargoBin, pathEnv } = resolveCargoCommand(homeDir);
  const remapFlags = [
    `--remap-path-prefix=${repoRoot}=.`,
    `--remap-path-prefix=${homeDir}/.cargo=/cargo`,
    `--remap-path-prefix=${homeDir}=~`,
  ].join(' ');
  execFileSync(
    cargoBin,
    ['build', '--release', '--target', 'wasm32-unknown-unknown', '--manifest-path', join(webDir, 'Cargo.toml')],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        PATH: pathEnv,
        RUSTFLAGS: `${process.env.RUSTFLAGS || ''} ${remapFlags}`.trim(),
      },
    },
  );
  const wasmSrc = join(webDir, 'target', 'wasm32-unknown-unknown', 'release', 'forge_web_wasm.wasm');
  copyFileSync(wasmSrc, join(distDir, 'forge_web_wasm.wasm'));
}

function buildUi() {
  console.log('[forge-web] Bundling UI TypeScript with esbuild...');
  const arenaHostPath = join(webDir, 'ui', 'arena_host.ts');
  const yamlPath = require.resolve('yaml');
  esbuild.buildSync({
    entryPoints: [join(webDir, 'ui', 'app.ts')],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    outfile: join(distDir, 'app.js'),
    minify: false,
    sourcemap: false,
    alias: {
      'forge:plugin/forge@0.5.0': arenaHostPath,
      'forge:plugin/plugin@0.5.0': arenaHostPath,
      yaml: yamlPath,
    },
  });
  const tsCompilerOut = join(distDir, 'ts-compiler.js');
  if (!existsSync(tsCompilerOut)) {
    const tsPath = require.resolve('typescript');
    console.log('[forge-web] Bundling minified ts-compiler.js for in-browser TypeScript LanguageService...');
    esbuild.buildSync({
      stdin: {
        contents: `import ts from ${JSON.stringify(tsPath)}; globalThis.__forgeTs = ts;`,
        resolveDir: repoRoot,
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: ['es2022'],
      minify: true,
      outfile: tsCompilerOut,
    });
  }
  copyFileSync(join(webDir, 'ui', 'index.html'), join(distDir, 'index.html'));
  copyFileSync(join(webDir, 'ui', 'style.css'), join(distDir, 'style.css'));
  const embeddedStatePath = join(distDir, 'embedded-state.json');
  if (existsSync(embeddedStatePath) && process.env.FORGE_KEEP_EMBED !== '1') {
    rmSync(embeddedStatePath, { force: true });
  }
}

const FORGE_RELEASES_URL = new URL('https://github.com/cloudflare/forge/releases/');
const FORGE_RELEASES_API_URL = 'https://api.github.com/repos/cloudflare/forge/releases?per_page=20';
const FORGE_OPENAPI_ASSET = 'openapi.forge.json';

function forgeOpenApiUrl(release = process.env.FORGE_OPENAPI_RELEASE) {
  const revision = release?.trim();
  const assetPath = revision
    ? `download/${encodeURIComponent(revision)}/${FORGE_OPENAPI_ASSET}`
    : `latest/download/${FORGE_OPENAPI_ASSET}`;
  return new URL(assetPath, FORGE_RELEASES_URL);
}

async function resolveLatestOpenApiAssetUrl() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'cloudflare-forge-playground-build',
  };
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const resp = await fetch(FORGE_RELEASES_API_URL, { headers });
  if (!resp.ok) {
    console.warn(
      `[forge-web] Warning: could not list releases from ${FORGE_RELEASES_API_URL} (${resp.status} ${resp.statusText}).`,
    );
    return null;
  }
  const releases = await resp.json();
  if (!Array.isArray(releases)) {
    return null;
  }
  for (const rel of releases) {
    if (!rel || rel.draft || rel.prerelease || !Array.isArray(rel.assets)) {
      continue;
    }
    const asset = rel.assets.find(
      (a) => a && a.name === FORGE_OPENAPI_ASSET && typeof a.browser_download_url === 'string',
    );
    if (asset) {
      return asset.browser_download_url;
    }
  }
  return null;
}

async function buildBaselineGz() {
  const baselinePath = process.env.FORGE_OPENAPI_SPEC?.trim();
  const outGzPath = join(distDir, 'openapi.baseline.json.gz');
  if (baselinePath && existsSync(baselinePath)) {
    if (existsSync(outGzPath)) {
      const srcMtime = statSync(baselinePath).mtimeMs;
      const dstMtime = statSync(outGzPath).mtimeMs;
      if (dstMtime >= srcMtime) {
        return;
      }
    }
    console.log(`[forge-web] Compressing baseline ${baselinePath} -> dist/openapi.baseline.json.gz...`);
    const raw = readFileSync(baselinePath);
    const gz = gzipSync(raw, { level: 6 });
    writeFileSync(outGzPath, gz);
    console.log(
      `[forge-web] Wrote dist/openapi.baseline.json.gz (${(gz.byteLength / 1024).toFixed(1)} KB from ${(raw.byteLength / (1024 * 1024)).toFixed(1)} MB)`,
    );
    return;
  }
  if (existsSync(outGzPath) && !process.env.FORGE_OPENAPI_RELEASE) {
    return;
  }
  const explicitRelease = process.env.FORGE_OPENAPI_RELEASE?.trim();
  let url = forgeOpenApiUrl(explicitRelease);
  console.log(`[forge-web] Fetching baseline from ${url.href}...`);
  let resp = await fetch(url);
  if (!resp.ok && resp.status === 404 && !explicitRelease) {
    // Non-spec releases (e.g. `forge@0.4.0`) can supersede `openapi@*` as GitHub's `latest`.
    const fallbackUrl = await resolveLatestOpenApiAssetUrl();
    if (fallbackUrl) {
      url = new URL(fallbackUrl);
      console.log(`[forge-web] Latest release lacks ${FORGE_OPENAPI_ASSET}; falling back to ${url.href}...`);
      resp = await fetch(url);
    }
  }
  if (!resp.ok) {
    console.warn(`[forge-web] Warning: could not fetch ${url.href} (${resp.status} ${resp.statusText}).`);
    return;
  }
  const raw = Buffer.from(await resp.arrayBuffer());
  const gz = gzipSync(raw, { level: 6 });
  writeFileSync(outGzPath, gz);
  console.log(
    `[forge-web] Wrote dist/openapi.baseline.json.gz (${(gz.byteLength / 1024).toFixed(1)} KB from ${(raw.byteLength / (1024 * 1024)).toFixed(1)} MB)`,
  );
}
function writeCloudflareBuildOutput() {
  const v0Dir = join(webDir, '.cloudflare', 'output', 'v0');
  const workerDir = join(v0Dir, 'workers', 'default');
  const bundleDir = join(workerDir, 'bundle');
  const assetsDir = join(workerDir, 'assets');
  mkdirSync(bundleDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  const isPreview = process.env.CLOUDFLARE_PREVIEW_BUILD === 'true' || process.env.CLOUDFLARE_PREVIEW_BUILD === '1';
  writeFileSync(join(v0Dir, 'config.json'), JSON.stringify({ buildContext: { isPreview } }));
  const workerScript = `export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
`;
  writeFileSync(join(bundleDir, 'worker.mjs'), workerScript);
  writeFileSync(
    join(workerDir, 'worker.config.json'),
    JSON.stringify({
      name: 'forge-playground',
      compatibilityDate: '2026-10-06',
      previewUrls: true,
      assets: {},
      env: {
        ASSETS: {
          type: 'assets',
        },
      },
      manifest: {
        type: 'partial',
        mainModule: 'worker.mjs',
        modules: {},
      },
      observability: { enabled: true },
    }),
  );
  for (const name of [
    'index.html',
    'app.js',
    'ts-compiler.js',
    'style.css',
    'forge_web_wasm.wasm',
    'openapi.baseline.json.gz',
    'embedded-state.json',
  ]) {
    const src = join(distDir, name);
    if (existsSync(src)) {
      copyFileSync(src, join(assetsDir, name));
    }
  }
}

function syncDocsPublicAssets() {
  mkdirSync(docsPlaygroundDir, { recursive: true });
  rmSync(join(docsPlaygroundDir, 'index.html'), { force: true });
  for (const name of ['app.js', 'ts-compiler.js', 'style.css', 'forge_web_wasm.wasm', 'openapi.baseline.json.gz']) {
    const src = join(distDir, name);
    if (existsSync(src)) {
      copyFileSync(src, join(docsPlaygroundDir, name));
    }
  }
  console.log('[forge-web] Synced Playground assets -> packages/docs/public/playground/');
}

buildWasm();
buildUi();
await buildBaselineGz();
writeCloudflareBuildOutput();
if (isSyncDocs) {
  syncDocsPublicAssets();
}
console.log('[forge-web] Build complete -> packages/forge-playground/dist/');
if (isServe) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
    '.gz': 'application/octet-stream',
  };

  let debounceTimer;
  watch(join(webDir, 'ui'), { recursive: true }, () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        buildUi();
        if (isSyncDocs) {
          syncDocsPublicAssets();
        }
        console.log('[forge-web] Rebuilt UI assets.');
      } catch (err) {
        console.error('[forge-web] UI rebuild error:', err);
      }
    }, 100);
  });

  watch(join(webDir, 'src'), { recursive: true }, () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        buildWasm();
        if (isSyncDocs) {
          syncDocsPublicAssets();
        }
        console.log('[forge-web] Rebuilt WASM core.');
      } catch (err) {
        console.error('[forge-web] WASM rebuild error:', err);
      }
    }, 200);
  });

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${host}:${port}`);
    const reqUrl = parsedUrl.pathname;
    const safeRel = reqUrl === '/' ? 'index.html' : reqUrl.replace(/^\/+/, '');
    const filePath = resolve(distDir, safeRel);
    if (
      (filePath !== distDir && !filePath.startsWith(`${distDir}${sep}`)) ||
      !existsSync(filePath) ||
      statSync(filePath).isDirectory()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = extname(filePath);
    res.writeHead(200, {
      'Content-Type': Object.hasOwn(mimeTypes, ext) ? mimeTypes[ext] : 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    createReadStream(filePath).pipe(res);
  });

  server.listen(port, host, () => {
    console.log(`\n  Forge Playground dev server running at: http://${host}:${port}/\n`);
  });
}
