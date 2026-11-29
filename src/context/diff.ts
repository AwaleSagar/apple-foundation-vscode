import type { DiffFileStat } from './types';

export interface UnifiedDiffStats {
  readonly files: readonly DiffFileStat[];
  readonly totalAdded: number;
  readonly totalDeleted: number;
  readonly summary: string;
}

interface MutableFileEntry {
  path: string;
  oldPath?: string | undefined;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added: number;
  deleted: number;
  isBinary: boolean;
}

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};
const utf8 = new TextDecoder();

/**
 * Decode the body of a C-style quoted path as git writes it (`core.quotePath`):
 * single-character escapes plus `\ooo` octal bytes that together form UTF-8.
 * One left-to-right pass, so an escaped backslash is never unescaped twice.
 */
function decodeCQuoted(body: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i] ?? '';
    if (char !== '\\' || i + 1 >= body.length) {
      bytes.push(...encoder.encode(char));
      continue;
    }
    const next = body[i + 1] ?? '';
    const octal = /^[0-3][0-7]{2}$/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next] ?? 0);
      i += 1;
    } else {
      bytes.push(0x5c);
    }
  }
  return utf8.decode(new Uint8Array(bytes));
}

/**
 * Return the index just past the closing quote of a quoted path that starts at
 * `start`, or -1 when it is unterminated. Linear: each character is read once.
 */
function quotedEnd(text: string, start: number): number {
  if (text[start] !== '"') return -1;
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
    } else if (text[i] === '"') {
      return i + 1;
    }
  }
  return -1;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && quotedEnd(trimmed, 0) === trimmed.length) {
    return decodeCQuoted(trimmed.slice(1, -1));
  }
  return trimmed;
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffGitPaths(line: string): { oldPath: string; newPath: string } | undefined {
  const rest = line.slice('diff --git '.length).trim();
  // Quoted paths can contain spaces, e.g. `"a/my file.ts" "b/my file.ts"`.
  const leftEnd = quotedEnd(rest, 0);
  if (leftEnd > 0) {
    const right = rest.slice(leftEnd).trimStart();
    if (right) {
      return {
        oldPath: stripDiffPrefix(rest.slice(0, leftEnd), 'a/'),
        newPath: stripDiffPrefix(right, 'b/'),
      };
    }
  }
  if (rest.endsWith('"')) {
    const rightStart = rest.lastIndexOf(' "');
    if (rightStart > 0 && quotedEnd(rest, rightStart + 1) === rest.length) {
      return {
        oldPath: stripDiffPrefix(rest.slice(0, rightStart), 'a/'),
        newPath: stripDiffPrefix(rest.slice(rightStart + 1), 'b/'),
      };
    }
  }
  const bMarker = rest.indexOf(' b/');
  if (bMarker > 0) {
    return {
      oldPath: stripDiffPrefix(rest.slice(0, bMarker), 'a/'),
      newPath: stripDiffPrefix(rest.slice(bMarker + 1), 'b/'),
    };
  }
  const parts = rest.trim().split(/\s+/);
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      oldPath: stripDiffPrefix(parts[0], 'a/'),
      newPath: stripDiffPrefix(parts[1], 'b/'),
    };
  }
  return undefined;
}

/** Format a concise summary such as `"2 files changed, +42, -11"`. */
export function formatDiffSummary(
  fileCount: number,
  totalAdded: number,
  totalDeleted: number,
): string {
  if (fileCount === 0) return 'No changes';
  const unit = fileCount === 1 ? 'file' : 'files';
  return `${fileCount} ${unit} changed, +${totalAdded}, -${totalDeleted}`;
}

/**
 * Parse a unified git diff into per-file `+added/-deleted` counts, renames,
 * and binary markers without spawning git.
 */
export function parseUnifiedDiffStats(diff: string): UnifiedDiffStats {
  if (!diff.trim()) {
    return { files: [], totalAdded: 0, totalDeleted: 0, summary: 'No changes' };
  }

  const lines = diff.split(/\r?\n/);
  const entries: MutableFileEntry[] = [];
  let current: MutableFileEntry | undefined;
  let inHunk = false;

  const ensureEntry = (fallbackPath = 'unknown'): MutableFileEntry => {
    if (!current) {
      current = {
        path: fallbackPath,
        status: 'modified',
        added: 0,
        deleted: 0,
        isBinary: false,
      };
      entries.push(current);
    }
    return current;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;

    if (line.startsWith('diff --git ')) {
      inHunk = false;
      const paths = parseDiffGitPaths(line);
      const newPath = paths?.newPath ?? 'unknown';
      const oldPath = paths?.oldPath;
      current = {
        path: newPath,
        status: 'modified',
        added: 0,
        deleted: 0,
        isBinary: false,
      };
      if (oldPath && oldPath !== newPath) {
        current.oldPath = oldPath;
      }
      entries.push(current);
      continue;
    }

    // Handle headerless-git diffs (`--- a/file` / `+++ b/file` without `diff --git`).
    if (!inHunk && line.startsWith('--- ')) {
      const next = lines[i + 1];
      if (!current && next?.startsWith('+++ ')) {
        const rawOld = line.slice(4).trim();
        const rawNew = next.slice(4).trim();
        const isAdded = rawOld === '/dev/null';
        const isDeleted = rawNew === '/dev/null';
        const path = isDeleted ? stripDiffPrefix(rawOld, 'a/') : stripDiffPrefix(rawNew, 'b/');
        current = {
          path,
          status: isAdded ? 'added' : isDeleted ? 'deleted' : 'modified',
          added: 0,
          deleted: 0,
          isBinary: false,
        };
        entries.push(current);
        i += 1;
        continue;
      }
      if (current && line.slice(4).trim() === '/dev/null') {
        current.status = 'added';
      }
      continue;
    }

    if (!inHunk && line.startsWith('+++ ')) {
      const entry = ensureEntry();
      const rawNew = line.slice(4).trim();
      if (rawNew === '/dev/null') {
        entry.status = 'deleted';
        if (entry.oldPath) {
          entry.path = entry.oldPath;
          entry.oldPath = undefined;
        }
      } else {
        entry.path = stripDiffPrefix(rawNew, 'b/');
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      ensureEntry();
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith('new file mode ')) {
        ensureEntry().status = 'added';
      } else if (line.startsWith('deleted file mode ')) {
        const entry = ensureEntry();
        entry.status = 'deleted';
        if (entry.oldPath) {
          entry.path = entry.oldPath;
          entry.oldPath = undefined;
        }
      } else if (line.startsWith('rename from ')) {
        const entry = ensureEntry();
        entry.status = 'renamed';
        entry.oldPath = unquoteGitPath(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) {
        const entry = ensureEntry();
        entry.status = 'renamed';
        entry.path = unquoteGitPath(line.slice('rename to '.length));
      } else if (line === 'GIT binary patch' || /^Binary files .+ differ$/.test(line)) {
        const entry = ensureEntry();
        entry.isBinary = true;
        const binMatch = /^Binary files (.+) and (.+) differ$/.exec(line);
        if (binMatch?.[1] && binMatch[2]) {
          const left = binMatch[1].trim();
          const right = binMatch[2].trim();
          if (left === '/dev/null') {
            entry.status = 'added';
            entry.path = stripDiffPrefix(right, 'b/');
          } else if (right === '/dev/null') {
            entry.status = 'deleted';
            entry.path = stripDiffPrefix(left, 'a/');
            entry.oldPath = undefined;
          } else if (entry.path === 'unknown') {
            entry.path = stripDiffPrefix(right, 'b/');
          }
        }
      }
      continue;
    }

    if (line.startsWith('+')) {
      ensureEntry().added += 1;
    } else if (line.startsWith('-')) {
      ensureEntry().deleted += 1;
    }
  }

  let totalAdded = 0;
  let totalDeleted = 0;
  const files: DiffFileStat[] = entries.map((entry) => {
    totalAdded += entry.added;
    totalDeleted += entry.deleted;
    return {
      path: entry.path,
      ...(entry.oldPath !== undefined && entry.status === 'renamed'
        ? { oldPath: entry.oldPath }
        : {}),
      status: entry.status,
      added: entry.added,
      deleted: entry.deleted,
      isBinary: entry.isBinary,
    };
  });

  return {
    files,
    totalAdded,
    totalDeleted,
    summary: formatDiffSummary(files.length, totalAdded, totalDeleted),
  };
}
