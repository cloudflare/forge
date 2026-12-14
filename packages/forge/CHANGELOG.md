# Changelog

Notable changes to `cloudflare-forge` (the Rust crate) and
`@cloudflare/forge` (the npm package), which share a version. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Pre-1.0,
a breaking change bumps the minor and a non-breaking change bumps the patch.

## [Unreleased]

## [0.5.0] - 2026-12-14

### Breaking changes

- Rebuild WebAssembly plugins against `forge:plugin@0.6.0`. The WIT
  records `forge-info`, `field-info`, `model-info`, `body-info`,
  `response-info`, and `content-info` now include `extensions`.
  ([#187](https://github.com/cloudflare/forge/pull/187))
- `forge generate`, `forge inspect methods`, and `forge normalize` now
  determine the input syntax from the filename. Rename extensionless files
  and files with other extensions to end in `.json`, `.yaml`, or `.yml`,
  or pass `-` to read from standard input unless using `normalize --write`.
  Extensions are case-insensitive. For symlinks, the name you pass
  determines the syntax. `forge openapi overlay` still detects syntax
  from the contents.
  ([#214](https://github.com/cloudflare/forge/pull/214))

### Added

- `forge generate`, `forge inspect methods`, `forge normalize`, and
  JavaScript's `parse()` now read YAML 1.2 as well as JSON. Rust callers
  can use `forge::Syntax::of` to detect the syntax and `Syntax::read` to
  parse the document. Standard input and `parse()` use JSON if the first
  non-whitespace character after an optional byte order mark is `{` or `[`,
  and YAML otherwise. YAML parse errors include the line and column.
  ([#214](https://github.com/cloudflare/forge/pull/214))
- `forge normalize` preserves the input syntax and YAML indentation. If
  nothing needs rewriting, it leaves the original bytes, including YAML
  comments, intact. `--check` also accepts YAML without writing changes.
  ([#214](https://github.com/cloudflare/forge/pull/214))
- `forge generate --input <SPEC>` (or `-i <SPEC>`) accepts a file path or
  `-` for standard input. Use either the flag or the positional argument,
  not both. ([#208](https://github.com/cloudflare/forge/pull/208))
- Read extensions with `extensions()` in Rust or the `extensions` property
  in JavaScript. Both APIs now support `extension(name)` on `Forge`,
  `Field`, `Model`, `Body`, `Response`, and `Content`. `Forge`
  returns unconsumed `x-` keys from the document root followed by `info`.
  Parameter fields include the parameter's extensions before its schema's.
  Models and fields include extensions from schemas read in place, nearest
  first, counting each schema once. Request bodies, responses, and media
  types keep their own extensions. `extension(name)` returns the first match.
  ([#187](https://github.com/cloudflare/forge/pull/187))
- `forge openapi overlay --fail-on-unmatched-action` reports every action
  that matches no nodes in the first failing overlay, with the file, action
  index, and target. `--fail-on-unmatched-overlay` fails only if no action
  in an overlay matches any nodes. Both flags default to off. With both
  enabled, the action check takes precedence. A match still counts if the
  value is unchanged. Forge stops at the first failing overlay without
  writing output. ([#226](https://github.com/cloudflare/forge/pull/226))

### Deprecated

- `forge generate <SPEC>` still works but warns on standard error. Switch
  to `forge generate --input <SPEC>` before the positional argument is
  removed. ([#208](https://github.com/cloudflare/forge/pull/208))

### Changed

- `forge normalize` warns once per unsupported or misplaced extension
  from a selected `--from` source, with an occurrence count. It leaves
  those keys unchanged. The warnings do not affect `--check` exit status.
  Use `--log-level error` to suppress them.
  ([#212](https://github.com/cloudflare/forge/pull/212))
- Rust library builds now include JSON and YAML deserialization even with
  default features disabled. The `cli` feature enables YAML serialization.
  ([#214](https://github.com/cloudflare/forge/pull/214))
- Updated Wasmtime and `wasmtime-wasi` from 49 to 51, and `wit-bindgen`
  from 0.57 to 0.64. The lockfile also updates `clap` to 4.6.10 and
  `serde_json` to 1.0.154. ([#221](https://github.com/cloudflare/forge/pull/221))

### Fixed

- `forge openapi overlay` now reads YAML specs with more than 250,000
  nodes, preserves indentation on write, and follows YAML 1.2 so `yes`,
  `no`, `on`, and `off` remain strings instead of becoming booleans.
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

[Unreleased]: https://github.com/cloudflare/forge/compare/forge@0.5.0...main
[0.5.0]: https://github.com/cloudflare/forge/compare/forge@0.4.0...forge@0.5.0
[0.4.0]: https://github.com/cloudflare/forge/compare/forge@0.3.0...forge@0.4.0
