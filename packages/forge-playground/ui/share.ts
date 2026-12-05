// URL state compression (`#s=<deflate-raw+base64url>`) and GitHub PR/Issue Markdown export.

import type { PlaygroundFileEntry, PlaygroundResult } from './arena.ts';
import { formatUnifiedDiffText } from './diff.ts';

export interface ShareableState {
  /** Plugin ID: 0 = TypeScript, 1 = Cap'n Web, 2 = IR Inspector, 3 = Custom TS/JS, 4 = cf CLI */
  p: number;
  /** Baseline mode: 'cloudflare' | 'none' | 'inline' | 'https://...' */
  b?: string | undefined;
  /** Inline custom baseline JSON when b === 'inline' */
  bj?: string | undefined;
  /** Replacement node / patch JSON (or standalone OpenAPI JSON when b === 'none') */
  j?: string | undefined;
  /** Target hint (e.g. `aaa_audit_log_entry` or `/zones/{zone_id}`) */
  h?: string | undefined;
  /** Selected file path */
  f?: string | undefined;
  /** Viewer mode: 'unified' | 'split' | 'after' | 'before' | 'try-ts' | 'try-cli' */
  v?: 'unified' | 'split' | 'after' | 'before' | 'try-ts' | 'try-cli' | undefined;
  /** Changed files only filter */
  d?: boolean | undefined;
  /** Optional `cf` CLI dry-run command when sharing `try-cli` view */
  cmd?: string | undefined;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const binary = atob(b64 + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function encodeShareHash(state: ShareableState): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(state));
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([jsonBytes as unknown as BlobPart])
      .stream()
      .pipeThrough(new CompressionStream('deflate-raw'));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    return `s=${bytesToBase64Url(compressed)}`;
  }
  return `u=${bytesToBase64Url(jsonBytes)}`;
}

export function hasShareHash(hash: string): boolean {
  const clean = hash.replace(/^#/, '').trim();
  if (!clean) {
    return false;
  }
  const params = new URLSearchParams(clean);
  return Boolean(params.get('s') || params.get('u'));
}

export async function decodeShareHash(hash: string): Promise<ShareableState | null> {
  const clean = hash.replace(/^#/, '').trim();
  if (!clean) {
    return null;
  }
  const params = new URLSearchParams(clean);
  const s = params.get('s');
  if (s) {
    try {
      const compressed = base64UrlToBytes(s);
      if (typeof DecompressionStream !== 'undefined') {
        const stream = new Blob([compressed as unknown as BlobPart])
          .stream()
          .pipeThrough(new DecompressionStream('deflate-raw'));
        const decompressed = await new Response(stream).text();
        const parsed: unknown = JSON.parse(decompressed);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ShareableState) : null;
      }
    } catch {
      return null;
    }
  }
  const u = params.get('u');
  if (u) {
    try {
      const raw = new TextDecoder().decode(base64UrlToBytes(u));
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ShareableState) : null;
    } catch {
      return null;
    }
  }
  return null;
}

const PLUGIN_NAMES: Record<number, string> = {
  0: 'TypeScript SDK (`--target ts`)',
  1: "Cap'n Web RPC (`--target capnweb`)",
  2: 'Forge IR Inspector',
  3: 'Custom TypeScript Plugin (`@cloudflare/forge/plugin`)',
  4: '`cf` CLI Commands (`@cloudflare/forge`)',
};
function markdownFence(content: string): string {
  let maxRun = 0;
  for (const m of content.matchAll(/`+/g)) {
    if (m[0].length > maxRun) {
      maxRun = m[0].length;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

export function formatGitHubMarkdown(opts: {
  shareUrl: string;
  pluginId: number;
  result: PlaygroundResult;
  selectedFile: PlaygroundFileEntry | null;
}): string {
  const { shareUrl, pluginId, result, selectedFile } = opts;
  const pluginLabel = PLUGIN_NAMES[pluginId] ?? 'Forge Plugin';
  const lines: string[] = [];

  lines.push(`### [Forge Playground: ${result.targetSummary}](${shareUrl})`);
  lines.push('');
  lines.push(`- **Target:** \`${result.targetSummary}\` (${result.detectedNodeKindLabel})`);
  lines.push(`- **Generator:** ${pluginLabel}`);

  const { addedFiles, modifiedFiles, deletedFiles, totalAddedLines, totalRemovedLines } = result.diffStats;
  const changedCount = addedFiles + modifiedFiles + deletedFiles;
  if (result.patchedIntoBaseline) {
    lines.push(
      `- **SDK Impact:** **${changedCount}** changed file(s) (\`+${totalAddedLines}\` / \`-${totalRemovedLines}\` lines across \`${addedFiles}\` added, \`${modifiedFiles}\` modified, \`${deletedFiles}\` deleted)`,
    );
  } else {
    lines.push(`- **Generated Files:** **${result.files.length}** file(s)`);
  }

  if (result.diagnostics.length > 0) {
    lines.push(`- **Full-Picture Diagnostics (${result.diagnostics.length}):**`);
    for (const d of result.diagnostics.slice(0, 8)) {
      const icon = d.severity === 'error' ? '❌' : d.severity === 'warning' ? '⚠️' : 'ℹ️';
      lines.push(`  - ${icon} \`[${d.code}]\` ${d.message}`);
    }
  } else if (result.patchedIntoBaseline) {
    lines.push(
      `- **Full-Picture Diagnostics:** ✅ 0 conflicts across all ${result.groupsCount} SDK groups & ${result.modelsCount} models`,
    );
  }

  if (selectedFile) {
    lines.push('');
    const isDiff =
      result.patchedIntoBaseline &&
      (selectedFile.status === 'modified' || selectedFile.status === 'added' || selectedFile.status === 'deleted');
    if (isDiff && selectedFile.status === 'modified') {
      const diffText = formatUnifiedDiffText(
        selectedFile.path,
        selectedFile.getBeforeContent(),
        selectedFile.getContent(),
      );
      const truncated =
        diffText.length > 12_000
          ? `${diffText.slice(0, 12_000)}\n... (truncated in comment -- view full diff in Playground)`
          : diffText;
      const fence = markdownFence(truncated);
      lines.push(
        `<details open><summary><code>${selectedFile.path}</code> (<code>+${selectedFile.addedLines} -${selectedFile.removedLines}</code>)</summary>`,
      );
      lines.push('');
      lines.push(`${fence}diff`);
      lines.push(truncated);
      lines.push(fence);
      lines.push('</details>');
    } else {
      const content = selectedFile.status === 'deleted' ? selectedFile.getBeforeContent() : selectedFile.getContent();
      const truncated =
        content.length > 10_000
          ? `${content.slice(0, 10_000)}\n// ... (truncated in comment -- view full file in Playground)`
          : content;
      const ext = selectedFile.path.endsWith('.md')
        ? 'markdown'
        : selectedFile.path.endsWith('.json')
          ? 'json'
          : selectedFile.path.endsWith('.js')
            ? 'js'
            : 'ts';
      const fence = markdownFence(truncated);
      lines.push(`<details open><summary><code>${selectedFile.path}</code> (${selectedFile.status})</summary>`);
      lines.push('');
      lines.push(`${fence}${ext}`);
      lines.push(truncated);
      lines.push(fence);
      lines.push('</details>');
    }
  }

  return lines.join('\n');
}
