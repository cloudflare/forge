/**
 * Redirects from the retired Stainless API reference to this site.
 *
 * The snapshot (`stainless-redirects.json`) lists what the old site served, in
 * its HTTP form: each method page with its operationId, each resource page, each
 * model page, and every operationId it knew with its endpoint. Paths are
 * collection-relative.
 */
export interface StainlessSnapshot {
  resources: string[];
  methods: Record<string, string>;
  models: string[];
  /** `operationId` → its endpoint in the old site's spec: `get /zones/{zone_id}`. */
  operations: Record<string, string>;
}

/** What this site publishes: `operationId` → slug, each endpoint's page, and the product and resource pages. */
export interface ForgeSite {
  operations: Record<string, string>;
  /** `GET /zones/{zone_id}` → its page, collection-relative: `/zones/methods/get/`. */
  endpoints: Record<string, string>;
  sections: ReadonlySet<string>;
}

export interface StainlessRedirectPlan {
  /**
   * Every old page → today's page, collection-relative, for `stainlessResponse`;
   * `null` when nothing today stands for it.
   */
  lookup: Record<string, string | null>;
  /** Old pages with no page of their own today, sent to a section instead. */
  fallbacks: string[];
  /** Old pages that nothing today stands for, answered with 410 Gone. */
  gone: string[];
}

export function planStainlessRedirects(snapshot: StainlessSnapshot, site: ForgeSite): StainlessRedirectPlan {
  const lookup: Record<string, string | null> = { '/overview/': '/' };
  const fallbacks = new Set<string>();
  const gone = new Set<string>();
  const fallBack = (path: string, to: string | null | undefined) => {
    lookup[path] = to ?? null;
    (to ? fallbacks : gone).add(path);
  };
  const today = indexEndpoints(site.endpoints);
  /** Today's page for an old operation: its own, or the one at its endpoint. */
  const pageOf = (operationId: string): string | undefined => {
    const slug = site.operations[operationId];
    if (slug) return `/${slug}/`;
    const endpoint = snapshot.operations[operationId];
    return endpoint === undefined ? undefined : today.pages.get(endpointKey(endpoint));
  };
  /** The section that holds today's endpoints nearest the old operations' endpoints. */
  const sectionNear = (operationIds: string[]): string | undefined => {
    const near = operationIds.flatMap((id) => {
      const endpoint = snapshot.operations[id];
      return endpoint === undefined ? [] : nearestSections(endpoint, today.sections);
    });
    return existingSection(commonPrefix(inLeadingProduct(near)), site.sections);
  };

  /** The section each mapped old method's page lives in, as segments. */
  const methodSections: [path: string, segments: string[]][] = [];
  for (const [path, operationId] of Object.entries(snapshot.methods)) {
    const page = pageOf(operationId);
    if (!page) continue;
    lookup[path] = page;
    methodSections.push([path, sectionSegments(page)]);
  }
  // Parents first, so a resource can fall back to its parent's target.
  for (const resource of [...snapshot.resources].sort((a, b) => a.length - b.length)) {
    const under = methodSections.filter(([path]) => path.startsWith(resource));
    const held = under.map(([, segments]) => segments);
    // The resource's own methods, not its subresources': what its old page listed first.
    const own = under.filter(([path]) => !path.slice(resource.length).startsWith('subresources/')).map(([, s]) => s);
    const target = resourceTarget(resource, held, own, site.sections);
    if (target) {
      lookup[resource] = target;
      continue;
    }
    const operationIds = Object.entries(snapshot.methods)
      .filter(([path]) => path.startsWith(resource))
      .map(([, id]) => id);
    fallBack(
      resource,
      namedSection(resource, site.sections) ?? within(lookup[parentResource(resource)], sectionNear(operationIds)),
    );
  }
  for (const [path, operationId] of Object.entries(snapshot.methods)) {
    if (!(path in lookup)) fallBack(path, within(lookup[ownerResource(path, 'methods/')], sectionNear([operationId])));
  }
  /** A resource page the old site's models name but its pages don't hold: its namesake, or its nearest old ancestor's target. */
  const resolveResource = (resource: string) => {
    if (resource in lookup) return;
    const parent = parentResource(resource);
    if (parent) resolveResource(parent);
    fallBack(resource, namedSection(resource, site.sections) ?? (parent ? lookup[parent] : undefined));
  };
  for (const model of snapshot.models) {
    const owner = ownerResource(model, 'models/');
    resolveResource(owner);
    if (fallbacks.has(owner) || gone.has(owner)) fallBack(model, lookup[owner]);
    else lookup[model] = lookup[owner] ?? null;
  }
  // The first old method page of an operation, as the snippets take it.
  const byOperation = new Map<string, string>();
  for (const [path, operationId] of Object.entries(snapshot.methods)) {
    if (!byOperation.has(operationId)) byOperation.set(operationId, path);
  }
  for (const operationId of Object.keys(snapshot.operations)) {
    const path = `/operations/${operationId}/`;
    const page = pageOf(operationId);
    const method = byOperation.get(operationId);
    if (page) lookup[path] = page;
    else fallBack(path, method ? lookup[method] : sectionNear([operationId]));
  }
  return { lookup, fallbacks: [...fallbacks], gone: [...gone] };
}

/** An endpoint's segments, each parameter as `{}`: `get /zones/{zone_id}` → `zones`, `{}`. */
function endpointSegments(path: string): string[] {
  return path
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith('{') ? '{}' : segment));
}

/** `GET /zones/{zone_id}/` → `get /zones/{}`, so endpoints match whatever their parameters are named. */
function endpointKey(endpoint: string): string {
  const [method = '', path = ''] = endpoint.trim().split(/\s+/);
  return `${method.toLowerCase()} /${endpointSegments(path).join('/')}`;
}

/** The segments of the section a page lives in: `/zones/holds/methods/get/` → `zones`, `holds`. */
function sectionSegments(page: string): string[] {
  return page.slice(1, page.lastIndexOf('/methods/')).split('/');
}

interface EndpointIndex {
  /** `get /zones/{}` → its page. */
  pages: Map<string, string>;
  /** Each endpoint's path segments, with the segments of its page's section. */
  sections: [path: string[], section: string[]][];
}

/**
 * Today's endpoints by key and by path. A path that opens with a parameter pair,
 * as merged account and zone operations do (`/{account_or_zone}/{account_or_zone_id}/…`),
 * is indexed under the account and the zone paths too, which the old site
 * listed apart.
 */
function indexEndpoints(endpoints: Record<string, string>): EndpointIndex {
  const pages = new Map<string, string>();
  const sections: EndpointIndex['sections'] = [];
  for (const [endpoint, page] of Object.entries(endpoints)) {
    const [method = '', path = ''] = endpoint.trim().split(/\s+/);
    const segments = endpointSegments(path);
    const forms =
      segments[0] === '{}' && segments[1] === '{}'
        ? [segments, ...['accounts', 'zones'].map((scope) => [scope, ...segments.slice(1)])]
        : [segments];
    for (const form of forms) {
      const key = endpointKey(`${method} /${form.join('/')}`);
      if (!pages.has(key)) pages.set(key, page);
      sections.push([form, sectionSegments(page)]);
    }
  }
  return { pages, sections };
}

/** The leading segment pairs that scope a path to an account or zone, and name no product. */
const SCOPES = new Set(['accounts', 'zones', 'organizations']);

/**
 * The sections of today's endpoints whose paths share the longest prefix with
 * `endpoint`'s, as long as the prefix names more than the account or zone.
 */
function nearestSections(endpoint: string, today: EndpointIndex['sections']): string[][] {
  const path = endpointSegments(endpoint.trim().split(/\s+/)[1] ?? '');
  const scope = SCOPES.has(path[0] ?? '') ? (path[1] === '{}' ? 2 : 1) : 0;
  let best = scope;
  let sections: string[][] = [];
  for (const [candidate, section] of today) {
    let shared = 0;
    while (shared < path.length && candidate[shared] === path[shared]) shared++;
    if (!path.slice(scope, shared).some((segment) => segment !== '{}')) continue;
    if (shared > best) [best, sections] = [shared, []];
    if (shared === best) sections.push(section);
  }
  return sections;
}

/** A share of an old resource's methods: enough for its namesake to stand for it, or for a section below the common one. */
const NAMESAKE_SHARE = 1 / 2;
const OWN_SHARE = 2 / 3;

/**
 * Where an old resource page goes, from the sections its methods went to, as
 * segments: `held` for all of them, `own` for those on its page rather than its
 * subresources'.
 *
 * - the section named for it, when it holds at least half its own methods (or,
 *   with none, of all of them): today's `/zero-trust/access/` for the old
 *   `zero_trust.access`, whose 121 methods all sit on its subresources, though
 *   a few moved elsewhere. Fewer means most of them went elsewhere, and so does
 *   the page;
 * - otherwise the deepest section holding all of them, within the product that
 *   holds the most;
 * - and, when that lies above where the old resource sat in the same product,
 *   because a few methods moved out, the deepest section within it holding two
 *   thirds of its own methods: `cloudforce_one.threat_events` goes to
 *   `/cloudforce-one/threat-intel/events/`, not `/cloudforce-one/`.
 */
function resourceTarget(
  resource: string,
  held: string[][],
  own: string[][],
  sections: ReadonlySet<string>,
): string | undefined {
  if (held.length === 0) return undefined;
  const old = oldSectionSegments(resource);
  const basis = own.length > 0 ? own : held;
  const namesake = namedSection(resource, sections);
  if (namesake && basis.filter((segments) => startsWith(segments, old)).length >= NAMESAKE_SHARE * basis.length) {
    return namesake;
  }
  const common = existingSection(commonPrefix(inLeadingProduct(held)), sections);
  if (!common || own.length === 0) return common;
  const commonSegments = common.slice(1, -1).split('/');
  if (commonSegments[0] !== old[0] || commonSegments.length >= old.length) return common;
  let deepest = common;
  for (const segments of own) {
    // Below the common section only: a method that moved to another product names no section here.
    if (!startsWith(segments, commonSegments)) continue;
    for (let depth = segments.length; depth > commonSegments.length; depth--) {
      const section = `/${segments.slice(0, depth).join('/')}/`;
      if (section.length <= deepest.length || !sections.has(section)) continue;
      const share = own.filter((other) => startsWith(other, segments.slice(0, depth))).length;
      if (share >= OWN_SHARE * own.length) deepest = section;
    }
  }
  return deepest;
}

function startsWith(segments: string[], prefix: string[]): boolean {
  return prefix.every((segment, index) => segments[index] === segment);
}

/** An old resource's path in today's spelling: `/resources/zero_trust/subresources/dex/` → `zero-trust`, `dex`. */
function oldSectionSegments(resource: string): string[] {
  return resource
    .replace(/^\/resources\//, '')
    .replace(/\/$/, '')
    .split('/subresources/')
    .map((segment) => segment.replaceAll('_', '-'));
}

/** The section an old resource is named for, if today's site has it: `/resources/intel/subresources/ip_lists/` → `/intel/ip-lists/`. */
function namedSection(resource: string, sections: ReadonlySet<string>): string | undefined {
  const path = `/${oldSectionSegments(resource).join('/')}/`;
  return sections.has(path) ? path : undefined;
}

/** The deeper of an ancestor's target and a nearer section, when the nearer one lies within it. */
function within(ancestor: string | null | undefined, near: string | undefined): string | null | undefined {
  if (ancestor && near?.startsWith(ancestor)) return near;
  return ancestor ?? near;
}

/** The old resource page a method or model page belongs to: `/resources/a/methods/b/` → `/resources/a/`. */
function ownerResource(path: string, segment: 'methods/' | 'models/'): string {
  return path.slice(0, path.lastIndexOf(segment));
}

/** `/resources/a/subresources/b/` → `/resources/a/`; a top-level resource has none. */
function parentResource(resource: string): string {
  const at = resource.lastIndexOf('/subresources/');
  return at === -1 ? '' : resource.slice(0, at + 1);
}

/** The sections in the product that holds the most of them; ties go to the first. */
function inLeadingProduct(sections: string[][]): string[][] {
  const counts = new Map<string, number>();
  for (const [product] of sections) {
    if (product !== undefined) counts.set(product, (counts.get(product) ?? 0) + 1);
  }
  let leading: { product: string; count: number } | undefined;
  for (const [product, count] of counts) {
    if (!leading || count > leading.count) leading = { product, count };
  }
  return sections.filter(([product]) => product === leading?.product);
}

function commonPrefix(paths: string[][]): string[] {
  const [first, ...rest] = paths;
  if (!first) return [];
  let length = first.length;
  for (const path of rest) {
    let shared = 0;
    while (shared < length && path[shared] === first[shared]) shared++;
    length = shared;
  }
  return first.slice(0, length);
}

/** The deepest section page at or above `segments`. */
function existingSection(segments: string[], sections: ReadonlySet<string>): string | undefined {
  for (let depth = segments.length; depth > 0; depth--) {
    const path = `/${segments.slice(0, depth).join('/')}/`;
    if (sections.has(path)) return path;
  }
  return undefined;
}

/** The languages the old site prefixed its pages with. */
const LANGUAGE_PREFIX = /^\/(typescript|python|go|node|terraform)(?=\/)/;

/** The sample each old language opens on this site; the old Node pages were TypeScript's. */
const LANGUAGE_SAMPLE: Record<string, string> = { node: 'typescript' };

/** How the site answers an old Stainless URL: a redirect to today's page, or 410 Gone. */
export type StainlessResponse = { status: 301; location: string } | { status: 410 };

/**
 * How the middleware answers an old Stainless URL: a redirect to its page; its
 * Markdown twin; or its language variant's, with that language's sample
 * selected (`?lang=python`), Terraform's in its view. A page nothing today
 * stands for, and its twin and variants, are gone. `/operations/` pages had
 * neither twins nor variants. `path` is collection-relative; `lookup` is the
 * plan's.
 */
export function stainlessResponse(
  path: string,
  search: string,
  lookup: Readonly<Record<string, string | null | undefined>>,
): StainlessResponse | undefined {
  const language = LANGUAGE_PREFIX.exec(path)?.[1];
  let page = language ? path.slice(language.length + 1) : path;
  const markdown = page.endsWith('/index.md');
  if (markdown) page = page.slice(0, -'index.md'.length);
  if ((language || markdown) && page.startsWith('/operations/')) return undefined;
  // The old language homes are the only roots that aren't this site's own.
  const target = page === '/' ? (language ? '/' : undefined) : lookup[page];
  if (target === undefined) return undefined;
  if (target === null) return { status: 410 };
  if (markdown) return { status: 301, location: `${target}index.md${search}` };
  if (!language) return { status: 301, location: `${target}${search}` };
  const params = new URLSearchParams(search);
  params.set('lang', LANGUAGE_SAMPLE[language] ?? language);
  return { status: 301, location: `${target}?${params}` };
}
