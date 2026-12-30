# Changelog

Notable changes to `cloudflare-forge` (the Rust crate) and
`@cloudflare/forge` (the npm package), which share a version. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Pre-1.0,
a breaking change bumps the minor and a non-breaking change bumps the patch.

## [Unreleased]

### Added

- `Field::is_write_only()` in Rust and `writeOnly` in JavaScript read
  `writeOnly` on a property's schema, the schema its `$ref` points to, and its
  `allOf` members, as `readOnly` is read. Forge keeps a write-only field,
  required or not, in the shared model.

### Fixed

- The MCP target leaves write-only fields out of its output schemas and
  response schemas, including their `required` entries, so a response that
  omits them passes the schema. Tool arguments keep them.

### Changed

- **Breaking:** the WIT is `forge:plugin@0.7.0`. `field-info` has a
  `write-only` field. Rebuild WebAssembly plugins against the new WIT.

## [0.5.1] - 2026-12-18

### Added

- `forge inspect methods` includes each method's `parameters` array
  (resolved kebab-case `name`, `required`, and explicit `positional`
  settings), or `null` when a method's parameters are ambiguous.
  ([#250](https://github.com/cloudflare/forge/pull/250))

## [0.5.0] - 2026-12-14

### Breaking changes

- Rebuild WebAssembly plugins against `forge:plugin@0.6.0` to support the
  new `extensions` fields. ([#187](https://github.com/cloudflare/forge/pull/187))
- `forge generate`, `forge inspect methods`, and `forge normalize` now
  require `.json`, `.yaml`, or `.yml` filenames. Rename other files or use
  `-` for stdin where supported. ([#214](https://github.com/cloudflare/forge/pull/214))

### Added

- Read YAML 1.2 in `generate`, `inspect methods`, `normalize`, Rust
  (`forge::Syntax`), and JavaScript (`parse()`). `normalize` preserves
  YAML indentation. ([#214](https://github.com/cloudflare/forge/pull/214))
- Access extensions on `Forge`, `Field`, `Model`, `Body`, `Response`, and
  `Content` in Rust and JavaScript. ([#187](https://github.com/cloudflare/forge/pull/187))
- `forge openapi overlay` can fail when any action matches nothing
  (`--fail-on-unmatched-action`) or when an entire overlay matches nothing
  (`--fail-on-unmatched-overlay`). Both flags default to off.
  ([#226](https://github.com/cloudflare/forge/pull/226))

### Deprecated

- Replace `forge generate <SPEC>` with `forge generate --input <SPEC>` or
  `forge generate -i <SPEC>`. The positional form still works but warns.
  ([#208](https://github.com/cloudflare/forge/pull/208))

### Changed

- `forge normalize` warns about unsupported extensions from selected
  sources without changing `--check` exit status.
  ([#212](https://github.com/cloudflare/forge/pull/212))
- Updated Wasmtime and `wasmtime-wasi` to 51 and `wit-bindgen` to 0.64.
  ([#221](https://github.com/cloudflare/forge/pull/221))

### Fixed

- `forge openapi overlay` handles YAML specs larger than 250,000 nodes,
  preserves indentation, and keeps `yes`, `no`, `on`, and `off` as strings.
  ([#214](https://github.com/cloudflare/forge/pull/214))

## [0.4.0] - 2026-11-30

### Added

- `forge openapi overlay <inputs>...` applies one or more OpenAPI Overlay
  1.0, 1.1, or 1.2 documents to a JSON or YAML OpenAPI spec. Prints the
  merged spec to stdout, or writes it with `--out` (atomic in-place
  rewrite preserving permissions, symlinks, and hard links). Supports
  Mode A (overlay drives spec via `extends`) and Mode B (spec plus one
  or more overlays applied in order). Composes upstream of
  `forge generate` through a pipe.
  ([#116](https://github.com/cloudflare/forge/pull/116))
- Global `--log-level <error|warn|info|debug|trace>` flag and `FORGE_LOG`
  environment variable, controlling diagnostic logging across every
  subcommand. ([#116](https://github.com/cloudflare/forge/pull/116))

### Changed

- `forge generate` and `forge inspect` accept a prepared, self-contained
  OpenAPI document. OpenAPI-to-OpenAPI transforms (`forge normalize`,
  `forge openapi overlay`, future transforms) are separate commands that
  compose upstream through a pipe. ([#116](https://github.com/cloudflare/forge/pull/116))

### Removed

- **Breaking:** `forge normalize -v` / `--verbose`. Use the global
  `--log-level` or `FORGE_LOG` instead. ([#116](https://github.com/cloudflare/forge/pull/116))

## Earlier releases

Earlier release notes live in the
[GitHub release list](https://github.com/cloudflare/forge/releases?q=forge%40).

[0.5.1]: https://github.com/cloudflare/forge/compare/forge@0.5.0...forge@0.5.1
[0.5.0]: https://github.com/cloudflare/forge/compare/forge@0.4.0...forge@0.5.0
[0.4.0]: https://github.com/cloudflare/forge/compare/forge@0.3.0...forge@0.4.0
