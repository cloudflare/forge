# RFC 0003: OpenAPI overlay as a JavaScript API

## Summary

Expose `forge openapi overlay` as a JavaScript library function on `@cloudflare/forge/openapi`, backed by the `@cloudflare/forge` WebAssembly library the way `parse()` already is. The surface is built on web standards (`AbortSignal`, `ReadableStream`, `URL`, `Uint8Array`, `TextEncoder`/`Decoder`, `WebAssembly`), so the same import runs in Node.js, Bun, Deno, Cloudflare Workers, and modern browsers — one build, no runtime-specific entry points. The one place that reaches past web standards is `io: 'fs'`, which dynamically imports `node:fs`; it works wherever `node:fs` is available and rejects cleanly where it isn't.

Callers pass sources that are either on disk or in memory and the function returns the merged spec as a parsed object. No subprocess, no tempfiles.

```ts
import { applyOverlay, Source } from '@cloudflare/forge/openapi';

const merged = await applyOverlay({
  io: 'fs',
  spec: Source.file('openapi.yaml'),
  overlays: [Source.virtual('overlays/fix.yaml', fetchedBytes)],
});
```

## Motivation

The current overlay subcommand is CLI-only. Downstream tools that want to apply an overlay as part of a generation pipeline have two choices:

1. **Pull in `@redocly/openapi-core`** as a second overlay engine. The result is two implementations in the same pipeline, with different error wording, different `$ref` behaviour and a different interpretation of edge cases.
2. **Shell out to the `forge` binary** themselves. This works in Node, but every caller writes the same `createRequire` + `require.resolve('@cloudflare/forge/package.json')` + `bin/forge.cjs` dance, picks a `maxBuffer`, parses stderr by hand, and wraps the subprocess error with the overlay path forge omits from apply-time errors. It doesn't work at all in environments without subprocess support (Workers, browsers, Deno Deploy).

Both leak the implementation into every caller. The right boundary is a web-standard JavaScript function in `@cloudflare/forge` with a small, explicit API, backed by the same Rust that the CLI runs.

## Non-goals

- **Not a bundler.** This RFC covers `forge openapi overlay`. Other `openapi` subcommands (future `bundle`, `normalize` as a function) are out of scope but can live under the same subpath later.
- **Not a file reader or writer.** The function does not open or create files on behalf of the caller beyond what the Rust overlay engine already reads for `extends` resolution, and only when the caller opted into disk access with `io: 'fs'`. Writing the merged output to disk is the caller's job.
- **No network I/O.** The overlay engine already refuses non-local URIs; this API inherits that rule.
- **JSON output only.** `applyOverlay` returns the merged document as a parsed JavaScript value; the engine's native output path is JSON. Callers that need format-preserving YAML (comments, anchors, aliases) should keep using `forge openapi overlay --out …` on the CLI. A YAML round-trip in the API would need the engine to carry source formatting all the way through merge, which it does not today. When it does, the surface for asking for it is already reserved: a future `outputFormat: 'yaml'` option will return `Promise<string>` via a new TypeScript overload. Callers who never pass `outputFormat` (today's default is `'object'`) keep `Promise<unknown>` unchanged, so this is strictly additive. No other feature may claim the `outputFormat` key in the meantime.
- **No output validation.** `applyOverlay` returns whatever the overlay produced, even if the merged document is no longer valid OpenAPI. This matches the CLI. Callers that want validation should pipe the result into `forge inspect` (CLI) or `@cloudflare/forge`'s `parse()`.
- **Not an exhaustive test matrix.** Runtime coverage (see "Runtime support") is a design-time commitment to web standards, not a per-runtime CI matrix. Node, Bun, and Deno run in CI; browser and edge coverage comes from the standards the code is built on, not per-runtime tests.

## Surface parity

Forge aims to expose the same functionality across three surfaces — CLI, Rust library, JavaScript library — with the same concepts spelled idiomatically in each. A user picks the surface that fits their runtime and ergonomics; they don't pick a surface for lack of features.

For this feature that means:

- **CLI**: `forge openapi overlay` (exists; shaped by RFC 0002 and PR 116).
- **Rust library**: `cloudflare_forge::openapi::apply_overlay` with a public `Source` enum, `ApplyOverlayOptions` struct, `Io` enum, `Diagnostic` struct, and typed error. Rust callers import it directly — no WASM, no CLI subprocess.
- **JavaScript library**: `applyOverlay` from `@cloudflare/forge/openapi` as described in this RFC. Under the hood it's a WASM-mediated wrapper around the Rust library; the shape and concepts are the same.

The CLI, the Rust `apply_overlay`, and the JS `applyOverlay` present the same `Source` kinds, the same `Io` policy (`memory` / `fs` / future `custom`), the same `Diagnostic` shape, the same `cwd` semantics, the same Mode A/B behaviour, the same duplicate-URI rejection, and the same error labelling. The JS surface uses web standards for its runtime types (`AbortSignal`, `ReadableStream`, `URL`); the Rust surface uses Rust idioms (`PathBuf`, `Vec<u8>`, `impl FnMut`). Shape, not runtime particulars, is what stays the same.

Features that make sense only on one surface (a CLI flag's output path; a Rust trait object for custom providers; a JS stream input) live on that surface. The principle is *parity where the concept applies*, not identical signatures across three languages.

## API

### The subpath

`@cloudflare/forge/openapi`, a new subpath export on the existing `@cloudflare/forge` package. The subpath is scoped to `openapi` so additional OpenAPI-to-OpenAPI transforms can slot in without another export or renaming.

### Runtime support

The library targets web standards and ships one build that runs in every JavaScript runtime we care about:

| Runtime | `io: 'memory'` | `io: 'fs'` |
|---|---|---|
| Node.js (LTS) | ✓ | ✓ |
| Bun | ✓ | ✓ |
| Deno | ✓ | ✓ |
| Cloudflare Workers | ✓ | ✓ with `nodejs_compat` |
| Deno Deploy / other edges | ✓ | ✗ (rejects cleanly) |
| Modern browsers | ✓ | ✗ (rejects cleanly) |

The core API — factories, `applyOverlay`, the WASM engine, every type on the surface — reaches only for web standards (`AbortSignal`, `ReadableStream`, `URL`, `Uint8Array`, `TextEncoder`/`Decoder`, `WebAssembly`) and the WASM blob jco emits. No `node:*` import, no `globalThis.process` check, no runtime sniffing at module scope.

`io: 'fs'` is the one escape hatch: when selected, the wrapper *dynamically* imports `node:fs` and `node:url`. In runtimes where those imports fail, the call rejects at the top with a clear `"io: 'fs' not supported in this runtime"` message, leaving the module usable for `io: 'memory'`. A future custom I/O provider (see "Open questions") would let callers bridge `io: 'fs'` to storage that isn't `node:fs` — OPFS in browsers, KV in some edges.

Runtime coverage is a design-time commitment to web standards, not a per-runtime CI matrix (see non-goals). Node, Bun, and Deno run in CI; coverage for the rest comes from building on standards they all implement.

### `Source`

Each spec and each overlay is a `Source`. A `Source` is one of three kinds, and every kind is constructed through a factory so the kind is visible at the call site:

```ts
type Content =
  | string
  | Uint8Array
  | object
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>;

type FileSource    = { readonly kind: 'file';    readonly path: string | URL };
type InlineSource  = { readonly kind: 'inline';  readonly content: Content };
type VirtualSource = {
  readonly kind: 'virtual';
  readonly path: string | URL;
  readonly content: Content;
};

export type MemorySource = InlineSource | VirtualSource;
export type Source       = FileSource | MemorySource;

export const Source: {
  file(path: string | URL): Source;
  inline(content: Content): Source;
  virtual(path: string | URL, content: Content): Source;
};
```

`Source.file(path)` reads from the real filesystem when the overlay engine needs the content. `path` is either an absolute path string, a `file:` `URL`, or a relative path string — in the last case `applyOverlay` must be called with an explicit `cwd` option (see below), so the resolution anchor is never left to whichever directory the caller happened to be in. The common ESM "file next to this module" idiom is `Source.file(new URL('./openapi.yaml', import.meta.url))`, which needs no `cwd`.

`Source.inline(content)` is in memory and has no path. It has no base URI, so relative references inside it (`extends: '../spec.yaml'`, relative `$ref`) cannot resolve and the engine errors. Under `io: 'fs'`, an absolute `file:` URI inside an inline body (`extends: 'file:/abs/path/openapi.yaml'`) works — it goes through the same host import as any other URI. Under `io: 'memory'` any `file:` URI is rejected regardless of which source emitted it. An absolute URI that another source in the same call owns always works. Nothing else in the call can reference the inline source itself since it has no caller-provided URI to point at; errors identify inline sources by human-readable labels (see "Error labelling" below).

`Source.virtual(path, content)` is in memory with an explicit URI the engine uses for resolution. The path is a key only; the engine never reads it from disk. Absolute URIs (`file:/abs/path.yaml`, a `URL` instance) are used as-is. A relative path is resolved against an internal base `virtual:///` (hierarchical URI scheme; see "Internal URI scheme" below), so `Source.virtual('overlay.yaml', ...)` has URI `virtual:///overlay.yaml` and a relative `extends: './spec.yaml'` inside that overlay resolves to `virtual:///spec.yaml` — which matches a sibling `Source.virtual('spec.yaml', ...)` in the same call. Two sources with the same resolved URI in one call throw at the top of `applyOverlay`; silent overwrites are the footgun not worth saving.

`Content` is one of: a `string`, a `Uint8Array`, a plain object, an `AsyncIterable<Uint8Array>` (including Node's `Readable`), or a web `ReadableStream<Uint8Array>`. Strings and `Uint8Array`s pass through byte-identical. Objects are serialized to JSON. Async iterables and `ReadableStream`s are drained to a `Uint8Array` before the engine runs; the overlay engine needs every source fully in memory before the first `extends` can route anywhere, so a stream input is a DX convenience over `await new Response(stream).bytes()` rather than an incremental pipeline.

The three factories are the only entry points. Plain-data records (`{ kind: 'file', path }`, etc.) are the runtime shape but are not the documented construction path; the factories keep the call site readable and give the Rust side a stable discriminator to pattern-match on.

### `applyOverlay`

```ts
interface Diagnostic {
  readonly severity: 'warn' | 'info' | 'debug';
  readonly message: string;
  readonly source?: string;    // URI of the originating source
  readonly pointer?: string;   // JSON Pointer into the source, when known
  readonly selector?: string;  // JSONPath, for selector-level diagnostics
}

interface CommonOptions {
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (d: Diagnostic) => void;
}

type ApplyOverlayOptions =
  | (CommonOptions & {
      readonly io: 'memory';
      readonly spec?: MemorySource;
      readonly overlays: readonly MemorySource[];
    })
  | (CommonOptions & {
      readonly io: 'fs';
      readonly cwd?: string | URL;
      readonly spec?: Source;
      readonly overlays: readonly Source[];
    });

export function applyOverlay(options: ApplyOverlayOptions): Promise<unknown>;
```

Where `MemorySource` and `Source` are the aliases defined with the discriminated union above. The `io` discriminant chooses whether disk I/O is permitted and narrows the source types accordingly:

- **`io: 'memory'`**: only `Source.inline` and `Source.virtual` compile in `spec` and `overlays`. At runtime, any `file:` URI that appears via `extends` or `$ref` is rejected by the host import — the pipeline cannot touch disk, even accidentally.
- **`io: 'fs'`**: any source kind is allowed. `file:` URIs go through `fs.readFileSync(fileURLToPath(uri))` after a virtual-map miss.

The discriminant is required, so every call site documents its I/O policy at the top of the options object. `Source.file(...)` only compiles under `io: 'fs'`, so a reviewer skimming an `io: 'memory'` call knows the pipeline is pure in-memory without reading the overlay contents.

**`signal`** is an optional `AbortSignal`. If it's already aborted, the call rejects with `AbortError` without touching the engine. If it fires mid-call, the returned promise rejects with `AbortError`; the in-flight WASM invocation runs to completion in the background (there is no safe way to kill a WASM call mid-execution from JS) and its result is discarded. The fresh-instance-per-call model keeps the discarded run from polluting the next one. Aggressively cancelled callers can therefore accumulate orphan WASM instances until each one finishes; a bounded-concurrency wrapper is out of scope for v1 and left as an open question.

**`onDiagnostic`** is an optional callback invoked synchronously once per diagnostic the engine emits — equivalent to the CLI's non-error log output. Omit it to drop diagnostics entirely; this is the default because most pipeline callers don't want them.

**`cwd`** (only under `io: 'fs'`) is the base that relative `Source.file(...)` paths resolve against. Omit it and any `Source.file('relative/path')` rejects the returned promise immediately with a message pointing at the offending source; absolute paths and `URL` forms don't need it. Scoping the base to the whole call keeps CWD out of individual `Source.file` call sites and makes "did this call read from the right place?" a one-line question for reviewers.

Returns the merged spec as a parsed JavaScript value. Rejects the returned promise with the engine's own error message on failure, prefixed with the overlay label when the engine omits it on apply-time errors.

`spec` is optional so Mode A (a single overlay whose `extends` names the spec) works without a dummy entry. Mode A is enforced at the top of `applyOverlay`: with no `spec`, the `overlays` array must have length 1 and the lone overlay must carry an `extends`, otherwise the call rejects with a clear message.

```ts
applyOverlay({
  io: 'fs',
  overlays: [Source.file(new URL('./overlays/fix.yaml', import.meta.url))],
});
```

An empty `overlays` array always rejects at the top; "merge nothing" is almost always a caller mistake and silently returning the spec unchanged would hide it.

### Example call sites

```ts
import { applyOverlay, Source } from '@cloudflare/forge/openapi';

// Pure in-memory; the type system forbids Source.file here, and the
// runtime rejects any file: URI that appears via extends/$ref.
applyOverlay({
  io: 'memory',
  spec: Source.inline(specObj),
  overlays: [Source.inline(overlayText)],
});

// Everything on disk, relative to a per-call CWD.
applyOverlay({
  io: 'fs',
  cwd: process.cwd(),
  spec: Source.file('openapi.yaml'),
  overlays: [Source.file('overlays/fix.yaml')],
});

// Overlay fetched from a registry, spec on disk via `extends`.
applyOverlay({
  io: 'fs',
  overlays: [Source.virtual('overlays/fix.yaml', fetchedBytes)],
});

// Mixed: disk spec, inline overlay, with cancellation and diagnostics.
applyOverlay({
  io: 'fs',
  spec: Source.file('/abs/path/openapi.yaml'),
  overlays: [Source.inline(fetchedSelfContained)],
  signal: AbortSignal.timeout(5_000),
  onDiagnostic: (d) => console.warn(`[${d.severity}] ${d.message}`),
});
```

## Semantics

### I/O policy

`io` is the one place a caller controls whether `applyOverlay` can read from the real filesystem. It applies uniformly: to the content of each `Source`, to every URI `extends` or `$ref` names, and to whatever a chain of those references eventually resolves to.

- **`io: 'memory'`**: the host import serves only from the virtual map. Any `file:` URI — whether it appears in a source's content, an `extends`, or a `$ref` — fails with a message that names the offending source and the URI it tried to reach. The TypeScript signature forbids `Source.file(...)` for `spec` and `overlays`, so the only way a `file:` URI can appear is from inside an inline or virtual body, and that's where the runtime check catches it.
- **`io: 'fs'`**: the host import consults the virtual map first and falls back to `fs.readFileSync(fileURLToPath(uri))` for `file:` URIs. The virtual map always wins, so a caller can shadow a path if they want.

Non-`file:` URIs that aren't in the virtual map always error, in either mode.

### Internal URI scheme

In-memory sources need URIs for the engine's RFC 3986 resolver, but those URIs are an implementation detail. The library uses the hierarchical scheme `virtual://`, which supports generic URI resolution cleanly:

- A `Source.virtual(path, ...)` whose `path` is relative becomes `virtual:///<path>`.
- A `Source.virtual(path, ...)` whose `path` is already a URI (`file:/...`, a `URL`) is used as-is.
- Each `Source.inline(...)` gets a unique URI `virtual:///inline/<n>`, where `n` is the source's position in `[spec, ...overlays]` (spec is `inline/0` if inline, overlays are `inline/1`, `inline/2`, …). Inline URIs are never referenceable from other sources since nothing else in the call knows them.

Callers never type these URIs themselves; the factories synthesize them. They show up in error messages only when the engine can't name a source any other way (see "Error labelling"). Choosing a standard hierarchical scheme avoids URN-specific quirks with relative resolution, and reserving `virtual://` to this one use avoids clashing with anything a caller might type in their own overlay bodies.

### Resolution

`extends` and `$ref` resolve against the containing source's base URI, then go through the one `read-file(uri)` host import. Each source kind contributes its *initial* base URI:

- `Source.file(path)`: the file's path converted to a `file:` URI. If `path` is relative, it is first resolved against the call's `cwd` option.
- `Source.virtual(path, content)`: the caller's `path` if already absolute, else `virtual:///<path>` per the internal scheme above.
- `Source.inline(content)`: `virtual:///inline/<n>`. The source has no caller-provided base URI, so relative references inside it don't resolve against one of these; absolute references (`file:`, or a URI another source owns) do, subject to the `io` policy.

A document can override its base URI with the usual JSON Schema / OpenAPI keywords (`$self`, `$id`) wherever the engine recognises them. Nothing in this API overrides that: whatever base the engine computes for a resource becomes the base against which relative references in that resource resolve, and the resolved absolute URI then goes through `read-file` like any other.

Resolution routes through one host import: a `read-file(uri)` function the WASM module calls into. The host implementation checks the virtual map first, then — only when `io: 'fs'` — falls back to the real filesystem for `file:` URIs. It errors on `virtual:///inline/*` URIs and on any URI the policy forbids or doesn't recognise. The caller never implements this directly; it is how the library bridges the two source kinds and the two I/O modes under one engine.

Non-local URIs (`http`, `https`, non-local `file:` authorities) are rejected by the overlay engine, matching the CLI's security profile.

### Error labelling

Errors name sources by what the caller provided, not by the synthetic URI:

- `Source.file(path)` is named by the original path (or URL) argument.
- `Source.virtual(path, ...)` is named by the original `path` argument.
- `Source.inline(...)` is named by its position: `inline spec`, `inline overlay[0]`, `inline overlay[1]`, …

A fully-resolved URI appears in the error only as debugging context when a reference failed to resolve (for example: `inline overlay[1] tried to extend './missing.yaml' (virtual:///missing.yaml): no such source`).

### Platform notes

- **Case-sensitive virtual map.** The virtual map keys by exact string URI. On macOS or Windows, a `Source.virtual('file:/Foo')` does not match a lookup for `file:/foo` even though the real filesystem would treat them as the same file. Callers that build URIs programmatically should normalise case themselves.
- **Windows path handling.** `fs.readFileSync(fileURLToPath(uri))` handles Windows drive letters and separators; callers who pass a `Windows\style\path` string to `Source.file` should convert via `pathToFileURL` or use `URL` form. The RFC does not try to accept raw Windows paths without that conversion.

### Order and composition

The algorithm is independent of source kind. For each call:

1. **Pick the base document.** If `spec` is passed, that document is the base (Mode B). If `spec` is omitted, there must be exactly one overlay and it must carry `extends`; the `extends` URI resolves through the host import to find the base (Mode A). This is checked at the top of `applyOverlay` before the engine runs.
2. **Apply overlays in array order.** For each overlay, every `action` runs in document order: its JSONPath selector matches nodes against the current document, then the `update` body is merged in or `remove` is applied. The next overlay sees the result.
3. **Resolve `$ref` and `extends` through the host import.** The engine resolves any reference against its containing source's base URI, then calls `read-file(uri)` with the absolute result. The host looks the URI up in the virtual map first, then — only when `io: 'fs'` — on disk for `file:` URIs, and errors otherwise. Whether the URI happens to land on a file, a virtual source, or nothing in particular is transparent to the merge.

Mixing kinds within one call is supported; an overlay's `extends` or `$ref` may point at a different kind than the overlay itself, and the host import handles both. `extends` on an overlay in Mode B (with `spec` already chosen) is ignored: the explicit `spec` wins, and the same overlay can be used in either mode without rewriting it.

### Return value

A parsed JavaScript value — the engine's JSON output, parsed once by the wrapper. See the JSON-output and no-output-validation non-goals for what this does and does not promise.

### Errors

A rejected promise, with the engine's error message. The message names the offending source by its caller-provided label (see "Error labelling"). When the engine omits the label on apply-time errors, the wrapper prepends it so the caller can tell which source failed.

- **`AbortSignal` rejections** throw `DOMException` with `name === 'AbortError'`, matching web and Node conventions.
- **Stream drain failures.** If a `ReadableStream` or `AsyncIterable` passed as `Content` errors mid-drain, the returned promise rejects with that error (wrapped with the source label).
- **Validation errors** (relative `Source.file` with no `cwd`, duplicate resolved URI, empty `overlays`, Mode A misuse) reject synchronously at the top of `applyOverlay`, before the engine is instantiated.

No additional error types beyond `AbortError`; callers that care about structure can parse the message for now. A typed error hierarchy is a future addition if real callers ask for it.

## Implementation

### Rust library

The Rust library is a first-class public API, not plumbing for the WASM wrapper. CLI users, Rust users, and JS users all end up calling the same function; each surface is adapted to its runtime.

The overlay engine lives under `src/bin/forge/openapi/overlay/` (current layout as of 0.4.0; PR 1 confirms before moving). It moves to `src/openapi/overlay/` on the library side and gains a public surface:

```rust
pub mod openapi {
    pub enum Source {
        File   { path: std::path::PathBuf },
        Inline { content: Content },
        Virtual { uri: Uri, content: Content },
    }

    impl Source {
        pub fn file(path: impl Into<std::path::PathBuf>) -> Self;
        pub fn inline(content: impl Into<Content>) -> Self;
        pub fn virtual_(uri: impl AsRef<str>, content: impl Into<Content>) -> Self;
    }

    pub enum Io {
        Memory,
        #[cfg(not(target_arch = "wasm32"))]
        Fs { cwd: Option<std::path::PathBuf> },
        Custom(Box<dyn FileProvider>),
    }

    pub struct ApplyOverlayOptions {
        pub io: Io,
        pub spec: Option<Source>,
        pub overlays: Vec<Source>,
        pub on_diagnostic: Option<Box<dyn FnMut(Diagnostic)>>,
    }

    pub fn apply_overlay(options: ApplyOverlayOptions)
        -> Result<Vec<u8>, OverlayError>;

    pub trait FileProvider: Send + Sync {
        fn read(&self, uri: &Uri) -> Result<Vec<u8>, String>;
    }
}
```

`OverlayError` is a typed enum (variants for `RelativeFileWithoutCwd`, `DuplicateUri`, `EmptyOverlays`, `ModeAMisuse`, `IoNotSupported`, `ResolutionFailed { source, uri }`, `ParseFailed { source, message }`, `ApplyFailed { source, message }`), each carrying the caller-provided source label. Rust callers get a real error type they can match on; the JS wrapper maps it to a message string plus (future) typed errors.

Under the hood the engine is trait-based (`FileProvider`, implicit diagnostic sink via the `on_diagnostic` closure); the high-level `apply_overlay` constructs the right provider from the `Io` enum:

- `Io::Memory` → an in-memory `VirtualMapFs` built from the sources' virtual/inline bytes.
- `Io::Fs { cwd }` → `VirtualMapFs` with a `RealFs { cwd }` fall-through. Only compiled on non-WASM targets.
- `Io::Custom(p)` → `VirtualMapFs` with `p` as fall-through.

Rust callers who want to plug in their own storage (a KV store, an archive, a mock in tests) use `Io::Custom`. This is first-class in Rust from day one; the JS side gets the same escape hatch later as a separate `io: 'custom'` discriminant (see open questions) — the Rust library doesn't need to change when that happens.

The native binary (CLI and direct Rust consumers) uses `std::fs::read` through `RealFs` — no shim, no WASI, same syscalls the CLI runs today. The WASM target has no filesystem syscalls at all (WebAssembly is sandboxed); it uses `Io::Custom(host_fs)` where `host_fs` is a tiny `FileProvider` that calls the WIT `read-file` import. That import is implemented in our JS wrapper in roughly five lines — the virtual map wins first, then `fs.readFileSync(fileURLToPath(uri))` on miss under `io: 'fs'`. We deliberately do not import `wasi:filesystem/*` on the WASM boundary, keeping bundle size and runtime coupling at zero for `io: 'memory'` use.

### CLI

`forge openapi overlay` continues to work as it does today. Under the covers it constructs `ApplyOverlayOptions { io: Io::Fs { cwd: Some(env::current_dir()?) }, ... }` and calls `openapi::apply_overlay` directly, no WASM involved. All existing CLI tests pass; the one change is that the engine it reaches lives at a new path.

### WIT

The WASM component is a thin adapter: WIT imports for `read-file` and `emit-diagnostic`, one WIT export `apply`. The library crate's WASM target constructs `Io::Custom(host_fs)`, where `host_fs` is a tiny `FileProvider` impl that calls the WIT `read-file` import. Diagnostics flow the same way: the `on_diagnostic` closure calls the WIT `emit-diagnostic` import.

```wit
interface overlay {
    enum severity { warn, info, debug }

    record diagnostic {
        severity: severity,
        message: string,
        source:   option<string>,
        pointer:  option<string>,
        selector: option<string>,
    }

    read-file: func(uri: string) -> result<list<u8>, string>;
    emit-diagnostic: func(d: diagnostic);
    apply: func(
        spec: option<tuple<string, list<u8>>>,
        overlays: list<tuple<string, list<u8>>>,
    ) -> result<list<u8>, string>;
}
```

Because the WASM component is a wrapper, the error vocabulary on the WIT boundary stays `result<_, string>` for now. Typed errors in WIT (variant-returning `result`) can land alongside the typed-errors pass on the Rust side without the component model needing special work.

This addition bumps the WIT world version. Because it is additive and does not change existing plugin exports, it is a minor WIT bump; previously-built plugins continue to run.

### JS

`src/openapi.ts` becomes a small module that:

- Exports `Source` (type + factory namespace) and `applyOverlay`.
- Converts each `Source` to a `[uri, bytes]` tuple, synthesizing `virtual:///inline/<n>` for inline sources and resolving relative virtual paths against `virtual:///`. For stream `Content`, drains the `AsyncIterable` or `ReadableStream` to a `Uint8Array` first; drain errors reject the outer promise with the source label attached.
- Rejects at the top of the call on: duplicate resolved URI, empty `overlays`, Mode A misuse (no `spec` with zero or >1 overlays, or the lone overlay missing `extends`), relative `Source.file` path with no `cwd`.
- Builds a lookup map of `uri -> bytes` for virtual and inline sources, keyed by exact string URI (case-sensitive; callers on case-insensitive filesystems should normalise).
- Instantiates a fresh WASM instance per call. Concurrent calls get independent instances with no shared state; the `apply` export is therefore trivially reentrant from the caller's point of view. Instance pooling is possible later as a pure optimisation.
- Wires the `AbortSignal` with a one-shot `addEventListener('abort', ...)` that rejects the outer promise; the in-flight WASM call is allowed to finish and its result is discarded, then the instance is dropped.
- Implements the `read-file` host import: consults the lookup map first; when `io: 'fs'`, falls back to the dynamically-imported `fs.readFileSync(fileURLToPath(uri))` for `file:` URIs; otherwise errors with a message naming the URI and the policy that rejected it.
- Implements the `emit-diagnostic` host import: converts the WIT `diagnostic` record to the TS `Diagnostic` interface and calls `onDiagnostic` when provided; drops it otherwise.
- Invokes the WASM `apply` function and parses its output.

Nothing at module scope reaches for a `node:*` module, `process`, `globalThis.Buffer`, or any runtime-specific global; the module is identical in Node, Deno, Bun, Workers, and browsers. The one Node-coupled branch is inside `io: 'fs'`, and it lives behind a dynamic `await import('node:fs')` / `await import('node:url')` inside the call path, so loading the module in a runtime without those imports is fine — only picking `io: 'fs'` fails, with the message above.

The WASM blob is embedded as base64 in the JS so there's one asset to load (no `fetch('/forge.wasm')` or bundler-specific `.wasm` import to configure). Size cost is acceptable for a library of this shape; a side-car `.wasm` file is a possible future optimisation but adds per-runtime bundler coordination this RFC is trying to avoid.

The module is maybe 150 lines, built by `scripts/build.mjs` the same way `src/index.ts` is. Targets currently-supported LTS Node.js on the CI matrix; because the module uses only web standards, running in Deno, Bun, Workers, and modern browsers follows from the standards themselves, not from per-runtime shims.

## Delivery

Four PRs, each independently reviewable.

1. **Relocate overlay to the library side.** Move `src/bin/forge/openapi/overlay/*` to `src/openapi/overlay/*`. CLI delegates to the new library module. No behaviour change; all Rust tests pass.
2. **Shape the Rust public API.** Add the public `Source`, `Io`, `ApplyOverlayOptions`, `OverlayError`, `FileProvider`, `Diagnostic` types and the `apply_overlay` function. Introduce `VirtualMapFs`, `RealFs`, and the composite provider. CLI switches from calling the engine directly to constructing `ApplyOverlayOptions { io: Io::Fs { cwd: Some(env::current_dir()?) }, ... }`. Rust-side tests cover `Io::Memory`, `Io::Fs`, `Io::Custom`, Mode A/B, duplicate-URI rejection, empty overlays, each `OverlayError` variant.
3. **Add the WIT interface, host imports, and JS API.** `plugin/forge.wit` gains the `overlay` interface (`read-file` import, `emit-diagnostic` import, `apply` export). The library crate's WASM target constructs `Io::Custom(host_fs)` and routes diagnostics through a closure that calls the WIT import. `src/openapi.ts` provides `applyOverlay` and `Source`, tested end-to-end in-process (file, inline, virtual, mixed, Mode A, both `io` modes, `AbortSignal`, `onDiagnostic`, duplicate-URI rejection, empty-overlays rejection, stream drain errors). A new page under `packages/docs` for `@cloudflare/forge/openapi` lands in the same PR per the repo's "docs move with the code" rule in `AGENTS.md`; the Rust library's public API gets its own page in the same pass. The exact paths follow the docs site's convention for library pages.

   When `applyOverlay` is declared, write the `outputFormat`-shaped overload before the general one — TypeScript picks the first matching overload, so the narrower `{ outputFormat: 'yaml' }` signature returning `Promise<string>` must precede the general signature returning `Promise<unknown>`. The future YAML path adds its overload at the top of the list; reversing the order silently falls through to `Promise<unknown>` for every call.
4. **Release as 0.5.0.** Version bump (new feature, pre-1.0 minor), CHANGELOG entry covering the CLI (unchanged), Rust library (new public API), and JS library (new subpath export); signed tag. The WIT bump is called out in the release notes per [RFC 0002](./0002-versioning-and-compatibility.md).

Each PR is small and self-contained; reviewers approve the parts they care about without a 2,000-line "add JS API" diff.

Each PR is small and self-contained; reviewers approve the parts they care about without a 2,000-line "add JS API" diff.

## Alternatives considered

**Subprocess shell-out from JS.** The current path in [cloudflare/cf#846](https://github.com/cloudflare/cf/pull/846) and the shape of [cloudflare/forge#196](https://github.com/cloudflare/forge/pull/196). Fast to ship, no Rust changes. Downsides: another process per overlay apply; `createRequire` + `maxBuffer` + stderr parsing in every caller even when the wrapper hides them; no path to `urn:` or in-memory sources; useless where spawning is forbidden (Workers, locked-down CI). The Node wrapper landed by #196 would also have to change shape when the real Rust binding arrived, which is worse than waiting. #196 is superseded.

**Tempdir staging.** Keep the subprocess approach but let the wrapper write inline/virtual sources to `/tmp/forge-xyz/<path>` first. Works for `file:` URIs; fails for `urn:` and anything non-filesystem; path normalization is awkward across OSes; error messages leak tempdir paths unless the wrapper rewrites them. Pure stopgap; rejected in favour of doing the real thing once.

**Two factories (`file` + `memory`), with `memory` taking an optional path.** Collapses `inline` and `virtual` into one. Reads worse: `memory(x)` and `memory(path, x)` differ in call shape but not in name, so a reader has to parse the arguments to know whether a path is in play. Three factories, each with one meaning, are easier.

**Bare factories at the module top level (`file(...)`, `inline(...)`, `virtual(...)`).** Terse at the call site but ambiguous ("`file` of what?"); namespacing under `Source` adds enough context to make each call obvious without wrapping anything in a class.

**`class Source` with static methods.** Reads the same at call sites but wraps every value in a class instance for no runtime benefit. The `const Source = { ... } as const` + `type Source = ...` pair is a plain value, serializable, works across bundles and realms, and matches modern TypeScript pattern.

**Return the raw bytes or a result wrapper.** Callers that want bytes can `JSON.stringify` the returned object; a result wrapper with warnings/problems would be useful if forge surfaces machine-readable diagnostics, which it does not today. Simpler return keeps the common path short.

**No `io` discriminant; always allow filesystem.** Smaller API, one less option to pass. Loses the type-level guarantee: a caller who intends "no disk I/O" has no way to express it; a reviewer has to read the entire overlay body to know whether `extends: file:/...` might appear. Making the policy a required discriminant is one extra key per call site in exchange for a reviewable, machine-checked invariant.

**Infer the policy from the source mix.** If every source is `inline`/`virtual`, run in memory mode; if any is `file`, allow fs. Terse, but silent: an overlay body that sneaks in `extends: file:/...` escalates to disk reads without the call site changing. Making `io` explicit forces the escalation to be visible.

**Caller-supplied `FileProvider` instead of (or in addition to) `io: 'fs'`.** Most flexible: the caller passes a function `(uri: URL) => Promise<Uint8Array | null>` and the engine calls it for every `read-file`. Useful for sandboxed environments, in-memory ZIPs, registry fetchers. Deferred to a later `io: 'custom'` discriminant; the two-mode shape covers 99% of cases and the third slot keeps the escape hatch open without complicating v1.

## Open questions

- **Zero-copy streams across the WASM boundary.** Today the JS wrapper drains `AsyncIterable`/`ReadableStream` to a `Uint8Array` before invoking the WIT `apply` export. WIT `stream<u8>` + jco would let the drain happen in Rust, saving one intermediate allocation on very large specs; the engine itself still can't act on partial bytes, so the user-visible behaviour is unchanged. Patch-level internal change, if ever worth it.
- **Timing of the cf migration.** The companion PR on `cloudflare/cf` currently uses its own subprocess wrapper. It can either wait for `forge@0.5.0` and shrink to a one-liner calling `applyOverlay`, or land with the subprocess wrapper now and migrate afterwards. Not a decision this RFC needs to make.
- **Typed errors on the JS surface.** Rust callers get typed `OverlayError` variants from day one. The WIT boundary currently flattens them to a `result<_, string>`; evolving that to a WIT `variant` and surfacing the variants as discriminated JS errors (`UnresolvedExtendsError`, `ApplyConflictError`, …) would give JS callers the same discrimination Rust has. Additive to both sides.
- **Custom I/O provider in JS.** Rust callers get `Io::Custom(Box<dyn FileProvider>)` day one (see the Rust library section). The JS surface needs `io: 'custom'` + a caller-supplied `readFile(uri)` function to match — useful for sandboxed environments, in-memory ZIPs, OPFS in browsers, KV stores on edges. Additive to the current discriminant; the Rust library doesn't change when this lands.
- **Bounded concurrency.** Aggressively cancelled callers can accumulate orphan WASM instances (the in-flight work can't be killed). A small bound ("at most N in-flight instances; new calls reject with `TooManyOverlaysError` beyond that") would cap the damage. Defer until we see real pressure.
