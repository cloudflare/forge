# RFC 0003: OpenAPI overlay as a Node.js API

## Summary

Expose `forge openapi overlay` as a Node.js function on `@cloudflare/forge/openapi`, backed by the `@cloudflare/forge` WebAssembly library the way `parse()` already is. Callers pass sources that are either on disk or in memory and the function returns the merged spec as a parsed object. No subprocess, no tempfiles.

```ts
import { applyOverlay, Source } from '@cloudflare/forge/openapi';

const merged = await applyOverlay({
  spec: Source.file('openapi.yaml'),
  overlays: [Source.virtual('overlays/fix.yaml', fetchedBytes)],
});
```

## Motivation

The current overlay subcommand is CLI-only. Downstream Node.js tools that want to apply an overlay as part of a generation pipeline have two choices:

1. **Pull in `@redocly/openapi-core`** as a second overlay engine. The result is two implementations in the same pipeline, with different error wording, different `$ref` behaviour and a different interpretation of edge cases.
2. **Shell out to the `forge` binary** themselves. This works, but every caller writes the same `createRequire` + `require.resolve('@cloudflare/forge/package.json')` + `bin/forge.cjs` dance, picks a `maxBuffer`, parses stderr by hand, and wraps the subprocess error with the overlay path forge omits from apply-time errors.

Both leak the implementation into every caller. The right boundary is a Node.js function in `@cloudflare/forge` with a small, explicit API, backed by the same Rust that the CLI runs.

## Non-goals

- **Not a bundler.** This RFC covers `forge openapi overlay`. Other `openapi` subcommands (future `bundle`, `normalize` as a function) are out of scope but can live under the same subpath later.
- **Not a file reader or writer.** The function does not open or create files on behalf of the caller beyond what the Rust overlay engine already reads for `extends` resolution, and only when the caller opted into that with a `Source.file(...)`. Writing the merged output to disk is the caller's job.
- **No network I/O.** The overlay engine already refuses non-local URIs; this API inherits that rule.

## API

### The subpath

`@cloudflare/forge/openapi`, a new subpath export on the existing `@cloudflare/forge` package. The subpath is scoped to `openapi` so additional OpenAPI-to-OpenAPI transforms can slot in without another export or renaming.

### `Source`

Each spec and each overlay is a `Source`. A `Source` is one of three kinds, and every kind is constructed through a factory so the kind is visible at the call site:

```ts
type Content = string | Uint8Array | object;

export type Source =
  | { readonly kind: 'file';    readonly path: string }
  | { readonly kind: 'inline';  readonly content: Content }
  | { readonly kind: 'virtual'; readonly path: string | URL;
                                readonly content: Content };

export const Source: {
  file(path: string): Source;
  inline(content: Content): Source;
  virtual(path: string | URL, content: Content): Source;
};
```

`Source.file(path)` reads from the real filesystem when the overlay engine needs the content. The path is both the content source and the base URI for anything that resolves against it.

`Source.inline(content)` is in memory and has no path. Because it has no base URI, relative references inside it (`extends: '../spec.yaml'`, relative `$ref`) cannot resolve and the engine errors. Absolute references (`extends: 'file:/abs/path/openapi.yaml'`, or an absolute URI that another source in the same call owns) work fine: they go through the same host import as any other URI and land on disk or in the virtual map. Nothing else in the call can reference the inline source, since it has no URI to point at; the engine identifies it in errors by a generated `urn:forge:inline:<n>` URI, which tells the caller the source was passed inline.

`Source.virtual(path, content)` is in memory with an explicit URI the engine uses for resolution. The path is a key only; the engine never reads it from disk. This is how a caller fetches an overlay over the network and still lets its `extends: '../openapi.yaml'` resolve against a real spec on disk, or against another virtual source in the same call.

`Content` is `string | Uint8Array | object`. A string or `Uint8Array` is passed through byte-identical. An object is serialized to JSON before the engine sees it. Streams are not accepted; the engine needs every source available before it starts because `extends` can route it to any of them.

The three factories are the only entry points. Plain-data records (`{ kind: 'file', path }`, etc.) are the runtime shape but are not the documented construction path; the factories keep the call site readable and give the Rust side a stable discriminator to pattern-match on.

### `applyOverlay`

```ts
interface ApplyOverlayOptions {
  readonly spec?: Source;
  readonly overlays: readonly Source[];
}

export function applyOverlay(options: ApplyOverlayOptions): Promise<unknown>;
```

Returns the merged spec as a parsed JavaScript value. Throws with the engine's own error message on failure, prefixed with the overlay URI when the engine omits it on apply-time errors.

`spec` is optional so Mode A (a single overlay whose `extends` names the spec) works without a dummy entry:

```ts
applyOverlay({
  overlays: [Source.file('overlays/fix.yaml')],
});
```

### Example call sites

```ts
import { applyOverlay, Source } from '@cloudflare/forge/openapi';

// Self-contained
applyOverlay({
  spec: Source.inline(specObj),
  overlays: [Source.inline(overlayText)],
});

// Everything on disk
applyOverlay({
  spec: Source.file('openapi.yaml'),
  overlays: [Source.file('overlays/fix.yaml')],
});

// Overlay fetched from a registry, spec on disk via `extends`
applyOverlay({
  overlays: [Source.virtual('overlays/fix.yaml', fetchedBytes)],
});

// Mixed: disk spec, inline overlay
applyOverlay({
  spec: Source.file('openapi.yaml'),
  overlays: [Source.inline(fetchedSelfContained)],
});
```

## Semantics

### Resolution

`extends` and relative `$ref`s in overlay `update` bodies are resolved against the source's URI:

- `Source.file(path)`: the file's absolute path as a `file:` URI.
- `Source.virtual(path, content)`: the caller's `path`, taken as a URI reference.
- `Source.inline(content)`: a generated `urn:forge:inline:<n>` URI. The source has no base URI, so relative references inside it don't resolve; absolute ones (`file:`, or a URI another source owns) do. Nothing else can reference the inline source itself.

Resolution routes through one host import: a `read-file(uri)` function the WASM module calls into. The host implementation checks the virtual map first, then falls back to the real filesystem for `file:` URIs, and errors on `urn:forge:inline:` URIs or any URI not in the virtual map and not a readable `file:` URI. The caller never implements this directly; it is how the library bridges the two source kinds under one engine.

Non-local URIs (`http`, `https`, non-local `file:` authorities) are rejected by the overlay engine, matching the CLI's security profile.

### Order and composition

The algorithm is independent of source kind. For each call:

1. **Pick the base document.** If `spec` is passed, that document is the base (Mode B). If `spec` is omitted, there must be exactly one overlay and it must carry `extends`; the `extends` URI resolves through the host import to find the base (Mode A).
2. **Apply overlays in array order.** For each overlay, every `action` runs in document order: its JSONPath selector matches nodes against the current document, then the `update` body is merged in or `remove` is applied. The next overlay sees the result.
3. **Resolve `$ref` and `extends` through the host import.** The engine resolves any reference against its containing source's base URI, then calls `read-file(uri)` with the absolute result. The host looks the URI up in the virtual map first, then on disk for `file:` URIs, and errors otherwise. Whether the URI happens to land on a file, a virtual source, or nothing in particular is transparent to the merge.

Mixing kinds within one call is supported; an overlay's `extends` or `$ref` may point at a different kind than the overlay itself, and the host import handles both. `extends` on an overlay in Mode B (with `spec` already chosen) is ignored: the explicit `spec` wins, and the same overlay can be used in either mode without rewriting it.

### Return value

A parsed JavaScript value. The engine's output is JSON; the API calls `JSON.parse` once before returning. Callers that need the raw bytes or format-preserving YAML output should use the CLI with `--out`; a JSON round-trip loses YAML comments and anchors regardless of where the parsing happens.

### Errors

A rejected promise, with the engine's error message. The error message includes the URI of the offending source. When the engine omits the URI on apply-time errors, the wrapper prepends the overlay URI so the caller can tell which source failed. No additional error types; callers that care about structure can parse the message or branch on `message.includes('extends')` for now. A typed error hierarchy is a future addition if real callers ask for it.

## Implementation

### Rust

The overlay engine is in `src/bin/forge/openapi/overlay/`, under the CLI binary. It moves to `src/openapi/overlay/` (library side) so it can be called from both the CLI and the WASM library. The move is byte-identical except for `use` paths; all existing Rust tests pass unchanged.

The one filesystem call (`fs::read` for `extends` resolution in the current `overlay.rs`) moves behind a trait:

```rust
pub trait FileProvider {
    fn read(&self, uri: &Uri) -> Result<Vec<u8>, String>;
}
```

The CLI constructs a `RealFs` that calls `std::fs::read` and keeps today's behaviour. The library crate (the WASM target) constructs a `HostFs` that calls a WIT-imported `read-file` function.

The library exposes:

```rust
pub fn apply_overlay(
    provider: &dyn FileProvider,
    spec: Option<(Uri, Vec<u8>)>,
    overlays: Vec<(Uri, Vec<u8>)>,
) -> Result<Vec<u8>, String>;
```

`None` for `spec` is Mode A. The function returns the merged spec as bytes; the JS wrapper parses them.

### WIT

A new `overlay` interface in `plugin/forge.wit`, with a `read-file` import and an `apply` export:

```wit
interface overlay {
    read-file: func(uri: string) -> result<list<u8>, string>;
    apply: func(
        spec: option<tuple<string, list<u8>>>,
        overlays: list<tuple<string, list<u8>>>,
    ) -> result<list<u8>, string>;
}
```

This addition bumps the WIT world version. Because it is additive and does not change existing plugin exports, it is a minor WIT bump; previously-built plugins continue to run.

### JS

`src/openapi.ts` becomes a small module that:

- Exports `Source` (type + factory namespace) and `applyOverlay`.
- Converts each `Source` to a `[uri, bytes]` tuple, generating `urn:forge:inline:<n>` for inline sources.
- Builds a lookup map of `uri -> bytes` for virtual and inline sources.
- Implements the `read-file` host import: consults the lookup map first, falls back to `readFileSync(fileURLToPath(uri))` for `file:` URIs, errors otherwise.
- Invokes the WASM `apply` function and parses its output.

The module is maybe 60 lines, built by `scripts/build.mjs` the same way `src/index.ts` is.

## Delivery

Four PRs, each independently reviewable.

1. **Relocate overlay to the library side.** Move `src/bin/forge/openapi/overlay/*` to `src/openapi/overlay/*`. CLI delegates to the new library module. No behaviour change; all Rust tests pass.
2. **Introduce the `FileProvider` trait.** Add the trait, refactor the one filesystem call to use it, have the CLI construct a `RealFs`. Refactor only; no public API change.
3. **Add the WIT interface, host import, and JS API.** `plugin/forge.wit` gains the `overlay` interface. Library crate gets `HostFs`. `src/openapi.ts` provides `applyOverlay` and `Source`, tested end-to-end in-process (file, inline, virtual, mixed, Mode A).
4. **Release.** Version bump, CHANGELOG, signed tag. The WIT bump is called out in the release notes per [RFC 0002](./0002-versioning-and-compatibility.md).

Each PR is small and self-contained; reviewers approve the parts they care about without a 2,000-line "add JS API" diff.

## Alternatives considered

**Subprocess shell-out from JS.** The current path in [cloudflare/cf#846](https://github.com/cloudflare/cf/pull/846) and the shape of [cloudflare/forge#196](https://github.com/cloudflare/forge/pull/196). Fast to ship, no Rust changes. Downsides: another process per overlay apply; `createRequire` + `maxBuffer` + stderr parsing in every caller even when the wrapper hides them; no path to `urn:` or in-memory sources; useless where spawning is forbidden (Workers, locked-down CI). The Node wrapper landed by #196 would also have to change shape when the real Rust binding arrived, which is worse than waiting. #196 is superseded.

**Tempdir staging.** Keep the subprocess approach but let the wrapper write inline/virtual sources to `/tmp/forge-xyz/<path>` first. Works for `file:` URIs; fails for `urn:` and anything non-filesystem; path normalization is awkward across OSes; error messages leak tempdir paths unless the wrapper rewrites them. Pure stopgap; rejected in favour of doing the real thing once.

**Two factories (`file` + `memory`), with `memory` taking an optional path.** Collapses `inline` and `virtual` into one. Reads worse: `memory(x)` and `memory(path, x)` differ in call shape but not in name, so a reader has to parse the arguments to know whether a path is in play. Three factories, each with one meaning, are easier.

**Bare factories at the module top level (`file(...)`, `inline(...)`, `virtual(...)`).** Terse at the call site but ambiguous ("`file` of what?"); namespacing under `Source` adds enough context to make each call obvious without wrapping anything in a class.

**`class Source` with static methods.** Reads the same at call sites but wraps every value in a class instance for no runtime benefit. The `const Source = { ... } as const` + `type Source = ...` pair is a plain value, serializable, works across bundles and realms, and matches modern TypeScript pattern.

**Return the raw bytes or a result wrapper.** Callers that want bytes can `JSON.stringify` the returned object; a result wrapper with warnings/problems would be useful if forge surfaces machine-readable diagnostics, which it does not today. Simpler return keeps the common path short.

## Open questions

- **Streams.** The library requires every source to be fully available before it starts (an `extends` can route to any of them in any order). Accepting `AsyncIterable` means draining it to bytes before calling the engine, which defeats the stream's point. Omitted for v1. If a caller ever needs to stream a large spec, we can add `AsyncIterable` to `Content` and drain internally — additive, non-breaking.
- **Timing of the cf migration.** The companion PR on `cloudflare/cf` currently uses its own subprocess wrapper. It can either wait for `forge@0.5.0` and shrink to a one-liner calling `applyOverlay`, or land with the subprocess wrapper now and migrate afterwards. Not a decision this RFC needs to make.
- **Typed errors.** This RFC throws plain `Error`s with the engine's message. If callers need to distinguish "unresolved extends" from "invalid JSONPath" from "apply conflict" programmatically, a typed error hierarchy is additive and can land later.
