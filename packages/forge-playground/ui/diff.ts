// Line-by-line Unified and Split diff computation for the Playground Diff Viewer
// and GitHub Markdown export.

export interface DiffLine {
  readonly type: 'context' | 'add' | 'del' | 'hunk';
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
  readonly text: string;
  readonly hiddenCount?: number | undefined;
  readonly gapStart?: number | undefined;
  readonly gapEnd?: number | undefined;
  readonly isTrailing?: boolean | undefined;
}

export interface SplitDiffRow {
  readonly isHunk?: boolean | undefined;
  readonly hunkText?: string | undefined;
  readonly hiddenCount?: number | undefined;
  readonly gapStart?: number | undefined;
  readonly gapEnd?: number | undefined;
  readonly isTrailing?: boolean | undefined;
  readonly leftLine?: number | undefined;
  readonly leftText?: string | undefined;
  readonly leftType?: 'context' | 'del' | 'empty' | undefined;
  readonly rightLine?: number | undefined;
  readonly rightText?: string | undefined;
  readonly rightType?: 'context' | 'add' | 'empty' | undefined;
}

interface RawEdit {
  type: 'equal' | 'insert' | 'delete';
  oldLine?: number | undefined;
  newLine?: number | undefined;
  text: string;
}

/**
 * Computes an anchored LCS diff between `beforeText` and `afterText`,
 * returning unified diff hunks with `contextLines` of surrounding context.
 */
export function computeUnifiedDiff(
  beforeText: string,
  afterText: string,
  contextLines = 3,
  expandedRanges: ReadonlyArray<[number, number]> = [],
): DiffLine[] {
  if (beforeText === afterText) {
    return [];
  }
  const a = beforeText.length === 0 ? [] : beforeText.split('\n');
  const b = afterText.length === 0 ? [] : afterText.split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const edits: RawEdit[] = [];
  for (let i = 0; i < prefix; i++) {
    edits.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: a[i]! });
  }

  const midEdits = computeMiddleEdits(midA, midB, prefix + 1, prefix + 1);
  for (const e of midEdits) {
    edits.push(e);
  }

  const suffixStartA = a.length - suffix;
  const suffixStartB = b.length - suffix;
  for (let i = 0; i < suffix; i++) {
    edits.push({
      type: 'equal',
      oldLine: suffixStartA + i + 1,
      newLine: suffixStartB + i + 1,
      text: a[suffixStartA + i]!,
    });
  }

  // Group edits into hunks with `contextLines` around changes
  const changedIndices: number[] = [];
  for (let i = 0; i < edits.length; i++) {
    if (edits[i]!.type !== 'equal') {
      changedIndices.push(i);
    }
  }
  if (changedIndices.length === 0) {
    return [];
  }

  const rawRanges: [number, number][] = [];
  if (contextLines >= 999_999) {
    rawRanges.push([0, edits.length - 1]);
  } else {
    for (const idx of changedIndices) {
      rawRanges.push([Math.max(0, idx - contextLines), Math.min(edits.length - 1, idx + contextLines)]);
    }
    for (const [rStart, rEnd] of expandedRanges) {
      const s = Math.max(0, Math.min(edits.length - 1, rStart));
      const e = Math.max(0, Math.min(edits.length - 1, rEnd));
      if (s <= e) {
        rawRanges.push([s, e]);
      }
    }
  }
  rawRanges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);

  const hunks: [number, number][] = [];
  for (const [start, end] of rawRanges) {
    const last = hunks[hunks.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const out: DiffLine[] = [];
  let prevEnd = -1;
  for (const [start, end] of hunks) {
    let oldStart = 0;
    let oldCount = 0;
    let newStart = 0;
    let newCount = 0;
    for (let i = start; i <= end; i++) {
      const e = edits[i]!;
      if (e.oldLine !== undefined) {
        if (oldStart === 0) {
          oldStart = e.oldLine;
        }
        oldCount++;
      }
      if (e.newLine !== undefined) {
        if (newStart === 0) {
          newStart = e.newLine;
        }
        newCount++;
      }
    }
    const gapStart = prevEnd + 1;
    const gapEnd = start - 1;
    const hiddenCount = Math.max(0, gapEnd - gapStart + 1);
    if (hiddenCount > 0 || hunks.length > 1 || contextLines < 999_999) {
      out.push({
        type: 'hunk',
        text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        hiddenCount,
        gapStart,
        gapEnd,
      });
    }
    for (let i = start; i <= end; i++) {
      const e = edits[i]!;
      if (e.type === 'equal') {
        out.push({ type: 'context', oldLine: e.oldLine, newLine: e.newLine, text: e.text });
      } else if (e.type === 'delete') {
        out.push({ type: 'del', oldLine: e.oldLine, text: e.text });
      } else {
        out.push({ type: 'add', newLine: e.newLine, text: e.text });
      }
    }
    prevEnd = end;
  }

  if (prevEnd >= 0 && prevEnd < edits.length - 1) {
    const gapStart = prevEnd + 1;
    const gapEnd = edits.length - 1;
    const hiddenCount = gapEnd - gapStart + 1;
    out.push({
      type: 'hunk',
      text: `@@ ... ${hiddenCount} unchanged line(s) below ... @@`,
      hiddenCount,
      gapStart,
      gapEnd,
      isTrailing: true,
    });
  }
  return out;
}

function computeMiddleEdits(a: string[], b: string[], oldBase: number, newBase: number): RawEdit[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0) {
    return b.map((text, idx) => ({ type: 'insert', newLine: newBase + idx, text }));
  }
  if (m === 0) {
    return a.map((text, idx) => ({ type: 'delete', oldLine: oldBase + idx, text }));
  }

  // Exact DP LCS when middle window is reasonable
  if (n * m <= 400_000) {
    const width = m + 1;
    const dp = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * width + j] = (dp[(i + 1) * width + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * width + j] ?? 0;
          const right = dp[i * width + (j + 1)] ?? 0;
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }
    const res: RawEdit[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        res.push({ type: 'equal', oldLine: oldBase + i, newLine: newBase + j, text: a[i]! });
        i++;
        j++;
      } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + (j + 1)] ?? 0)) {
        res.push({ type: 'delete', oldLine: oldBase + i, text: a[i]! });
        i++;
      } else {
        res.push({ type: 'insert', newLine: newBase + j, text: b[j]! });
        j++;
      }
    }
    while (i < n) {
      res.push({ type: 'delete', oldLine: oldBase + i, text: a[i]! });
      i++;
    }
    while (j < m) {
      res.push({ type: 'insert', newLine: newBase + j, text: b[j]! });
      j++;
    }
    return res;
  }

  // Fallback for huge middle chunks
  const res: RawEdit[] = [];
  for (let i = 0; i < n; i++) {
    res.push({ type: 'delete', oldLine: oldBase + i, text: a[i]! });
  }
  for (let j = 0; j < m; j++) {
    res.push({ type: 'insert', newLine: newBase + j, text: b[j]! });
  }
  return res;
}

/**
 * Converts unified diff lines into aligned side-by-side SplitDiffRow items.
 */
export function toSplitDiffRows(unified: DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < unified.length) {
    const line = unified[i]!;
    if (line.type === 'hunk') {
      rows.push({
        isHunk: true,
        hunkText: line.text,
        hiddenCount: line.hiddenCount,
        gapStart: line.gapStart,
        gapEnd: line.gapEnd,
        isTrailing: line.isTrailing,
      });
      i++;
      continue;
    }
    if (line.type === 'context') {
      rows.push({
        leftLine: line.oldLine,
        leftText: line.text,
        leftType: 'context',
        rightLine: line.newLine,
        rightText: line.text,
        rightType: 'context',
      });
      i++;
      continue;
    }
    // Collect consecutive dels and adds to pair them side-by-side
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < unified.length && unified[i]!.type === 'del') {
      dels.push(unified[i]!);
      i++;
    }
    while (i < unified.length && unified[i]!.type === 'add') {
      adds.push(unified[i]!);
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k];
      const a = adds[k];
      rows.push({
        leftLine: d?.oldLine,
        leftText: d?.text ?? '',
        leftType: d ? 'del' : 'empty',
        rightLine: a?.newLine,
        rightText: a?.text ?? '',
        rightType: a ? 'add' : 'empty',
      });
    }
  }
  return rows;
}

export function formatUnifiedDiffText(path: string, beforeText: string, afterText: string): string {
  const hunks = computeUnifiedDiff(beforeText, afterText, 3);
  if (hunks.length === 0) {
    return '';
  }
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of hunks) {
    if (h.type === 'hunk') {
      if (h.isTrailing) {
        continue;
      }
      lines.push(h.text);
    } else if (h.type === 'context') {
      lines.push(` ${h.text}`);
    } else if (h.type === 'del') {
      lines.push(`-${h.text}`);
    } else if (h.type === 'add') {
      lines.push(`+${h.text}`);
    }
  }
  return lines.join('\n');
}
