# Changelog

Notable changes to `cloudflare-forge` (the Rust crate) and
`@cloudflare/forge` (the npm package), which share a version. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Pre-1.0,
a breaking change bumps the minor and a non-breaking change bumps the patch.

## [Unreleased]

## [0.5.0] - 2026-12-14

### Added

- `forge openapi overlay --fail-on-unmatched-action` fails if any action
  matches no nodes. `--fail-on-unmatched-overlay` fails only if no action
  in an overlay matches any nodes. Both flags are off by default.
  ([#226](https://github.com/cloudflare/forge/pull/226))
- `forge generate --input <SPEC>` (short form `-i`) names the OpenAPI
  document explicitly, matching the convention used by `openapi-generator`
  and `swagger-codegen`. The positional argument still works but prints a
  deprecation warning on standard error and will be removed in a future
  release.
- `extensions()` and `extension(name)` on `Forge`, `Field`, `Model`,
  `Body`, `Response` and `Content`, in Rust and JavaScript. Every `x-` key
  that Forge does not read itself is kept on the part of the model it
  belongs to: the document's on the forge, a parameter's and a property's
  schema on the field, a component schema on the model, and a request
  body, response or media type on its own part. A schema's extensions
  include those of the schemas Forge reads in place with it, nearest
  first, with each key kept once per schema it is on.
- OpenAPI documents in YAML. `forge generate`, `forge inspect methods`,
  `forge normalize` and `parse` from `@cloudflare/forge` read YAML as well
  as JSON. A `.yaml` or `.yml` file is YAML and a `.json` file is JSON, and
  a file with any other extension is an error. Standard input and the text
  given to `parse` are JSON if they start with `{` or `[`, and YAML if not. YAML is read as YAML 1.2, so the
  only booleans are `true`, `True` and `TRUE`, and `false`, `False` and
  `FALSE`, and an error says its line and column.
  `forge normalize` writes a YAML document back as YAML, indented as it
  was. In Rust, `forge::Syntax` reads a document in either syntax.

### Deprecated

- Passing the OpenAPI document to `forge generate` as a positional
  argument. Use `--input <SPEC>` (or `-i <SPEC>`) instead.

### Changed

- **Breaking:** the WIT is `forge:plugin@0.6.0`. `forge-info`,
  `field-info`, `model-info`, `body-info`, `response-info` and
  `content-info` have an `extensions` field. Rebuild WebAssembly plugins
  against the new WIT.
- `forge normalize` warns once per unsupported extension from a selected
  `--from` source and reports how often it occurs. These warnings do not
  affect the exit status of `--check`.
  ([#212](https://github.com/cloudflare/forge/pull/212))

### Fixed

- `forge openapi overlay` reads a YAML spec as YAML 1.2, so `off`, `on`,
  `yes` and `no` stay strings instead of becoming booleans, and reads specs
  of more than 250,000 nodes. It writes YAML back indented as it was.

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
