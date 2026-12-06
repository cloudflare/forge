# Forge Web Playground

In-browser OpenAPI 3.x compiler, SDK/Cap'n Web diff explorer, Custom Plugin runner (JS/TS and compiled `.wasm` Forge WIT Components), and TypeScript SDK sandbox powered by `forge` compiled to `wasm32-unknown-unknown`.

Live compilation, full-picture conflict checking, TypeScript LanguageService typecheck ("Try in TS"), and custom plugin execution run locally in the browser with no server execution or live API calls.

## Generating Shareable Playground Links

You can link to any OpenAPI 3.x spec, Before vs. After PR diff, or partial patch using either query URLs or compressed `#s=` hash links — no build step or script required:

- **Open a standalone OpenAPI spec:** `https://docs-host/playground/?url=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml`
- **Open a Before vs. After PR diff between two OpenAPI specs:** `https://docs-host/playground/?before=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml&after=https://raw.githubusercontent.com/<org>/<repo>/<pr-sha>/openapi.yaml`

Or run `encode-link.mjs` from CI or locally to generate a compact PR comment link (embedding minimal semantic OpenAPI deltas directly in the `#s=` URL fragment, with automatic fallback to `?before=&after=` for large specs):

```bash
# Standalone OpenAPI spec -> #s= link
pnpm --filter forge-playground encode-link -- --spec ./openapi.yaml

# Before vs. After PR diff -> #s= link (embeds baseline + minimal delta)
pnpm --filter forge-playground encode-link -- --before ./main-openapi.yaml --after ./pr-openapi.yaml

# Open directly in the interactive TypeScript SDK sandbox
pnpm --filter forge-playground encode-link -- --spec ./openapi.yaml --plugin 0 --view try-ts

# Automatic fallback to ?before=&after= when compressed #s= exceeds 48,000 chars
pnpm --filter forge-playground encode-link -- \
  --before ./main-openapi.yaml --after ./pr-openapi.yaml \
  --before-url "https://raw.githubusercontent.com/org/repo/main/openapi.yaml" \
  --after-url "https://raw.githubusercontent.com/org/repo/pr-branch/openapi.yaml"
```

By default `encode-link.mjs` targets the local standalone dev server (`http://127.0.0.1:8787/`). Set `--base-url https://docs-host/playground/` (or `FORGE_PLAYGROUND_URL`) to target a deployed Playground instance.

### Self-Contained Static Preview Bundle (`--embed-out`)

When a spec or diff is private and too large to fit inside a URL fragment (~48 KB cap), generate a static directory containing the WASM engine, UI assets, and pre-baked `embedded-state.json`:

```bash
pnpm --filter forge-playground encode-link -- \
  --before ./main-openapi.yaml \
  --after ./pr-openapi.yaml \
  --embed-out ./preview-dist
# Deploy ./preview-dist to any static host (Cloudflare Workers Assets, GitHub Pages, S3, or any static file server)
```

### GitHub Actions PR Comment Example

```yaml
- name: Comment Forge Playground diff link
  if: github.event_name == 'pull_request'
  env:
    GH_TOKEN: ${{ github.token }}
    FORGE_PLAYGROUND_URL: https://your-docs-host/playground/
  run: |
    url=$(pnpm --filter forge-playground encode-link -- --before main-openapi.yaml --after pr-openapi.yaml)
    gh pr comment "${{ github.event.pull_request.number }}" --edit-last --create-if-none \
      --body "OpenAPI SDK diff: [Open in Forge Playground](${url})"
```

## Local Development & Self-Hosting

```bash
# Run inside the Forge docs site at http://localhost:4321/playground/
pnpm --filter forge-docs dev

# Build the Forge docs site + /playground/ route
pnpm --filter forge-docs build

# Start standalone playground dev server with file watching (default: http://127.0.0.1:8787/)
pnpm --filter forge-playground dev

# Build standalone static assets into packages/forge-playground/dist/
pnpm --filter forge-playground build
```
