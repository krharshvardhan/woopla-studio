export interface DiffLine {
  kind: 'context' | 'removed' | 'added';
  text: string;
}

const MAX_DIFF_LINES = 24;

/**
 * Produces compact unified-style diff lines from an `edit_file` search/replace
 * pair for colored rendering in the Ink terminal UI.
 */
export function buildDiffLines(
  search: string,
  replace: string,
  maxLines: number = MAX_DIFF_LINES,
): DiffLine[] {
  const before = search.replaceAll('\r\n', '\n').split('\n');
  const after = replace.replaceAll('\r\n', '\n').split('\n');

  let prefix = 0;
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix += 1;
  }

  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    beforeEnd > prefix &&
    afterEnd > prefix &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const lines: DiffLine[] = [];
  if (prefix > 0) {
    lines.push({ kind: 'context', text: before[prefix - 1] ?? '' });
  }
  for (let i = prefix; i < beforeEnd; i += 1) {
    lines.push({ kind: 'removed', text: before[i] ?? '' });
  }
  for (let i = prefix; i < afterEnd; i += 1) {
    lines.push({ kind: 'added', text: after[i] ?? '' });
  }
  if (beforeEnd < before.length) {
    lines.push({ kind: 'context', text: before[beforeEnd] ?? '' });
  }

  if (lines.length <= maxLines) {
    return lines;
  }

  return [
    ...lines.slice(0, maxLines - 1),
    {
      kind: 'context',
      text: `… (${lines.length - (maxLines - 1)} more diff line(s))`,
    },
  ];
}
