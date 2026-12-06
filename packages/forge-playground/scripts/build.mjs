#!/usr/bin/env node
// Builds (and optionally serves + watches) the open-source Forge Web Playground:
// 1. Compiles `packages/forge-playground/` (`forge-web-wasm`) to `wasm32-unknown-unknown`
// 2. Bundles `packages/forge-playground/ui/app.ts` with esbuild (wiring `forge:plugin/forge@0.6.0` to `arena_host.ts`)
// 3. Emits static playground assets (+ optional Cloudflare Worker bundle) into `dist/` and syncs to `packages/docs/public/playground/`
import { execFileSync, execSync } from 'node:child_process';
import { copyFileSync, createReadStream, existsSync, mkdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

async function buildUi() {
  console.log('[forge-web] Bundling UI TypeScript with esbuild...');
  const arenaHostPath = join(webDir, 'ui', 'arena_host.ts');
  const yamlPath = require.resolve('yaml');
  esbuild.buildSync({
    entryPoints: [join(webDir, 'ui', 'app.ts')],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    outfile: join(distDir, 'app.js'),
    minify: true,
    sourcemap: false,
    alias: {
      'forge:plugin/forge@0.6.0': arenaHostPath,
      'forge:plugin/plugin@0.6.0': arenaHostPath,
      yaml: yamlPath,
    },
  });
  esbuild.buildSync({
    entryPoints: [join(webDir, 'ui', 'wasm_worker.ts')],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    outfile: join(distDir, 'wasm-worker.js'),
    minify: true,
    sourcemap: false,
    alias: {
      'forge:plugin/forge@0.6.0': arenaHostPath,
      'forge:plugin/plugin@0.6.0': arenaHostPath,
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
  const transpilerOut = join(distDir, 'wasm-plugin-transpiler.js');
  const coreWasmName = 'js-component-bindgen-component.core.wasm';
  const core2WasmName = 'js-component-bindgen-component.core2.wasm';
  const forgeRequire = createRequire(join(repoRoot, 'packages', 'forge', 'package.json'));
  const jcoRequire = createRequire(forgeRequire.resolve('@bytecodealliance/jco'));
  const jcoVendorDir = resolve(dirname(jcoRequire.resolve('@bytecodealliance/jco-transpile')), '../vendor');
  const wasiShimPath = join(webDir, 'ui', 'wasi_shim.ts');
  console.log('[forge-web] Bundling lazy wasm-plugin-transpiler.js for in-browser .wasm plugin execution...');
  await esbuild.build({
    entryPoints: [join(webDir, 'ui', 'wasm_plugin_transpiler.ts')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    outfile: transpilerOut,
    plugins: [
      {
        name: 'jco-bindgen-browser',
        setup(build) {
          build.onResolve({ filter: /^virtual:jco-bindgen$/ }, () => ({
            path: join(jcoVendorDir, 'js-component-bindgen-component.js'),
          }));
          build.onResolve({ filter: /^@bytecodealliance\/preview2-shim\// }, () => ({
            path: wasiShimPath,
          }));
          build.onResolve({ filter: /^node:fs\/promises$/ }, () => ({
            path: 'node:fs/promises',
            namespace: 'browser-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'browser-stub' }, () => ({
            contents: 'export function readFile() { throw new Error("node:fs/promises is unavailable in browser"); }',
            loader: 'js',
          }));
        },
      },
    ],
  });
  for (const coreName of [coreWasmName, core2WasmName]) {
    const srcCore = join(jcoVendorDir, coreName);
    const dstCore = join(distDir, coreName);
    if (!existsSync(dstCore)) {
      copyFileSync(srcCore, dstCore);
    }
  }
  copyFileSync(join(webDir, 'ui', 'index.html'), join(distDir, 'index.html'));
  esbuild.buildSync({
    entryPoints: [join(webDir, 'ui', 'style.css')],
    bundle: false,
    minify: true,
    sourcemap: false,
    outfile: join(distDir, 'style.css'),
  });
  rmSync(join(distDir, 'openapi.baseline.json.gz'), { force: true });
  const embeddedStatePath = join(distDir, 'embedded-state.json');
  if (existsSync(embeddedStatePath) && process.env.FORGE_KEEP_EMBED !== '1') {
    rmSync(embeddedStatePath, { force: true });
  }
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
    'wasm-worker.js',
    'ts-compiler.js',
    'wasm-plugin-transpiler.js',
    'js-component-bindgen-component.core.wasm',
    'js-component-bindgen-component.core2.wasm',
    'style.css',
    'forge_web_wasm.wasm',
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
  rmSync(join(docsPlaygroundDir, 'openapi.baseline.json.gz'), { force: true });
  rmSync(join(docsPlaygroundDir, 'openapi_baseline.json.gz'), { force: true });
  for (const name of [
    'app.js',
    'wasm-worker.js',
    'ts-compiler.js',
    'wasm-plugin-transpiler.js',
    'js-component-bindgen-component.core.wasm',
    'js-component-bindgen-component.core2.wasm',
    'style.css',
    'forge_web_wasm.wasm',
  ]) {
    const src = join(distDir, name);
    if (existsSync(src)) {
      copyFileSync(src, join(docsPlaygroundDir, name));
    }
  }
  console.log('[forge-web] Synced Playground assets -> packages/docs/public/playground/');
}

buildWasm();
await buildUi();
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
    debounceTimer = setTimeout(async () => {
      try {
        await buildUi();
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
