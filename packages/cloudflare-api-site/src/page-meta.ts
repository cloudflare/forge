import type { ApiSectionPage } from '@cloudflare/nimbus-docs/api';

const MAX = 160;
const ELLIPSIS = '…';

const SENTENCE = /[^]*?[.!?](?=\s+["'`(]?(?:[A-Z]|[a-z]+[A-Z_])|\s*$)/y;

const TOKEN_PERMISSIONS = /\s*Accepted token permissions \(at least one required\):[^]*$/;

export function metaDescription(text: string, max = MAX): string {
  const clean = text.replace(TOKEN_PERMISSIONS, '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  let kept = '';
  SENTENCE.lastIndex = 0;
  for (let m = SENTENCE.exec(clean); m; m = SENTENCE.exec(clean)) {
    const next = (kept + m[0]).trim();
    if (next.length > max) break;
    kept = next;
  }
  if (kept) return kept;
  const cut = Array.from(clean)
    .slice(0, max - ELLIPSIS.length)
    .join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}${ELLIPSIS}`;
}

const list = (names: string[]) => {
  const shown = names.slice(0, 3).map((name) => name.trim().replace(/\.+$/, ''));
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
};

export function sectionDescription(page: ApiSectionPage, described?: string): string {
  if (described && described.replace(/\s*API$/, '') !== page.title) return metaDescription(described);
  const parents = page.breadcrumbs
    .slice(1)
    .map((crumb) => crumb.label)
    .filter((label) => label !== page.title);
  const where = parents.length ? ` in ${parents.join(' › ')}` : '';
  const operations = page.operations.map((op) => op.label);
  const sections = (page.sections ?? []).map((s) => s.label);
  const noun = operations.length || !sections.length ? 'endpoints' : 'resources';
  const holds = operations.length ? list(operations) : list(sections);
  return metaDescription(holds ? `${page.title} ${noun}${where}: ${holds}.` : `${page.title} ${noun}${where}.`);
}
