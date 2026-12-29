export const MAX_SHELL_OUTPUT_CHARS = 8_000;
export const SHELL_HEAD_CHARS = 3_000;
export const SHELL_TAIL_CHARS = 4_000;

export type EditMatchTier = 'exact' | 'whitespace-normalized';

export type FuzzyEditResult =
  | {
      ok: true;
      tier: EditMatchTier;
      updated: string;
      lineNumber: number;
    }
  | {
      ok: false;
      error: string;
    };

function normalizeEol(text: string): string {
  return text.replaceAll('\r\n', '\n');
}

function detectEol(text: string): '\r\n' | '\n' {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (normalizeEol(text).match(/\n/g) ?? []).length - crlfCount;
  return crlfCount > lfOnlyCount ? '\r\n' : '\n';
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') {
      line += 1;
    }
  }
  return line;
}

function getLeadingWhitespace(line: string): string {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0] : '';
}

function findFirstNonEmptyLine(lines: string[]): string | null {
  for (const line of lines) {
    if (line.trim().length > 0) {
      return line;
    }
  }
  return null;
}

function reindentReplacement(
  replaceLines: string[],
  searchLines: string[],
  matchedLines: string[],
): string[] {
  const firstSearch = findFirstNonEmptyLine(searchLines);
  const firstMatched = findFirstNonEmptyLine(matchedLines);
  if (!firstSearch || !firstMatched) {
    return replaceLines;
  }

  const searchBase = getLeadingWhitespace(firstSearch);
  const matchedBase = getLeadingWhitespace(firstMatched);
  if (searchBase === matchedBase) {
    return replaceLines;
  }

  return replaceLines.map((line) => {
    if (line.trim().length === 0) {
      return '';
    }
    const lineIndent = getLeadingWhitespace(line);
    if (lineIndent.startsWith(searchBase)) {
      return `${matchedBase}${line.slice(searchBase.length)}`;
    }
    const stripCount = Math.min(lineIndent.length, searchBase.length);
    return `${matchedBase}${line.slice(stripCount)}`;
  });
}

function findWindowMatches(
  fileLines: string[],
  searchLines: string[],
  compare: (fileLine: string, searchLine: string) => boolean,
): number[] {
  const matches: number[] = [];
  if (searchLines.length === 0 || searchLines.length > fileLines.length) {
    return matches;
  }

  const lastStart = fileLines.length - searchLines.length;
  for (let start = 0; start <= lastStart; start += 1) {
    let allMatch = true;
    for (let offset = 0; offset < searchLines.length; offset += 1) {
      const fLine = fileLines[start + offset] ?? '';
      const sLine = searchLines[offset] ?? '';
      if (!compare(fLine, sLine)) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      matches.push(start);
    }
  }

  return matches;
}

function bigramSimilarity(a: string, b: string): number {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!left || !right) {
    return 0;
  }
  if (left === right) {
    return 1;
  }
  if (left.includes(right) || right.includes(left)) {
    return 0.85;
  }
  if (left.length < 2 || right.length < 2) {
    return 0;
  }

  const leftBigrams = new Map<string, number>();
  for (let i = 0; i < left.length - 1; i += 1) {
    const gram = left.slice(i, i + 2);
    leftBigrams.set(gram, (leftBigrams.get(gram) ?? 0) + 1);
  }

  let overlap = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    const gram = right.slice(i, i + 2);
    const count = leftBigrams.get(gram) ?? 0;
    if (count > 0) {
      overlap += 1;
      leftBigrams.set(gram, count - 1);
    }
  }

  return (2 * overlap) / (left.length - 1 + (right.length - 1));
}

function buildClosestMatchHint(
  filePath: string,
  fileLines: string[],
  searchLines: string[],
): string {
  const anchor = findFirstNonEmptyLine(searchLines) ?? searchLines[0] ?? '';
  const scored: Array<{ lineIndex: number; score: number }> = [];

  for (let i = 0; i < fileLines.length; i += 1) {
    const candidate = fileLines[i] ?? '';
    if (candidate.trim().length === 0) {
      continue;
    }
    const lineScore = bigramSimilarity(candidate, anchor);
    let score = lineScore;

    if (searchLines.length > 1 && i + searchLines.length <= fileLines.length) {
      let windowTotal = 0;
      let counted = 0;
      for (let k = 0; k < searchLines.length; k += 1) {
        const sLine = searchLines[k] ?? '';
        if (sLine.trim().length === 0) {
          continue;
        }
        windowTotal += bigramSimilarity(fileLines[i + k] ?? '', sLine);
        counted += 1;
      }
      if (counted > 0) {
        score = Math.max(lineScore, windowTotal / counted);
      }
    }

    if (score >= 0.25) {
      scored.push({ lineIndex: i, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 3);

  const baseMsg = `Search block not found in "${filePath}" (tried exact and whitespace-normalized matching).`;
  if (top.length === 0) {
    return `${baseMsg} Re-read "${filePath}" to inspect the current file contents before retrying.`;
  }

  const best = top[0];
  if (!best) {
    return baseMsg;
  }

  const snippetStart = Math.max(0, best.lineIndex - 1);
  const snippetEnd = Math.min(
    fileLines.length,
    best.lineIndex + Math.max(searchLines.length, 2) + 1,
  );
  const snippet = fileLines
    .slice(snippetStart, snippetEnd)
    .map((line, idx) => `  ${snippetStart + idx + 1} | ${line}`)
    .join('\n');

  const otherLines =
    top.length > 1
      ? ` Other close lines: ${top
          .slice(1)
          .map((item) => `${item.lineIndex + 1} (${Math.round(item.score * 100)}%)`)
          .join(', ')}.`
      : '';

  return [
    `${baseMsg}`,
    `Closest match near line ${best.lineIndex + 1} (similarity ${Math.round(best.score * 100)}%):`,
    snippet,
    `Please copy the exact lines from above and retry.${otherLines}`,
  ].join('\n');
}

/**
 * 3-tier fuzzy search-and-replace matcher:
 *   Tier 1: Exact unique substring match.
 *   Tier 2: EOL/trailing-space normalized match, then flexible-indentation match
 *           with replacement re-indentation.
 *   Tier 3: Helpful error with closest matching line number(s) and snippet.
 */
export function applyFuzzyEdit(
  filePath: string,
  original: string,
  search: string,
  replace: string,
): FuzzyEditResult {
  // Tier 1: Exact match
  const exactIndex = original.indexOf(search);
  if (exactIndex !== -1) {
    const secondIndex = original.indexOf(search, exactIndex + search.length);
    if (secondIndex !== -1) {
      return {
        ok: false,
        error: `Search block matched multiple locations in "${filePath}". Provide more surrounding context so it matches once.`,
      };
    }

    const updated =
      original.slice(0, exactIndex) +
      replace +
      original.slice(exactIndex + search.length);
    return {
      ok: true,
      tier: 'exact',
      updated,
      lineNumber: lineNumberAtOffset(original, exactIndex),
    };
  }

  // Tier 2: Whitespace-normalized matching (EOL + trailing spaces, then indentation)
  const eol = detectEol(original);
  const normOriginal = normalizeEol(original);
  const normSearch = normalizeEol(search);
  const normReplace = normalizeEol(replace);

  const fileLines = normOriginal.split('\n');
  const searchLines = normSearch.split('\n');
  const replaceLines = normReplace.split('\n');

  let matchedStarts = findWindowMatches(
    fileLines,
    searchLines,
    (fLine, sLine) => fLine.trimEnd() === sLine.trimEnd(),
  );
  let flexibleIndent = false;

  if (matchedStarts.length === 0) {
    matchedStarts = findWindowMatches(
      fileLines,
      searchLines,
      (fLine, sLine) => fLine.trim() === sLine.trim(),
    );
    flexibleIndent = true;
  }

  if (matchedStarts.length > 1) {
    const lineList = matchedStarts.map((idx) => idx + 1).join(', ');
    return {
      ok: false,
      error: `Whitespace-normalized search block matched multiple locations in "${filePath}" (lines ${lineList}). Provide more surrounding context so it matches once.`,
    };
  }

  const startLine = matchedStarts[0];
  if (startLine !== undefined) {
    const matchedLines = fileLines.slice(startLine, startLine + searchLines.length);
    const replacementLines = flexibleIndent
      ? reindentReplacement(replaceLines, searchLines, matchedLines)
      : replaceLines;

    const updatedLines = [
      ...fileLines.slice(0, startLine),
      ...replacementLines,
      ...fileLines.slice(startLine + searchLines.length),
    ];

    const updated =
      eol === '\r\n' ? updatedLines.join('\r\n') : updatedLines.join('\n');

    return {
      ok: true,
      tier: 'whitespace-normalized',
      updated,
      lineNumber: startLine + 1,
    };
  }

  // Tier 3: Helpful closest-match error
  return {
    ok: false,
    error: buildClosestMatchHint(filePath, fileLines, searchLines),
  };
}

/**
 * Caps shell output exceeding 8,000 characters by preserving the first 3,000
 * characters (head) and last 4,000 characters (tail) with a truncation notice.
 */
export function truncateShellOutput(text: string): string {
  if (text.length <= MAX_SHELL_OUTPUT_CHARS) {
    return text;
  }
  const head = text.slice(0, SHELL_HEAD_CHARS);
  const tail = text.slice(-SHELL_TAIL_CHARS);
  const omitted = text.length - SHELL_HEAD_CHARS - SHELL_TAIL_CHARS;
  return `${head}\n\n... [${omitted} chars truncated] ...\n\n${tail}`;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(pattern: string): RegExp {
  let regex = '^';
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Consume "**" (and optional following "/" so "**/foo" matches "foo" too)
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else {
      regex += escapeRegexChar(ch);
      i += 1;
    }
  }

  regex += '$';
  return new RegExp(regex, 'i');
}

/**
 * Matches a POSIX-style relative file path against a simple glob pattern
 * (`*`, `**`, `?`). Patterns without `/` match against the basename.
 */
export function matchFilePattern(relativePath: string, pattern: string): boolean {
  const normalizedPath = relativePath.replaceAll('\\', '/');
  const normalizedPattern = pattern.trim().replaceAll('\\', '/');
  if (!normalizedPattern) {
    return true;
  }

  const regex = globToRegExp(normalizedPattern);
  if (normalizedPattern.includes('/')) {
    return regex.test(normalizedPath);
  }

  const baseName = normalizedPath.split('/').pop() ?? normalizedPath;
  return regex.test(baseName);
}
