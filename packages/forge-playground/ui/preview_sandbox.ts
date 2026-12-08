// Generic Preview & Forge IR Explorer sandbox for Forge Playground.
// Supports safe Markdown rendering, collapsible JSON tree inspection, and a
// searchable Forge IR Explorer backed directly by the zero-copy `ZeroCopyArenaView`.

import type { PlaygroundFileEntry } from './arena.ts';
import type { HttpMethod, ZeroCopyArenaView } from './arena_host.ts';
import type { ResolvedPluginSandbox } from './sandbox.ts';

export type PreviewSandboxTab = 'rendered' | 'ir';

export interface IrExplorerMethodItem {
  readonly groupPath: string;
  readonly methodName: string;
  readonly httpMethod: string;
  readonly path: string;
  readonly availability?: string;
  readonly deprecated: boolean;
  readonly hidden: boolean;
  readonly summary?: string;
}

export interface IrExplorerModelItem {
  readonly groupPath: string;
  readonly modelName: string;
  readonly typeSummary: string;
  readonly deprecated: boolean;
  readonly description?: string;
}

export interface IrExplorerGroupItem {
  readonly path: string;
  readonly displayName: string;
  readonly description?: string;
  readonly methodCount: number;
  readonly modelCount: number;
  readonly methods: readonly IrExplorerMethodItem[];
  readonly models: readonly IrExplorerModelItem[];
}

export interface IrExplorerSnapshot {
  readonly title: string;
  readonly version: string;
  readonly baseUrl: string;
  readonly totalGroups: number;
  readonly totalMethods: number;
  readonly totalModels: number;
  readonly totalTypes: number;
  readonly matchedGroups: number;
  readonly matchedMethods: number;
  readonly matchedModels: number;
  readonly groups: readonly IrExplorerGroupItem[];
  readonly truncatedGroups: number;
}

export function escapePreviewHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInlineMarkdown(raw: string): string {
  // Split out inline code spans first so markdown syntax inside backticks is preserved literally.
  const parts = raw.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code class="pv-inline-code">${escapePreviewHtml(part.slice(1, -1))}</code>`;
      }
      let html = escapePreviewHtml(part);
      // Safe http/https links: [label](url)
      html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
        return `<a class="pv-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      });
      // Bold **text**
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      // Italic *text*
      html = html.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
      return html;
    })
    .join('');
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

/** Safely converts generated Markdown into clean semantic HTML (zero raw HTML passthrough). */
export function renderMarkdownPreviewHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeLine = lines[i]!.trim();
        if (
          closeLine.startsWith(fenceChar.repeat(fenceLen)) &&
          closeLine.replace(new RegExp(`^${fenceChar}+`), '').trim() === ''
        ) {
          i++;
          break;
        }
        codeLines.push(lines[i]!);
        i++;
      }
      const langBadge = lang ? `<div class="pv-code-lang">${escapePreviewHtml(lang)}</div>` : '';
      out.push(
        `<div class="pv-code-block">${langBadge}<pre><code>${escapePreviewHtml(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      out.push(`<h${level} class="pv-h pv-h${level}">${renderInlineMarkdown(headingMatch[2]!)}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr class="pv-hr" />');
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headerCells = splitMarkdownTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim().length > 0) {
        bodyRows.push(splitMarkdownTableRow(lines[i]!));
        i++;
      }
      const thead = `<thead><tr>${headerCells.map((c) => `<th>${renderInlineMarkdown(c)}</th>`).join('')}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headerCells
                    .map((_, idx) => `<td>${renderInlineMarkdown(row[idx] ?? '')}</td>`)
                    .join('')}</tr>`,
              )
              .join('')}</tbody>`
          : '';
      out.push(`<div class="pv-table-wrap"><table class="pv-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul class="pv-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="pv-list">${items.join('')}</ol>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="pv-quote">${renderInlineMarkdown(quoteLines.join(' '))}</blockquote>`);
      continue;
    }

    // Paragraph (consume consecutive plain lines)
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (
        !next ||
        /^#{1,6}\s+/.test(next) ||
        /^(`{3,}|~{3,})/.test(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next) ||
        next.startsWith('>') ||
        (next.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    out.push(`<p class="pv-p">${renderInlineMarkdown(paraLines.join(' '))}</p>`);
  }

  return `<div class="pv-markdown">${out.join('')}</div>`;
}

const MAX_JSON_NODES = 1_500;

function renderJsonValue(value: unknown, depth: number, budget: { remaining: number }): string {
  if (budget.remaining <= 0) {
    return '<span class="pv-json-muted">… (truncated for display)</span>';
  }
  budget.remaining--;
  if (value === null) {
    return '<span class="pv-json-null">null</span>';
  }
  if (typeof value === 'boolean') {
    return `<span class="pv-json-bool">${value ? 'true' : 'false'}</span>`;
  }
  if (typeof value === 'number') {
    return `<span class="pv-json-num">${String(value)}</span>`;
  }
  if (typeof value === 'string') {
    const clipped = value.length > 400 ? `${value.slice(0, 400)}…` : value;
    return `<span class="pv-json-str">"${escapePreviewHtml(clipped)}"</span>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '<span class="pv-json-punct">[]</span>';
    }
    const openAttr = depth < 2 && value.length <= 20 ? ' open' : '';
    const items = value
      .slice(0, 120)
      .map(
        (item, idx) =>
          `<div class="pv-json-row"><span class="pv-json-idx">${idx}:</span> ${renderJsonValue(item, depth + 1, budget)}</div>`,
      )
      .join('');
    const extra = value.length > 120 ? `<div class="pv-json-muted">+${value.length - 120} more items</div>` : '';
    return `<details class="pv-json-node"${openAttr}><summary><span class="pv-json-punct">[</span><span class="pv-json-meta">${value.length} item${value.length === 1 ? '' : 's'}</span><span class="pv-json-punct">]</span></summary><div class="pv-json-children">${items}${extra}</div></details>`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return '<span class="pv-json-punct">{}</span>';
    }
    const openAttr = depth < 2 && entries.length <= 20 ? ' open' : '';
    const rows = entries
      .slice(0, 150)
      .map(
        ([k, v]) =>
          `<div class="pv-json-row"><span class="pv-json-key">"${escapePreviewHtml(k)}"</span><span class="pv-json-punct">:</span> ${renderJsonValue(v, depth + 1, budget)}</div>`,
      )
      .join('');
    const extra = entries.length > 150 ? `<div class="pv-json-muted">+${entries.length - 150} more keys</div>` : '';
    return `<details class="pv-json-node"${openAttr}><summary><span class="pv-json-punct">{</span><span class="pv-json-meta">${entries.length} key${entries.length === 1 ? '' : 's'}</span><span class="pv-json-punct">}</span></summary><div class="pv-json-children">${rows}${extra}</div></details>`;
  }
  return escapePreviewHtml(String(value));
}

/** Renders a collapsible interactive JSON tree preview (falls back cleanly on invalid JSON). */
export function renderJsonPreviewHtml(jsonText: string): string {
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return `<div class="pv-json-tree">${renderJsonValue(parsed, 0, { remaining: MAX_JSON_NODES })}</div>`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `<div class="pv-empty">Invalid JSON (${escapePreviewHtml(msg)})</div><pre class="pv-raw-pre">${escapePreviewHtml(jsonText.slice(0, 8_000))}</pre>`;
  }
}
function formatHttpMethod(method: HttpMethod): string {
  return method.tag === 'other' ? method.val.toUpperCase() : method.tag.toUpperCase();
}

function formatNameParts(parts: readonly string[]): string {
  return parts.join('_');
}

function summarizeTypeKind(view: ZeroCopyArenaView, typeId: number): string {
  const t = view.getType(typeId);
  switch (t.tag) {
    case 'scalar':
      return t.val.tag === 'number' ? t.val.val : t.val.tag;
    case 'enum':
      return `enum(${t.val.length})`;
    case 'array':
      return `array<${summarizeTypeKind(view, t.val.elem)}>`;
    case 'object':
      return `object{${t.val.fields.length}${t.val.extra !== undefined ? '+extra' : ''}}`;
    case 'union':
      return `union(${t.val.members.length})`;
    case 'intersection':
      return `intersection(${t.val.length})`;
    case 'model':
      return view.getModel(t.val).schemaName || formatNameParts(view.getModel(t.val).name);
    default:
      return 'unknown';
  }
}

/**
 * Builds a filterable Forge IR Explorer snapshot directly from a ZeroCopyArenaView
 * without eager full-IR deserialization.
 */
export function buildIrExplorerSnapshot(view: ZeroCopyArenaView, query = '', maxGroups = 60): IrExplorerSnapshot {
  const forge = view.toHostForge();
  const info = forge.info;
  const counts = {
    groups: forge.groups.length,
    methods: forge.methods.length,
    models: forge.models.length,
    types: forge.types.length,
  };
  const q = query.trim().toLowerCase();

  const matchedGroupItems: IrExplorerGroupItem[] = [];
  let totalMatchedGroups = 0;
  let totalMatchedMethods = 0;
  let totalMatchedModels = 0;

  for (let gi = 0; gi < counts.groups; gi++) {
    const group = view.getGroup(gi);
    const pathSegments = Array.from(group.path, (gid) => formatNameParts(view.getGroup(gid).name)).filter(Boolean);
    const groupPath = pathSegments.join('.');
    const displayName = pathSegments.length > 0 ? pathSegments.join(' / ') : '(root)';
    const groupMatches =
      !q ||
      groupPath.toLowerCase().includes(q) ||
      (group.description ? group.description.toLowerCase().includes(q) : false);

    const methods: IrExplorerMethodItem[] = [];
    for (let mi = 0; mi < group.methods.length; mi++) {
      const method = view.getMethod(group.methods[mi]!);
      const methodName = method.name.join('.');
      const httpMethod = formatHttpMethod(method.httpMethod);
      const summary = method.summary || method.description.split('\n')[0] || '';
      const matches =
        groupMatches ||
        methodName.toLowerCase().includes(q) ||
        httpMethod.toLowerCase().includes(q) ||
        method.path.toLowerCase().includes(q) ||
        summary.toLowerCase().includes(q);
      if (matches) {
        methods.push({
          groupPath,
          methodName,
          httpMethod,
          path: method.path,
          ...(method.availability ? { availability: method.availability } : {}),
          deprecated: method.deprecated,
          hidden: method.hidden,
          ...(summary ? { summary } : {}),
        });
      }
    }

    const models: IrExplorerModelItem[] = [];
    for (let di = 0; di < group.models.length; di++) {
      const model = view.getModel(group.models[di]!);
      const modelName = model.schemaName || formatNameParts(model.name);
      const typeSummary = summarizeTypeKind(view, model.ty);
      const desc = model.description.split('\n')[0] || '';
      const matches =
        groupMatches ||
        modelName.toLowerCase().includes(q) ||
        typeSummary.toLowerCase().includes(q) ||
        desc.toLowerCase().includes(q);
      if (matches) {
        models.push({
          groupPath,
          modelName,
          typeSummary,
          deprecated: model.deprecated,
          ...(desc ? { description: desc } : {}),
        });
      }
    }

    if (groupMatches || methods.length > 0 || models.length > 0) {
      totalMatchedGroups++;
      totalMatchedMethods += methods.length;
      totalMatchedModels += models.length;
      if (matchedGroupItems.length < maxGroups) {
        matchedGroupItems.push({
          path: groupPath,
          displayName,
          ...(group.description ? { description: group.description } : {}),
          methodCount: group.methods.length,
          modelCount: group.models.length,
          methods,
          models,
        });
      }
    }
  }

  const firstDescLine = info.description.split('\n')[0]?.trim();
  return {
    title: firstDescLine || 'Forge IR',
    version: info.version || '',
    baseUrl: info.baseUrl || '',
    totalGroups: counts.groups,
    totalMethods: counts.methods,
    totalModels: counts.models,
    totalTypes: counts.types,
    matchedGroups: totalMatchedGroups,
    matchedMethods: totalMatchedMethods,
    matchedModels: totalMatchedModels,
    groups: matchedGroupItems,
    truncatedGroups: Math.max(0, totalMatchedGroups - matchedGroupItems.length),
  };
}
/** Renders the IR Explorer snapshot into clean semantic HTML. */
export function renderIrExplorerHtml(snapshot: IrExplorerSnapshot, query: string): string {
  const headerMeta = [snapshot.version ? `v${snapshot.version}` : '', snapshot.baseUrl ? snapshot.baseUrl : '']
    .filter(Boolean)
    .join(' · ');

  const groupCards = snapshot.groups
    .map((group) => {
      const openAttr = snapshot.groups.length <= 8 || query.trim().length > 0 ? ' open' : '';
      const methodRows = group.methods
        .slice(0, 80)
        .map((m) => {
          const verbClass = `pv-verb-${m.httpMethod.toLowerCase()}`;
          const badges = [
            m.availability ? `<span class="pv-badge">${escapePreviewHtml(m.availability)}</span>` : '',
            m.deprecated ? '<span class="pv-badge pv-badge-warn">deprecated</span>' : '',
            m.hidden ? '<span class="pv-badge">hidden</span>' : '',
          ]
            .filter(Boolean)
            .join('');
          return `<tr><td><span class="pv-verb ${verbClass}">${escapePreviewHtml(m.httpMethod)}</span></td><td><code>${escapePreviewHtml(m.path)}</code></td><td><code>${escapePreviewHtml(m.methodName)}</code></td><td>${badges}${m.summary ? ` <span class="pv-muted">${escapePreviewHtml(m.summary.slice(0, 140))}</span>` : ''}</td></tr>`;
        })
        .join('');
      const extraMethods =
        group.methods.length > 80
          ? `<div class="pv-muted pv-more">+${group.methods.length - 80} more methods in this group</div>`
          : '';

      const modelRows = group.models
        .slice(0, 60)
        .map(
          (md) =>
            `<tr><td><code>${escapePreviewHtml(md.modelName)}</code></td><td><code>${escapePreviewHtml(md.typeSummary)}</code></td><td>${md.deprecated ? '<span class="pv-badge pv-badge-warn">deprecated</span> ' : ''}${md.description ? `<span class="pv-muted">${escapePreviewHtml(md.description.slice(0, 140))}</span>` : ''}</td></tr>`,
        )
        .join('');
      const extraModels =
        group.models.length > 60
          ? `<div class="pv-muted pv-more">+${group.models.length - 60} more models in this group</div>`
          : '';

      return `<details class="pv-ir-group"${openAttr}>
        <summary class="pv-ir-group-summary">
          <span class="pv-ir-group-name">${escapePreviewHtml(group.displayName)}</span>
          <span class="pv-ir-group-counts">${group.methods.length} method${group.methods.length === 1 ? '' : 's'} · ${group.models.length} model${group.models.length === 1 ? '' : 's'}</span>
        </summary>
        <div class="pv-ir-group-body">
          ${group.description ? `<p class="pv-ir-desc">${escapePreviewHtml(group.description)}</p>` : ''}
          ${
            group.methods.length > 0
              ? `<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>HTTP</th><th>Path</th><th>Method</th><th>Details</th></tr></thead><tbody>${methodRows}</tbody></table></div>${extraMethods}`
              : ''
          }
          ${
            group.models.length > 0
              ? `<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>Model</th><th>Type</th><th>Description</th></tr></thead><tbody>${modelRows}</tbody></table></div>${extraModels}`
              : ''
          }
        </div>
      </details>`;
    })
    .join('');

  const truncationBanner =
    snapshot.truncatedGroups > 0
      ? `<div class="pv-notice">Showing first ${snapshot.groups.length} of ${snapshot.matchedGroups} matching groups. Narrow your search to inspect the remaining ${snapshot.truncatedGroups} groups.</div>`
      : '';

  return `<div class="pv-ir-wrap">
    <div class="pv-ir-hero">
      <div class="pv-ir-title">${escapePreviewHtml(snapshot.title)}</div>
      ${headerMeta ? `<div class="pv-ir-meta">${escapePreviewHtml(headerMeta)}</div>` : ''}
      <div class="pv-ir-stats">
        <span class="pv-stat-pill"><strong>${snapshot.totalGroups.toLocaleString()}</strong> groups</span>
        <span class="pv-stat-pill"><strong>${snapshot.totalMethods.toLocaleString()}</strong> methods</span>
        <span class="pv-stat-pill"><strong>${snapshot.totalModels.toLocaleString()}</strong> models</span>
        <span class="pv-stat-pill"><strong>${snapshot.totalTypes.toLocaleString()}</strong> types</span>
      </div>
    </div>
    ${
      groupCards
        ? `<div class="pv-ir-groups">${groupCards}</div>${truncationBanner}`
        : '<div class="pv-empty">No IR groups, methods, or models match this filter.</div>'
    }
  </div>`;
}

/** Picks the best previewable file (selected file if `.md`/`.json`, otherwise first `.md` or `.json` file). */
export function selectPreviewFile(
  selectedFile: PlaygroundFileEntry | null,
  files: readonly PlaygroundFileEntry[],
): PlaygroundFileEntry | null {
  const isPreviewable = (f: PlaygroundFileEntry) => f.status !== 'deleted' && /\.(?:md|markdown|json)$/i.test(f.path);
  if (selectedFile && isPreviewable(selectedFile)) {
    return selectedFile;
  }
  const overview = files.find((f) => f.status !== 'deleted' && /overview\.md$/i.test(f.path));
  if (overview) {
    return overview;
  }
  return files.find(isPreviewable) ?? null;
}

/** Renders a selected `.md` or `.json` file cleanly for the Preview tab. */
export function renderFilePreviewHtml(file: PlaygroundFileEntry | null, sandbox: ResolvedPluginSandbox): string {
  if (!file) {
    return `<div class="pv-empty">No Markdown or JSON file in <strong>${escapePreviewHtml(sandbox.label)}</strong> output. Switch to <strong>IR Explorer</strong> above to browse the linked Forge IR.</div>`;
  }
  const content = file.getContent();
  if (/\.json$/i.test(file.path)) {
    return `<div class="pv-file-banner"><code>${escapePreviewHtml(file.path)}</code><span class="pv-badge">JSON</span></div>${renderJsonPreviewHtml(content)}`;
  }
  return `<div class="pv-file-banner"><code>${escapePreviewHtml(file.path)}</code><span class="pv-badge">Markdown</span></div>${renderMarkdownPreviewHtml(content)}`;
}
