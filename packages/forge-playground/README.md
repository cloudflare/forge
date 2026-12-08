# Forge Web Playground

In-browser OpenAPI 3.x compiler, SDK/Cap'n Web/IR Explorer diff viewer, Custom Plugin runner (JS/TS and compiled `.wasm` Forge WIT Components), and interactive plugin sandboxes (TypeScript LanguageService, Preview/IR Explorer, and CLI dry-run) powered by `forge` compiled to `wasm32-unknown-unknown`.

Live compilation, full-picture conflict checking, TypeScript typechecking, Markdown/JSON/IR exploration, CLI dry-run synthesis, and custom plugin execution run locally in the browser with no server execution or live API calls.

## URL Query Parameters

You can link to any CORS-enabled OpenAPI 3.X spec, Before vs. After diff, or compiled `.wasm` Forge plugin using query parameters:

- **Open a standalone OpenAPI spec:**
  `https://docs-host/playground/?url=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml`
- **Open a Before vs. After diff between two OpenAPI specs:**
  `https://docs-host/playground/?before=https://raw.githubusercontent.com/<org>/<repo>/main/openapi.yaml&after=https://raw.githubusercontent.com/<org>/<repo>/pr-branch/openapi.yaml`
- **Open against a custom baseline URL:**
  `https://docs-host/playground/?baseline=https://raw.githubusercontent.com/<org>/<repo>/main/baseline.yaml`
- **Auto-load and activate a compiled `.wasm` WIT Forge plugin on startup:**
  `https://docs-host/playground/?plugin=/plugins/my-plugin.wasm`
  (Same-origin paths and configured plugin IDs auto-load immediately; cross-origin `http(s)://` URLs show an explicit confirmation prompt before fetching or executing. Combines with `?url=`, `?before=&after=`, or `?baseline=`.)

## Host Configuration (`playground.config.json`)

Self-hosted deployments can serve an optional same-origin `playground.config.json` alongside the playground assets to register trusted same-origin `.wasm` WIT plugins as first-class generator tabs, a default same-origin OpenAPI baseline (JSON, YAML, or gzipped `.json.gz`), domain-specific example specs/patches, and optional same-origin authentication endpoints for private artifact proxies without modifying the playground codebase:

```json
{
  "plugins": [
    {
      "id": "my-cli",
      "label": "My CLI Plugin",
      "url": "/plugins/my-cli.wasm",
      "default": true,
      "sandbox": {
        "kind": "cli",
        "label": "Try My CLI",
        "cli": {
          "binName": "my-cli"
        }
      }
    }
  ],
  "baseline": {
    "url": "/baselines/openapi.json.gz",
    "label": "My API"
  },
  "examples": [
    {
      "id": "add-endpoint",
      "label": "Add Endpoint Patch",
      "url": "/examples/add-endpoint.json",
      "useBaseline": true
    }
  ],
  "auth": {
    "loginUrl": "/auth/login",
    "claimUrl": "/auth/claim",
    "logoutUrl": "/auth/logout",
    "tokenHeader": "X-Playground-Auth",
    "onDemand": true,
    "label": "SSO",
    "protectedPathPrefixes": ["/private/"]
  }
}
```

- Only same-origin `http(s)` URLs are accepted for plugins, baseline, examples, and auth endpoints.
- When `baseline` is configured and no `?baseline=`, `?before=`, `?after=`, or `?url=` query parameter overrides it, the playground loads that baseline on startup (decompressing gzip payloads transparently) and adds it to the baseline selector dropdown.
- When `examples` is configured, the Examples dropdown lists those deployment-specific specs/patches instead of the built-in Petstore examples; entries with `"useBaseline": true` apply directly against the configured `baseline`.
- When a plugin sets `"default": true` and no `?plugin=` parameter overrides it, that plugin is selected on load.
- Configured plugins can also be referenced directly via `?plugin=<id>`.
- When `auth` is configured, deployments can either use a session cookie backed by `statusUrl` or a tab-scoped, zero-persistence token flow backed by `claimUrl` (`POST` returning `{ "authenticated": true, "token": "...", "user"?: ... }`) sent only in `tokenHeader` (default `X-Playground-Auth`) on requests matching `protectedPathPrefixes` and revoked via `logoutUrl` on sign-out or tab close (`pagehide`). Setting `"onDemand": true` keeps sign-in controls hidden until the page actually requests a protected URL or receives HTTP `401`.
- Remote URLs are fetched directly by the browser, so the target host must allow cross-origin requests (CORS) or be served from the same origin. For private specs or local files, upload or drag-and-drop the OpenAPI JSON/YAML or `.wasm` component directly in the UI.

## Interactive Plugin Sandboxes

Every generator tab (built-in, hosted via `playground.config.json`, uploaded `.wasm`, or live Custom JS/TS) can expose a **Try** sandbox mode alongside the diff viewer:

- **TypeScript (`kind: "typescript"`)**: In-browser TypeScript 5.9 LanguageService with live diagnostics, autocomplete, quick-info hover, optional `ambientDts` declarations, and `moduleAliases` (used by built-in TypeScript SDK, Cap'n Web RPC with `capnweb` + `#sdk` shims, and any plugin emitting `.ts`/`.d.ts`).
- **Preview / IR Explorer (`kind: "preview"`)**: Safe Markdown and collapsible JSON preview alongside a searchable Forge IR Explorer (used by built-in IR Inspector, plugins emitting `.md`/`.json`, and as an IR Explorer fallback for any plugin with a valid Forge IR).
- **CLI Dry-Run (`kind: "cli"`)**: Interactive command bar with autocomplete, history, flag/enum/JSON validation, and synthesized HTTP + `curl` preview driven by the Forge IR or a plugin-emitted `.forge-playground/cli.json` manifest.

Sandboxes resolve automatically from generated files with zero config, or plugins can declare one explicitly via:

1. Host `playground.config.json` (`plugins[].sandbox`),
2. Custom JS/TS plugin `export const sandbox = { ... }`, or
3. A generated `.forge-playground/sandbox.json` manifest file.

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
