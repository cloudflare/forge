# cloudflare-api-site

Cloudflare's deployable API reference, built with Astro,
[Nimbus](https://nimbus-docs.com), and `astro-fern`.

Nimbus renders the API pages, their Markdown twins, and `llms.txt`. `astro-fern`
reads the Forge OpenAPI spec at build time and decides products, resources, and
operation URLs. `src/forge-api.ts` translates one into the other; it adds
Cloudflare data to the spec and never renders anything itself.

## Data flow

```text
openapi.json (cloudflare/api-schemas, main)
   Nimbus URL source, .nimbus/sources/forge/
                 |
                 v
   prepareForgeSpec (src/forge-api.ts), Nimbus's transform
   astro-fern buildFernContent: products, resources, routes, Terraform data
                 |
                 v
   prepareForgeApi (src/forge-api.ts)  <-  src/stainless-redirects.json
                                       <-  src/stainless-snippets.json
                 |
                 v
   .nimbus/api-specs/  the prepared spec
   .forge/             products, redirects, Stainless redirects
                 |
                 v
   Nimbus api pages
   /     |        \
 pages  Markdown  llms.txt
```

The spec is `openapi.json` on the `main` branch of
[cloudflare/api-schemas](https://github.com/cloudflare/api-schemas).
`src/openapi-source.ts` declares it as a Nimbus URL source, which
Nimbus saves under `.nimbus/sources/forge/` and checks with one conditional
request on each build, downloading it only when it changed. Fern SDK group and method
metadata defines each public product, resource hierarchy, and method route.
OpenAPI tags remain internal ownership
metadata and do not appear in URLs.

`prepareForgeSpec` is the API's transform: Nimbus runs it in Node at each
build, dev start and `astro sync`, never in the Worker, and `astro preview`
reuses the last build's result.

It returns the spec Nimbus renders, with Cloudflare titles, each page's URL as
`x-nimbus-route` (on a moved product's tag, its new segment), `x-nimbus-order`
for lifecycle order, request samples (the SDK ones from the retired Stainless
site, see [Stainless snippets](#stainless-snippets)) and Terraform data under
`x-cloudflare-terraform`. Nimbus makes a response's example from its schema when
the spec has none. Nimbus reads the
URLs from it, so the config carries no route map. It also writes these files to
the git-ignored `.forge/` directory:

- `products.json`: the products and their slugs, read by the command sidebar;
- `redirects.json`: old section, alias-operation, and moved-product URLs, read by
  `src/middleware.ts`;
- `stainless-lookup.json`, `stainless-fallbacks.json` and `stainless-gone.json`:
  the retired Stainless site's redirects (see [Stainless redirects](#stainless-redirects)).

Operations with removed Forge metadata are left out with a build warning.
Operations `astro-fern` gives no URL are left out silently. An operation the
spec gives no SDK group and method gets no URL, so `MISSING_SDK_NAMES` in
`src/cloudflare.ts` names the ones the retired Stainless site had a page for
(today, NEL's two operations), and `addMissingSdkNames` in `src/forge-api.ts`
adds whichever of the two names the spec leaves out. The build warns once the
spec gives one of them both names, so its entry can be removed, and when an
entry matches no operation.

Until upstream SDK addresses distinguish account and zone operations that share
one route, equal-priority collisions prefer the account-scoped operation
(`cloudflareOperationRoutingPreference` in `src/cloudflare.ts`). Forge approval
metadata remains authoritative, so a hidden account mapping still loses to an
approved zone mapping.

## Project ownership

- `astro.config.mjs` installs Nimbus with the spec source, the API entry from
  `forgeApi()`, its transform `prepareForgeSpec`, and the Cloudflare adapter with
  its cache provider. API pages render on request (see [Caching](#caching)). It lists the icons the site
  uses, so only those reach the Worker; add an icon there before using it.
- `src/forge-api.ts` builds the `astro-fern` content and prepares the spec, as
  above. `src/cloudflare.ts` holds the execution targets, snippets, and routing
  preferences it uses, and `src/version.ts` the API version.
- `src/content.config.ts` registers the `cf` command catalog. The API needs no
  collection: with `bundle: false`, Nimbus prepares its pages and reads them
  itself.
- `src/pages/[...slug].astro` renders every API page with Nimbus's
  `getApiRoute`; `src/plain-text.ts` turns a description into its meta
  description.
- `src/pages/[...slug]/index.md.ts`, `llms.txt.ts`, `[...section]/llms.txt.ts`,
  and `llms-full.txt.ts` are Nimbus's agent routes. A Markdown twin lives at
  `/<page>/index.md`; `[...slug].md.ts` 301s the old `/<page>.md` URLs to it.
  Its frontmatter leaves out the description, which the body repeats.
- `src/pages/search-manifest.json.ts` prerenders `/api/search-manifest.json`,
  the records a search index loads: `src/search-manifest.ts` turns each
  product, resource, and operation page of Nimbus's API model into one.
- `src/middleware.ts` 302s the URLs in `.forge/redirects.json` to their pages,
  and 301s the retired Stainless site's URLs, or answers 410 Gone for them. It
  marks rendered pages for caching with `src/page-cache.ts`.
- `src/stainless-redirects.ts` plans the Stainless redirects and resolves them
  per request.
- `src/command-reference/`, `src/command-sidebar.ts` and `src/pages/tooling/` own
  the `cf` command pages: a `tooling` page collection, so Nimbus serves their
  Markdown versions, `llms.txt` and sitemap entries. Every command is at
  `/tooling/<command path>/`. They render on request, inside `CommandPage.astro`,
  with the same API sidebar as the API pages (`ApiNavigation.astro`), opened at
  the overview or the command's product.
  The commands come from `hand-written-commands.json` on the main branch of
  cloudflare/cf (`src/cf-metadata.ts`), fetched on each build.
- `src/components/ui/` holds the Nimbus starter components the site owns,
  including the API layout, sidebar, field rows, and code rail, with Cloudflare
  notices, Terraform, and tooling added.
- `src/layouts/` are the Nimbus page shells.
- `src/styles/globals.css` holds the Cloudflare palette as Nimbus `--nb-*`
  tokens; `src/styles/cloudflare.css` aliases them as the `--cf-*` tokens.
- `src/sidebar-filter.ts` filters the sidebar as the reader types.
- `src/components/search/` is the header search: a dialog, opened with the
  `search` key in `src/lib/shortcuts.ts`, that queries the external search
  Worker at `PUBLIC_API_SEARCH_URL` (the full URL of its `/api/search`; search
  is hidden when unset) and links each hit to its `path`. `src/search.ts`,
  `src/search-highlight.ts`, and `src/search-analytics.ts` hold its request,
  match highlighting, and best-effort `/api/stats` events.
- Nimbus publishes agent discovery files at the origin root and under `/api`;
  on a host shared with other sites they belong in the root site's files.

The published spec download is off: Nimbus pretty-prints it, and at 36 MB it is
over the Workers asset limit. MDX validation is off because the site has no
authored MDX pages.

The coordinate manifest (`/api/nimbus-api/coordinates.json`) is on, so another
Nimbus site can cite an operation with `api.ref:api:<operationId>`. Its paths
leave out the `/api` base, so a citing site sets `origin` with it:

```ts
apiReferences: [
  {
    collection: 'api',
    manifest: 'https://developers.cloudflare.com/api/nimbus-api/coordinates.json',
    origin: 'https://developers.cloudflare.com/api',
  },
],
```

A build fetches the manifest without credentials, so while this site is behind
Access, a citing site reads a copy of `.nimbus/coordinates/` from a build
instead.

### Styling

Files copied from Nimbus (`src/layouts/`, `src/components/ui/`, and
`src/styles/globals.css`) keep Nimbus's Tailwind classes so starter updates
still apply. Everything else uses scoped or plain CSS with the `--cf-*` and
`--nb-*` tokens. Do not put utility classes on markup that repeats at scale: the
API sidebar renders thousands of rows per page, and per-row class strings
multiply page size.

## Terraform

Each operation lists the Terraform resources and data sources that call it. The
data is `src/generated/terraform-docs.json`, which `pnpm generate:terraform-docs`,
run from the repository root, writes with the generator from the
`cloudflare-terraform-docs` package (see its README for the sources it reads).
`.github/workflows/sync-terraform-docs.yml` keeps it current.

The site renders it with:

- `src/terraform-extension.ts`: the `astro-fern` extension that attaches
  declarations to operations and renders their Markdown descriptions with
  `src/description-markdown.ts`;
- `src/terraform.ts`: operation data, endpoint matching, and declaration labels;
- `src/forge-api.ts`: copies the data to `x-cloudflare-terraform` and turns each
  declaration example into the Terraform request sample;
- `TerraformDeclarations.astro` and `TerraformFields.astro`, drawn by
  `ApiBody.astro` in an operation's Terraform view (`?lang=terraform`), where
  they take the place of the HTTP reference, as on `main`. Every operation page
  carries both, and CSS shows the one that matches the code rail's sample, so
  switching never reloads the page. `terraform-section.client.ts` keeps
  Terraform out of the saved sample and `?lang=terraform` on links while the
  reader is in that view.

This is temporary: the provider is generated by Stainless. Once Forge supports
Terraform natively, remove it:

1. Delete `packages/cloudflare-terraform-docs`,
   `.github/workflows/sync-terraform-docs.yml` and the root `package.json`'s
   `generate:terraform-docs` script.
   Remove its entry from the root `AGENTS.md`.
2. Here, delete `src/generated/`, `src/terraform.ts`, `src/terraform.test.ts`,
   `src/terraform-extension.ts`, `src/description-markdown.ts` and its test,
   `src/components/TerraformDeclarations.astro`,
   `src/components/TerraformFields.astro`, and
   `src/components/ui/api-layout/terraform-section.client.ts`.
3. Remove their uses:
   - the extension, `x-cloudflare-terraform`, and the Terraform samples in
     `src/forge-api.ts`, and their cases in `src/forge-api.test.ts`;
   - the Terraform view and the `terraform-section.client` import in
     `ApiBody.astro`, with its `data-api-http-ref` wrapper and the CSS that
     switches between them;
   - the `x-cloudflare-terraform` entry and the `terraform.ts` import in
     `src/nimbus-api.d.ts`;
   - the `renderDescription` fixture in `src/plain-text.test.ts`;
   - the Terraform checks in `e2e/site.e2e.ts` and the `operation-terraform`
     shot in `e2e/visual.e2e.ts`;
   - `?lang=terraform` on the retired Stainless site's `/terraform/` redirects in
     `stainlessResponse` (`src/stainless-redirects.ts`), and in its test and
     e2e cases, if the view goes: the old Terraform pages then fold onto the HTTP
     ones.
4. Decide on the `terraform` target in `src/cloudflare.ts`: drop it with its
   case in `src/cloudflare.test.ts`, or keep it for Forge's own Terraform
   samples. Kept without samples, every operation shows a placeholder.
5. Remove `satteri` and `hast-util-sanitize` from `package.json`, and
   `packages/cloudflare-api-site/src/generated` from `.oxfmtrc.json`.
6. Run `pnpm install`, then `test`, `check`, and `test:e2e`.

## Home

`/api/` is laid out as the developers.cloudflare.com home: its content
container, hero, page grid and section headings. These files take their parts
from [cloudflare-docs](https://github.com/cloudflare/cloudflare-docs) (MIT),
cut to what the home uses, each with a header naming its source:

- `src/components/landing/StructuralGrid.astro` and `FullPageLines.astro`: the
  page grid, in the docs' `--nb-grid-line` colours (`src/styles/globals.css`).
- `src/components/ui/api-layout/ApiHomeHero.astro`: the hero.
- `src/components/ui/button`: the hero's and the header's buttons.
- `src/components/CopyPromptButton.astro` and `public/icons/agents/`: the
  copy-prompt button, with the docs' agent-setup prompt.

## Footer

Every page ends with the developers.cloudflare.com footer: Cloudflare's link
columns, then the copyright, the legal links and "Your privacy choices"
(`src/components/footer/`). The links are a copy of cloudflare-docs'
`src/util/footer.ts`, so they change when that file does. "Your privacy
choices" is the consent manager developers.cloudflare.com uses, loaded from
`ot.www.cloudflare.com`; it shows its cookie banner on a first visit, and uses
its test configuration on any host but developers.cloudflare.com. The banner and
its preferences panel take cloudflare-docs' styles (`onetrust.css`) and focus
handling (`onetrust-focus.client.ts`), copied from that repo.

## Routes

API pages render on request under `/api/`. Products, resources, and
operations follow the Fern SDK hierarchy:

```text
/api/zero-trust/
/api/zero-trust/devices/ip-profiles/
/api/zero-trust/devices/ip-profiles/methods/list/
```

`?version=<id>` selects an API version; omitting it selects the default. The
current build has one version, and the version picker still shows it.

Agent routes:

```text
/api/llms.txt
/api/zero-trust/llms.txt
/api/llms-full.txt
/api/zero-trust/devices/ip-profiles/methods/list/index.md
```

## Caching

Pages render in the Worker on the first request, and Cloudflare's Worker cache
serves them after that. `src/middleware.ts` caches every successful `GET` or
`HEAD` response that sets no `Cache-Control` or cookie of its own: the API and
command pages, their Markdown versions and `llms.txt`. It sets two headers, from
`src/page-cache.ts`:

- `Cloudflare-CDN-Cache-Control: public, max-age=3600, stale-while-revalidate=86400`,
  through Astro's route cache (`cacheCloudflare()` in `astro.config.mjs`, which
  also turns on `cache` for the Worker). Cloudflare keeps the page for an hour,
  then serves it for a day while it renders it again. The edge reads this header
  and removes it before the response leaves.
- `Cache-Control: public, max-age=600, s-maxage=3600, stale-while-revalidate=86400`
  for browsers, the header of the API pages on developers.cloudflare.com.

Each Worker version has its own cache, so a deploy starts with an empty cache
and never serves pages that link to an older build's assets. Redirects and
errors are not cached. Routes that set their own `Cache-Control`, such as the
share cards, keep it.

## Share cards

Each page's `og:image` is its own card at `/api/og/<route>.png`
(`/api/og/index.png` for the home), drawn on request in the Worker with the
developers.cloudflare.com card design. An operation's card shows its method and
path, a `cf` command's its usage, the home its base URL, and a section the
product it belongs to and how many operations and sections it holds. Pages
without their own card, such as the 404 page, use the home's.

A page writes its card into an `og-card` meta tag and adds a version to the
image URL (`?v=<hash>`). The card route renders the page, reads the tag, and
draws it with satori (`workers-og`), so a card always matches its page. A card
requested at its page's version is cached for a year; any other is cached for
five minutes.

Titles are set in FT Kunst Grotesk, as on developers.cloudflare.com. The font is
licensed, so it isn't in this repository: the Worker reads it from the
`PRIVATE_ASSETS` R2 binding (bucket `api-docs-private`, key
`fonts/KunstGrotesk-Medium.ttf`). Without it, titles are set in Inter and cards
aren't cached long-term. The `X-OG-Image` response header says which font drew
a card. To add the font:

```sh
cf r2 objects put fonts/KunstGrotesk-Medium.ttf --bucket-name api-docs-private --file KunstGrotesk-Medium.ttf --content-type font/ttf
```

Add `--local` to load it into the bucket `pnpm dev` uses.

## Stainless redirects

The site replaces the Stainless API reference once served at these paths. Its
URLs 301 to today's pages. What it served is a committed snapshot,
`src/stainless-redirects.json`: each method page with its operationId, each
resource and model page, and every operationId it knew with its endpoint, all in
the HTTP form and collection-relative. The repository root's
`pnpm generate:stainless-redirects` writes it from the old site's source, by
hand; the `cloudflare-stainless-site` package's README says how to run it.

Each build resolves the snapshot against today's pages with
`planStainlessRedirects`:

- a method page goes to its operation's page, or to the page of the operation
  at the same endpoint when the operationId changed;
- a resource page goes to the section named for it, when that holds at least
  half its own methods (or, with none, of all its methods): the old
  `zero_trust.access` goes to `/zero-trust/access/`, though a few of its 121
  methods moved elsewhere. A namesake that holds fewer loses to where most of
  them went: the old `workers.scripts` goes to `/workers/legacy/scripts/`;
- otherwise it goes to the deepest section holding all its methods, within the
  product that holds most of them. When a few methods moved out and pulled that
  above where the resource sat in the same product, it goes instead to the
  deepest section below holding two thirds of its own methods:
  `cloudforce_one.threat_events` goes to `/cloudforce-one/threat-intel/events/`,
  not `/cloudforce-one/`;
- a model page goes to its resource's target;
- `/operations/<operationId>/` goes to its operation's page, found the same way.

A page with no counterpart today goes to a section instead:

- a resource page goes to the section named for it, if there is one:
  `/resources/intel/subresources/ip_lists/` goes to `/intel/ip-lists/`;
- otherwise a page goes to its nearest old ancestor's target. That includes the
  resource pages a model names but the snapshot lacks;
- the section holding today's endpoints whose paths share the longest prefix
  with its operations' endpoints wins over the ancestor's target when it lies
  within it, and is used alone when there's no ancestor to follow. The prefix
  has to name more than the account or zone:
  `/accounts/{account_id}/vectorize/indexes` goes to `/vectorize/`, and
  `/accounts/{account_id}/thing` is gone. Today's merged operations, at
  `/{account_or_zone}/{account_or_zone_id}/…`, match both old paths.

The build warns with their count and lists them in
`.forge/stainless-fallbacks.json`. A page that finds no section is gone, such
as the old SDK's `$shared` models and the removed Magic Cloud Networking
pages: the build warns with their count and lists them in
`.forge/stainless-gone.json`. Of the old pages, only `/overview/` redirects to
the home page; the old language homes (`/api/python/`) open it with their
sample.

`src/middleware.ts` answers them with `stainlessResponse`:

- each old page and its Markdown twin (`index.md`);
- its language variants (`/api/typescript/`, `/api/python/`, `/api/go/`,
  `/api/terraform/`), which open the page with that language's sample
  (`?lang=python`), and Terraform's in its view. The old `/api/node/` pages
  were TypeScript's, and open with `?lang=typescript`.

A gone page, its twin and its variants answer 410 Gone with the not-found page,
read from the static assets, so search engines drop them instead of reading a
redirect to the home page as a soft 404.

Old paths neither the snapshot nor its models name were never pages, and they 404. The
redirects don't use `_redirects`: it allows only 2,000 static rules, and it
counts every rule after the first dynamic one as dynamic, against a limit of 100.

## Stainless snippets

The TypeScript, Python and Go samples are the retired Stainless site's, in
`src/stainless-snippets.json`: each old method page, as the redirects snapshot
names it, with its snippet per language. The repository root's
`pnpm generate:stainless-snippets` writes it; the `cloudflare-stainless-site`
package's README says how to run it.

Each build gives an operation the snippets of the old method page the snapshot
maps to its operationId, the page that redirects to it. When several old pages
map to one operation, such as account and zone variants, the first by path
wins, and the build warns with their count.

An operation's language picker lists only the samples it has: `cf` when the CLI
has a command for it, curl, each SDK whose old page had a snippet, and Terraform
when a resource or data source calls it. A reader whose saved language a page
lacks sees that page's first sample, and keeps the saved language for the next.

Operations the spec marks `x-fern-ignore` get pages too (`includeIgnoredOperations`
in `prepareForgeSpec`). The flag tells Forge's generators to make no method, so
such an operation has no `cf` command; the published SDKs, generated elsewhere,
still have most of them, so their old snippets are shown.

`src/stainless-snippets.ts` reads the file and maps it, and `prepareForgeApi`
adds the samples to `x-codeSamples`. The `typescript`, `python` and `go` targets
in `src/cloudflare.ts` render nothing themselves.

Once Forge generates its own SDK samples, remove these:

1. Delete the root `package.json`'s `generate:stainless-snippets` script, and in
   `packages/cloudflare-stainless-site` the snippets generator
   (`scripts/generate-stainless-snippets.ts`, `scripts/snippets.ts` and its test,
   and the `generate:snippets` script). Delete the whole package if the
   redirects are retired too.
2. Here, delete `src/stainless-snippets.json`, `src/stainless-snippets.ts` and its
   test, and in `src/forge-api.ts` the `sdkSnippets` parameter of
   `prepareForgeApi`, `readStainlessSnippets`, `sdkPlaceholder` and
   `isStainlessLanguage`, with their cases in `src/forge-api.test.ts`.
3. Point the `typescript`, `python` and `go` renderers in `src/cloudflare.ts` at
   Forge's samples, and drop the SDK samples test in `e2e/site.e2e.ts` if they
   change.

## Account-or-zone operations

The spec documents 138 operations on paths that start
`/{account_or_zone}/{account_or_zone_id}/`, one operation for both the account
and the zone form. They carry no `operationId` and no SDK names, so the site
would have no page for them, and Rulesets would have none at all.

Until the spec names them, `src/merged-operations.json` does: for each method
and path, the `operationId`, SDK group and method, and tags of the account
operation it replaced, as the spec named it on 2026-11-11, with the zone
operation's `operationId` as an alias. `nameMergedOperations` in
`src/forge-api.ts` adds these to operations that have no `operationId`, and
changes nothing else: the path, parameters, body and samples are the spec's,
the `cf` CLI's and the Stainless site's. Each page takes the URL of the old
account page, and the old zone page redirects to it through the alias.

An `operationId`, tag or SDK name the spec gives is kept; only missing ones are
filled, and an id the spec uses for another operation is never taken (the build
warns instead). The zone page's SDK samples show beside the account page's, as
"(account)" and "(zone)".

Once the spec gives these operations their own names, delete
`nameMergedOperations` and its call. Keep `src/merged-operations.json`,
`withOperationAliases`, `mergedOperationSnippets` and `addZoneSamples`: they
follow each endpoint by method and path, so old links and samples still find
it.

## Run it

From the repository root after `pnpm install`:

```bash
pnpm --filter cloudflare-api-site dev             # cf dev
pnpm --filter cloudflare-api-site check
pnpm --filter cloudflare-api-site test            # unit tests
pnpm --filter cloudflare-api-site test:e2e        # serves the last build
pnpm --filter cloudflare-api-site build           # cf build
pnpm --filter cloudflare-api-site preview         # serve the last build locally
pnpm --filter cloudflare-api-site run deploy      # cf deploy
pnpm --filter cloudflare-api-site deploy:preview  # cf previews deploy
```

The Worker is configured in `cloudflare.config.ts` and built and deployed with
the [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`). `cf build`
runs `astro build` and writes Build Output to `.cloudflare/output/v0/`.
`cf previews deploy` deploys a Worker Preview named after the current branch,
served at `<preview-name>-docs.<subdomain>.workers.dev` (`previewUrls` in
`cloudflare.config.ts`).

Workers Builds deploys the site from the `docs` Worker's Git connection. Every
push to `main` that changes this package, `astro-fern` or `fern-forge` deploys
production. Every push to another branch that changes this package deploys a
Worker Preview, and the Cloudflare bot comments its URL on the pull request.
Forks get no preview, so CI builds every pull request too.

`.github/workflows/deploy-docs.yml` also deploys the site when `openapi.json`
changes on the `main` branch of cloudflare/api-schemas, pinned to that commit.
It checks hourly and on an `api-schemas-updated` `repository_dispatch`, and
skips a commit it already deployed. Manual dispatch deploys `main`'s latest
spec commit, or the commit it is given.

Build-time environment variables:

- `FORGE_OPENAPI_REVISION`: a cloudflare/api-schemas commit, to build against
  that exact spec, as `deploy-docs.yml` does.
- `FORGE_OPENAPI_SPEC`: a spec file, to build from it instead of
  cloudflare/api-schemas.
- `SITE_URL`: the origin the reference is published at, such as
  `https://developers.cloudflare.com`. Canonical URLs, `og:url`, the share
  cards' `og:image`, the sitemap and the links in `llms.txt` and the Markdown
  versions use it. Without it,
  builds use `https://docs.cf-api-docs.workers.dev`. At cutover, set it in the
  `docs` Worker's Workers Builds variables and as a repository variable for
  `deploy-docs.yml`, when `/api/*` on that origin is routed to the Worker, then
  rebuild: it's read at build time.
- `INTERNAL_SITE_DOMAIN`: an internal deployment's hostname. Astro trusts the
  `X-Forwarded-Host` header only for hosts in
  [`security.allowedDomains`](https://docs.astro.build/en/reference/configuration-reference/#securityalloweddomains):
  one subdomain level of `cloudflare.com` and any subdomain of `cloudflare.dev`,
  over HTTPS. This adds the internal host.

`test:visual` compares screenshots of key pages against local baselines. It
serves the last build with `astro preview`, or uses `VISUAL_BASE_URL` when set.
Build the known-good revision and run it with `--update-snapshots` to record
baselines, then build the change and run it again. Pin `FORGE_OPENAPI_REVISION`
for both builds; baselines and results are not committed.
