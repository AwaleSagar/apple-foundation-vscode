import { describe, expect, it } from 'vitest';
import { formatDiffSummary, parseUnifiedDiffStats } from './diff';

describe('parseUnifiedDiffStats', () => {
  it('returns empty summary for blank diff', () => {
    expect(parseUnifiedDiffStats('   \n  ')).toEqual({
      files: [],
      totalAdded: 0,
      totalDeleted: 0,
      summary: 'No changes',
    });
  });

  it('parses modified, added, deleted, renamed, and binary entries accurately', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 111..222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,4 +10,5 @@ export function run() {',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '+++nestedPlusLine()',
      '---nestedMinusLine()',
      'diff --git a/src/added.ts b/src/added.ts',
      'new file mode 100644',
      'index 000..333',
      '--- /dev/null',
      '+++ b/src/added.ts',
      '@@ -0,0 +1,2 @@',
      '+export const x = 1;',
      '+export const y = 2;',
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      'index 444..000',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-export const removed = true;',
      'diff --git a/src/before.ts b/src/after.ts',
      'similarity index 90%',
      'rename from src/before.ts',
      'rename to src/after.ts',
      '--- a/src/before.ts',
      '+++ b/src/after.ts',
      '@@ -1,2 +1,2 @@',
      '-const a = 1;',
      '+const a = 2;',
      'diff --git a/assets/icon.png b/assets/icon.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/icon.png differ',
    ].join('\n');

    const stats = parseUnifiedDiffStats(diff);
    expect(stats.files).toEqual([
      {
        path: 'src/app.ts',
        status: 'modified',
        added: 2,
        deleted: 2,
        isBinary: false,
      },
      {
        path: 'src/added.ts',
        status: 'added',
        added: 2,
        deleted: 0,
        isBinary: false,
      },
      {
        path: 'src/old.ts',
        status: 'deleted',
        added: 0,
        deleted: 1,
        isBinary: false,
      },
      {
        path: 'src/after.ts',
        oldPath: 'src/before.ts',
        status: 'renamed',
        added: 1,
        deleted: 1,
        isBinary: false,
      },
      {
        path: 'assets/icon.png',
        status: 'added',
        added: 0,
        deleted: 0,
        isBinary: true,
      },
    ]);
    expect(stats.totalAdded).toBe(5);
    expect(stats.totalDeleted).toBe(4);
    expect(stats.summary).toBe('5 files changed, +5, -4');
  });

  it('parses quoted paths with spaces and headerless unified diffs', () => {
    const quoted = [
      'diff --git "a/dir with spaces/file one.ts" "b/dir with spaces/file one.ts"',
      '--- "a/dir with spaces/file one.ts"',
      '+++ "b/dir with spaces/file one.ts"',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n');

    const qStats = parseUnifiedDiffStats(quoted);
    expect(qStats.files[0]?.path).toBe('dir with spaces/file one.ts');
    expect(qStats.summary).toBe('1 file changed, +1, -1');

    const headerless = ['--- a/foo.ts', '+++ b/foo.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n');
    expect(parseUnifiedDiffStats(headerless).files).toEqual([
      { path: 'foo.ts', status: 'modified', added: 1, deleted: 1, isBinary: false },
    ]);
    expect(formatDiffSummary(1, 3, 2)).toBe('1 file changed, +3, -2');
  });

  it('decodes git C-style quoted paths in one pass, including octal UTF-8', () => {
    const diff = [
      'diff --git "a/docs/caf\\303\\251 \\"menu\\".md" "b/docs/caf\\303\\251 \\"menu\\".md"',
      '--- "a/docs/caf\\303\\251 \\"menu\\".md"',
      '+++ "b/docs/caf\\303\\251 \\"menu\\".md"',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git "a/back\\\\tslash.ts" b/plain.ts',
      'similarity index 90%',
      'rename from "back\\\\tslash.ts"',
      'rename to plain.ts',
      'diff --git a/left.ts "b/right side.ts"',
      'similarity index 90%',
      'rename from left.ts',
      'rename to "right side.ts"',
    ].join('\n');
    const paths = parseUnifiedDiffStats(diff).files.map((file) => [file.oldPath, file.path]);
    expect(paths).toEqual([
      [undefined, 'docs/café "menu".md'],
      ['back\\tslash.ts', 'plain.ts'],
      ['left.ts', 'right side.ts'],
    ]);
  });

  it('parses hostile quoted headers in linear time', () => {
    const hostile = `diff --git "${'\\!'.repeat(50_000)} "b/x.ts"\n@@ -1 +1 @@\n-a\n+b`;
    const started = performance.now();
    const stats = parseUnifiedDiffStats(hostile);
    expect(performance.now() - started).toBeLessThan(500);
    expect(stats.totalAdded).toBe(1);
    expect(stats.totalDeleted).toBe(1);
  });
});
