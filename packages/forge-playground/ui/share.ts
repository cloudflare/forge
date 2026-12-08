// GitHub PR/Issue Markdown summary export for Forge Playground.

import type { PlaygroundFileEntry, PlaygroundResult } from './arena.ts';
import { formatUnifiedDiffText } from './diff.ts';

const PLUGIN_NAMES: Record<number, string> = {
  0: 'TypeScript SDK (`--target ts`)',
  1: "Cap'n Web RPC (`--target capnweb`)",
  2: 'Forge IR Inspector',
  3: 'Custom Plugin (`@cloudflare/forge/plugin`)',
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
  pluginLabel?: string | undefined;
  result: PlaygroundResult;
  selectedFile: PlaygroundFileEntry | null;
}): string {
  const { shareUrl, pluginId, pluginLabel: customLabel, result, selectedFile } = opts;
  const pluginLabel = customLabel ?? PLUGIN_NAMES[pluginId] ?? 'Forge Plugin';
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
