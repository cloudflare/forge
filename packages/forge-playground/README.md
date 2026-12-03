# Forge Web Playground

In-browser OpenAPI 3.x compiler, SDK/CLI diff explorer, and dry-run sandbox powered by `forge` compiled to `wasm32-unknown-unknown`.

Every compilation, cross-bundle conflict check, TypeScript LanguageService typecheck (`Try in TS`), and `cf` CLI dry-run simulation (`Try cf CLI`) runs locally in the browser with no server execution or live API calls.

## Generating Shareable Playground Links

You can link to any OpenAPI 3.x specification or pull-request diff in three ways:

### 1. Zero-Script Query URLs (Public / CORS-Accessible Raw Files)

When your OpenAPI YAML or JSON files are publicly reachable (for example `raw.githubusercontent.com`, GitHub Gists, or public CI artifacts), link directly with query parameters -- no build step or script required:

```text
# Open a standalone OpenAPI spec
https://<docs-host>/playground/?url=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml

# Open a Before vs. After PR diff between two OpenAPI specs
https://<docs-host>/playground/?before=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml&after=https://raw.githubusercontent.com/<org>/<repo>/<pr-sha>/openapi.yaml
```

Standalone OpenAPI specs (without Cloudflare's `info.x-public-prefix`) load directly without downloading Cloudflare's baseline schema bundle.

### 2. Compressed `#s=` Links via `encode-link` (Local / Private Specs & CI PR Comments)

For local files, private repositories, or compact PR comment links that embed the minimal semantic OpenAPI delta directly in the URL fragment (`#s=<deflate-raw+base64url>` -- never sent to a server):

```bash
# Standalone OpenAPI spec -> #s= link
pnpm --filter forge-playground encode-link -- --spec ./openapi.yaml

# Before vs. After PR diff -> #s= link (embeds baseline + minimal semantic delta)
pnpm --filter forge-playground encode-link -- --before ./main-openapi.yaml --after ./pr-openapi.yaml

# Open directly in the interactive cf CLI dry-run simulator or TypeScript SDK sandbox
pnpm --filter forge-playground encode-link -- --spec ./openapi.yaml --view try-cli
pnpm --filter forge-playground encode-link -- --spec ./openapi.yaml --plugin 0 --view try-ts

# Automatic fallback to ?before=&after= when compressed #s= exceeds 8,000 chars
pnpm --filter forge-playground encode-link -- \
  --before ./main-openapi.yaml \
  --after ./pr-openapi.yaml \
  --before-url "https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml" \
  --after-url "https://raw.githubusercontent.com/<org>/<repo>/<sha>/openapi.yaml"
```

You can also invoke the script directly with Node (no global install needed):

```bash
node packages/forge-playground/scripts/encode-link.mjs --help
```

By default `encode-link` targets the local standalone dev server (`http://127.0.0.1:8787/`); set `--base-url https://<docs-host>/playground/` (or `FORGE_PLAYGROUND_URL`) to target a deployed Playground instance.

### 3. Self-Contained Static Preview Bundle (`--embed-out`)

When a spec or diff is private and too large to fit inside a URL fragment (~8 KB browser/chat platform limit), generate a static directory containing the WASM engine, UI assets, and pre-baked `embedded-state.json`:

```bash
pnpm --filter forge-playground encode-link -- \
  --before ./main-openapi.yaml \
  --after ./pr-openapi.yaml \
  --embed-out ./preview-dist
```

Deploy `./preview-dist` to any static host (Cloudflare Workers Assets, GitHub Pages, S3, or any static file server).

### GitHub Actions PR Comment Example

```yaml
- name: Comment Forge Playground diff link
  if: github.event_name == 'pull_request'
  env:
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    FORGE_PLAYGROUND_URL: https://<docs-host>/playground/
  run: |
    git show "origin/${{ github.base_ref }}:openapi.yaml" > /tmp/before.yaml
    url=$(pnpm --filter forge-playground encode-link -- --before /tmp/before.yaml --after ./openapi.yaml)
    gh pr comment "${{ github.event.pull_request.number }}" --edit-last --create-if-none \
      --body "OpenAPI SDK & CLI diff: [Open in Forge Playground](${url})"
```

## Local Development & Self-Hosting

```bash
# Run inside the Forge docs site at http://localhost:4321/playground/
pnpm --filter forge-docs dev

# Build the Forge docs site + /playground/ route
pnpm --filter forge-docs build

# Start standalone playground dev server with file watching (default: http://127.0.0.1:8787)
pnpm --filter forge-playground dev

# Build standalone static + Cloudflare Worker bundle into packages/forge-playground/dist/
pnpm --filter forge-playground build

# Build with your own default OpenAPI baseline instead of Cloudflare api-schemas
FORGE_OPENAPI_SPEC=./my-baseline-openapi.json pnpm --filter forge-playground build
```
