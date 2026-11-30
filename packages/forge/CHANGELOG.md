# Changelog

Notable changes to `cloudflare-forge` (the Rust crate) and
`@cloudflare/forge` (the npm package), which share a version. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Pre-1.0,
a breaking change bumps the minor and a non-breaking change bumps the patch.

## [Unreleased]

### Added

- `@cloudflare/forge/openapi` exports `applyOverlay(spec, ...overlayPaths)`,
  an async Node.js wrapper around `forge openapi overlay` that pipes a
  JavaScript spec object through forge and returns the merged spec as a
  parsed object. Callers no longer have to resolve `bin/forge.cjs` and
  spawn it themselves.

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

[0.4.0]: https://github.com/cloudflare/forge/compare/forge@0.3.0...forge@0.4.0
