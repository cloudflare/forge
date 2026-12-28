# Forge

**Change your API as fast as you want, without breaking the people who depend on it.**

Forge is a free, open source toolchain that turns API descriptions into everything people and agents use to call an API: SDKs, CLIs, MCP servers, docs, and schemas in other formats.

- **Versions are the foundation.** Forge is being built to keep every published version of your API and to translate between them, so older clients keep working after a breaking change. They're optional: going straight from today's OpenAPI document to an SDK that matches it takes one command and no versions.
- **Generated code stays generated.** You never edit it, so there are no patches to maintain and no merges to resolve. Your own code goes in options and hooks, in files next to the output, or in a plugin.
- **Agents work from dependable parts.** Forge produces typed clients, tools and schemas that an agent can choose and combine, instead of writing everything itself.
- **You run it yourself.** Every generator is a plugin, including the built-in ones, and you can write your own in any language that compiles to WebAssembly.

## What works today

Forge reads OpenAPI 3.0, 3.1 and 3.2. It generates an experimental TypeScript SDK, a Cap'n Web server and MCP tools, gives documentation sites the same model to build from, and runs any plugin you write.

We're also working on or considering API versions, more inputs, and more targets, including a CLI, Terraform, Rust, Python and Go. The [roadmap](https://github.com/cloudflare/forge/blob/main/packages/docs/src/content/docs/approach/roadmap.mdx) shares our current view, and none of it is a promise. We stand by targets that are generally available (GA). No target is GA yet, so treat everything as experimental.

It's [still early days](https://blog.cloudflare.com/forge-open-source-generation-pipeline). Cloudflare uses Forge for its own API first, starting with the [cf CLI](https://blog.cloudflare.com/cloudflare-cf-cli-launch), and releases each target for everyone in parallel. That's how we like to work: we open source early, and we test our products on ourselves.

## Try it

Generate a TypeScript SDK from an OpenAPI document:

```sh
npx @cloudflare/forge generate --input openapi.yaml --target ts --out sdk
```

## Documentation

The guides and reference for Forge, its model and its plugins are in the
[Forge documentation source](https://github.com/cloudflare/forge/tree/main/packages/docs/src/content/docs).
To learn where Forge is going, read
[API lifecycle](https://github.com/cloudflare/forge/blob/main/packages/docs/src/content/docs/approach/lifecycle.mdx).
To use it, start with [About Forge](https://github.com/cloudflare/forge/blob/main/packages/docs/src/content/docs/start/about.mdx)
and [Get started](https://github.com/cloudflare/forge/blob/main/packages/docs/src/content/docs/start/get-started.mdx).

## Rust library

Forge's Rust package is named `cloudflare-forge`. Registry publishing is currently paused. Depend
on the repository and rename the package to `forge` so Rust code imports its API through `forge::`:

```toml
[dependencies.forge]
package = "cloudflare-forge"
git = "https://github.com/cloudflare/forge"
default-features = false
```

The default `cli` feature also builds the `forge` command. Enable `wasm` to run WebAssembly plugins
from a Rust host. The [Rust API reference](https://github.com/cloudflare/forge/blob/main/packages/docs/src/content/docs/reference/rust-api.mdx)
lists the public model and plugin interfaces.

## License

Apache-2.0 © Cloudflare, Inc.
