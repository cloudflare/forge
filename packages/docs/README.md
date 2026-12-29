# Forge docs

The documentation site for Forge, built with Astro and [Nimbus](https://nimbus-docs.com).

```sh
pnpm install                        # at the repository root
pnpm --filter forge-docs dev        # http://localhost:4321
pnpm --filter forge-docs build      # cf build, into ./.cloudflare/output
```

## How it looks, and why

The site is a Nimbus site with as few changes as possible. Every file under `src/` outside
`src/content/` is Nimbus's starter, as `create-nimbus-docs` writes it for the version in
`package.json`, so a Nimbus update is a copy and a diff. The changes, each for a reason:

| Change                          | Where                                                                                                                    | Why                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare orange as the brand  | `--nb-brand` in `src/styles/globals.css`                                                                                 | Darkened to 5:1 on white so it reads as text; Nimbus uses the brand only for where you are and what you can act on.                                                                                                                                                                                                                                                                                                   |
| The logo                        | `src/components/logo.ts`, `Logo.astro`                                                                                   | Cloudflare's cloud in its own two colours, beside the word "Forge". `logo.ts` adds `fills`, which `src/pages/og/_card.ts` reads, so the social cards don't recolour the mark.                                                                                                                                                                                                                                         |
| The social cards                | `src/pages/og/_card.ts`, `src/pages/og/_fonts/`                                                                          | The developers.cloudflare.com card design, with the lockup where that card has Cloudflare's logo and the page's sidebar group as its pill. Titles are in FT Kunst Grotesk, downloaded at build time (below); the pill is IBM Plex Mono. The site card uses the first sentence of the description.                                                                                                                     |
| The page body's theme           | `src/styles/forge.css`, one import in `BaseLayout.astro`                                                                 | Forge's own look, "Furnace": Nimbus's neutral surfaces on a white ground, a glow from the top and Space Grotesk headings in the content and its table of contents, with orange buttons in dark mode. Only `--nb-*` tokens scoped to those two regions. Two small rules outside them: a hovered sidebar row takes the current page's wash, and the contents mark the current section in Cloudflare's orange.           |
| The sidebar filter stays put    | `src/layouts/DocsLayout.astro`                                                                                           | The filter sits in a sticky bar at the top of the tree, so it is in reach however far the sidebar scrolls. Worth reporting upstream.                                                                                                                                                                                                                                                                                  |
| The "Updated" date              | `ui/page-actions/PageActions.astro`                                                                                      | Formatted in the site's locale and UTC, so a build doesn't depend on the machine it runs on.                                                                                                                                                                                                                                                                                                                          |
| A content type on every page    | `content_type` in `src/content.config.ts`                                                                                | Each page declares one of the Cloudflare docs style guide's content types, so the build rejects a page that has none.                                                                                                                                                                                                                                                                                                 |
| A minute of freshness for pages | `public/_headers`                                                                                                        | A hover-prefetched page can be reused on the click instead of fetched again.                                                                                                                                                                                                                                                                                                                                          |
| Heading matches come first      | `ui/search/providers/pagefind.ts`                                                                                        | Sections whose heading is the query (ignoring case) are listed first, then up to three whose heading starts with it, each as its own result titled `Page › Heading` and linking to the heading. A search for `x-forge-skip` opens `/openapi/extensions/#x-forge-skip`, and `x-forge-method-name` finds the heading it shares with `x-forge-group-name`. Pagefind ranks pages, not sections. Worth reporting upstream. |
| Headings weigh most in search   | `headingSearchWeight` in `astro.config.ts`                                                                               | Every `h2` to `h4` gets `data-pagefind-weight="10"`. With Pagefind's default weights, a short page that mentions `x-forge-skip` in passing outranked the long Extensions page's `x-forge-skip` section. Worth reporting upstream.                                                                                                                                                                                     |
| Diagrams                        | `src/scripts/mermaid.ts`, `src/styles/mermaid.css`, two lines in `BaseLayout.astro`, `mermaidFence` in `astro.config.ts` | Nimbus's own Mermaid recipe (`nimbus-docs add mermaid`), which draws in the site's colours in light and dark mode and loads only on pages with a diagram. `mermaidFence` lets a page write a plain `mermaid` code fence, so the page's Markdown version keeps the source.                                                                                                                                             |

Add a row before adding a change. A change Nimbus should make itself is better reported upstream.

## Content

Pages are in `src/content/docs/`, one directory per sidebar group: start, approach, concepts, plugins,
targets, openapi, compatibility, guides, reference. `AGENTS.md` has the rules for writing them; the most important
is that every statement about Forge is checked against its source or its output. Pages follow the
[Cloudflare docs style guide](https://developers.cloudflare.com/style-guide/), and each declares its
content type in `content_type`.

## Deployment

`pnpm --filter forge-docs build` runs `cf build`, then `nimbus-docs lint`, so a broken internal link
fails it. `pnpm --filter forge-docs run deploy` runs that build and uploads it with `cf deploy`, as
a Worker with no script, serving the pages as static assets. (`run` is needed because `pnpm deploy`
is a built-in pnpm command.)

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) deploys the site from the
`forge-docs` Worker's Git connection. Every push to `main` deploys production. Every push to another
branch deploys a Worker Preview named after the branch, and the Cloudflare bot comments its URL on
the pull request. Forks get no preview, so CI builds every pull request too.

`cf` builds an Astro site through the Cloudflare adapter, so `astro.config.ts` has it, although every
page is prerendered. Images are optimized at build time and sessions are off, so the Worker has no
binding but its assets.

The social cards set titles in FT Kunst Grotesk, as developers.cloudflare.com does. The font is
licensed, so it isn't in this repository: the build downloads `fonts/KunstGrotesk-Medium.ttf` from
the API docs account's `api-docs-private` R2 bucket when `CLOUDFLARE_API_DOCS_ACCOUNT_ID` (that
account's ID) and `CLOUDFLARE_OG_FONT_TOKEN` (an API token from that account with R2 read access)
are set. Set both in Workers Builds, the token as a secret. Builds without them, such as CI and
forks, set titles in Inter. To preview cards locally with the font, set `OG_FONT_FILE` to a copy of
it.
