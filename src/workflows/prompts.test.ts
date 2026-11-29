import { describe, expect, it } from 'vitest';
import type { ContextSnapshot } from '../context/types';
import {
  annotateDiffWithLineNumbers,
  buildCommitReduceMessages,
  CONVENTIONAL_COMMIT_REGEX,
  fenceBlock,
  MAX_COMMIT_SUBJECT_LENGTH,
  pickEditTags,
  shortenCommitSubject,
  WORKFLOW_LIST,
  WORKFLOW_SPECS,
} from './prompts';
import type { WorkflowPromptInput } from './types';

function emptySnapshot(): ContextSnapshot {
  return {
    capturedAt: 0,
    hasStagedDiff: false,
    hasUnstagedDiff: false,
    diagnosticCount: 0,
    items: [],
    warnings: [],
  };
}

function inputFor(
  workflowId: WorkflowPromptInput['workflowId'],
  overrides: Partial<WorkflowPromptInput> = {},
): WorkflowPromptInput {
  return {
    workflowId,
    prompt: '',
    snapshot: emptySnapshot(),
    formattedContext: '',
    ...overrides,
  };
}

describe('annotateDiffWithLineNumbers', () => {
  it('labels files and prefixes added/context lines with new-file line numbers across multiple hunks', () => {
    const diff = [
      'diff --git a/src/retry.ts b/src/retry.ts',
      'index 111..222 100644',
      '--- a/src/retry.ts',
      '+++ b/src/retry.ts',
      '@@ -10,3 +10,4 @@ export function run() {',
      '   const a = 1;',
      '-  const limit = 1;',
      '+  const limit = 3;',
      '+  const backoff = 100;',
      '   return limit;',
      '@@ -40,2 +41,3 @@ export function stop() {',
      '   stopped = true;',
      '+  log("done");',
      ' }',
    ].join('\n');

    const annotated = annotateDiffWithLineNumbers(diff);
    expect(annotated).toBe(
      [
        'File: src/retry.ts',
        '@@ -10,3 +10,4 @@ export function run() { (src/retry.ts)',
        'L10    const a = 1;',
        '-     const limit = 1;',
        'L11+   const limit = 3;',
        'L12+   const backoff = 100;',
        'L13    return limit;',
        '@@ -40,2 +41,3 @@ export function stop() { (src/retry.ts)',
        'L41    stopped = true;',
        'L42+   log("done");',
        'L43  }',
      ].join('\n'),
    );
  });

  it('recovers line numbering on subsequent @@ hunk even if previous hunk was truncated', () => {
    const diff = [
      'diff --git a/src/trunc.ts b/src/trunc.ts',
      '--- a/src/trunc.ts',
      '+++ b/src/trunc.ts',
      '@@ -1,5 +1,5 @@',
      '+const x = 1;',
      '@@ -20,2 +20,3 @@',
      ' const y = 2;',
      '+const z = 3;',
    ].join('\n');

    const annotated = annotateDiffWithLineNumbers(diff);
    expect(annotated).toContain('L1+ const x = 1;');
    expect(annotated).toContain('@@ -20,2 +20,3 @@ (src/trunc.ts)');
    expect(annotated).toContain('L20  const y = 2;\nL21+ const z = 3;');
  });

  it('handles renames, deleted files, and "\\ No newline at end of file" without incrementing line numbers', () => {
    const diff = [
      'diff --git a/src/oldName.ts b/src/newName.ts',
      'similarity index 90%',
      'rename from src/oldName.ts',
      'rename to src/newName.ts',
      '--- a/src/oldName.ts',
      '+++ b/src/newName.ts',
      '@@ -1,2 +1,2 @@',
      '-export const old = 1;',
      '\\ No newline at end of file',
      '+export const next = 2;',
      '\\ No newline at end of file',
      'diff --git a/src/dead.ts b/src/dead.ts',
      'deleted file mode 100644',
      '--- a/src/dead.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const gone = true;',
      '--- comment line inside hunk',
    ].join('\n');

    const annotated = annotateDiffWithLineNumbers(diff);
    expect(annotated).toContain('File: src/newName.ts (renamed from src/oldName.ts)');
    expect(annotated).toContain(
      '-   export const old = 1;\n\\ No newline at end of file\nL1+ export const next = 2;\n\\ No newline at end of file',
    );
    expect(annotated).toContain('File: src/dead.ts (deleted)');
    expect(annotated).toContain('@@ -1,2 +0,0 @@ (src/dead.ts)');
    expect(annotated).toContain('-   export const gone = true;');
    // Removed `-- comment line inside hunk` must NOT be confused with a `--- a/...` file header.
    expect(annotated).toContain('-   -- comment line inside hunk');
  });
});

describe('WORKFLOW_SPECS', () => {
  it('defines all 9 workflows with expected requiredContextKinds', () => {
    expect(WORKFLOW_LIST.map((w) => w.id)).toEqual([
      'explain',
      'doc',
      'commit',
      'fix',
      'review',
      'tests',
      'name',
      'explain-error',
      'summarize',
    ]);
    expect(WORKFLOW_SPECS.explain.requiredContextKinds).toEqual(['selection', 'excerpt']);
    expect(WORKFLOW_SPECS.doc.requiredContextKinds).toEqual(['selection', 'excerpt']);
    expect(WORKFLOW_SPECS.commit.requiredContextKinds).toEqual(['stagedDiff']);
    expect(WORKFLOW_SPECS.review.requiredContextKinds).toEqual(['stagedDiff']);
    expect(WORKFLOW_SPECS.fix.requiredContextKinds).toEqual(['diagnostics', 'excerpt', 'outline']);
    expect(WORKFLOW_SPECS.tests.requiredContextKinds).toEqual(['selection', 'excerpt', 'outline']);
    expect(WORKFLOW_SPECS.name.requiredContextKinds).toEqual(['selection', 'excerpt']);
    expect(WORKFLOW_SPECS['explain-error'].requiredContextKinds).toEqual([
      'diagnostics',
      'terminal',
      'selection',
    ]);
    expect(WORKFLOW_SPECS.summarize.requiredContextKinds).toEqual(['file', 'excerpt', 'outline']);
  });

  it('fenceBlock picks a longer backtick fence when content includes triple backticks', () => {
    expect(fenceBlock('Code', '```ts\nx\n```', 'md')).toBe('Code:\n````md\n```ts\nx\n```\n````');
  });

  it('post-processes doc comments: strips fences, collapses Swift /// lines, retries when prose leaks', () => {
    const swiftInput = inputFor('doc', { languageId: 'swift', selection: 'func f() {}' });
    const fenced = WORKFLOW_SPECS.doc.postProcess(
      '```swift\n/// First line.\n/// Second line.\n```',
      swiftInput,
    );
    expect(fenced).toEqual({
      ok: true,
      text: '/// First line. Second line.',
      normalized: true,
    });

    const bad = WORKFLOW_SPECS.doc.postProcess(
      'Here is a documentation comment for you.',
      swiftInput,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.retryHint).toContain('///');
    }
  });

  it('post-processes commit messages: strips quotes/fences, normalizes type casing, rejects invalid prose', () => {
    const commitInput = inputFor('commit', { diff: '+const x = 1;' });
    const valid = WORKFLOW_SPECS.commit.postProcess(
      '```\n"Feat(auth): enforce token expiry"\nExtra chatter\n```',
      commitInput,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.text).toBe('feat(auth): enforce token expiry');
      expect(CONVENTIONAL_COMMIT_REGEX.test(valid.text)).toBe(true);
    }

    const withBody = WORKFLOW_SPECS.commit.postProcess(
      'fix: raise timeout to 5000ms\n- increase retry timeout\n- update config test',
      inputFor('commit', { includeCommitBody: true }),
    );
    expect(withBody.ok).toBe(true);
    if (withBody.ok) {
      expect(withBody.text).toContain('\n\n- increase retry timeout');
    }

    const invalid = WORKFLOW_SPECS.commit.postProcess(
      'Updated the timeout value in config.',
      commitInput,
    );
    expect(invalid.ok).toBe(false);

    const tooLong =
      'chore: update RetryConfig and backoff logic: increase maxRetries to 3, remove exponential formula';
    expect(tooLong.length).toBeGreaterThan(MAX_COMMIT_SUBJECT_LENGTH);
    const rejectedLong = WORKFLOW_SPECS.commit.postProcess(tooLong, commitInput);
    expect(rejectedLong.ok).toBe(false);
    if (!rejectedLong.ok) {
      expect(rejectedLong.retryHint).toContain('72');
      expect(rejectedLong.fallbackText.length).toBeLessThanOrEqual(MAX_COMMIT_SUBJECT_LENGTH);
      expect(rejectedLong.fallbackText).toBe(
        'chore: update RetryConfig and backoff logic: increase maxRetries to 3',
      );
    }

    const longWithBody = `${tooLong}\n- line one\n- line two`;
    const rejectedWithBody = WORKFLOW_SPECS.commit.postProcess(
      longWithBody,
      inputFor('commit', { includeCommitBody: true }),
    );
    expect(rejectedWithBody.ok).toBe(false);
    if (!rejectedWithBody.ok) {
      const [firstLine, ...rest] = rejectedWithBody.fallbackText.split('\n');
      expect(firstLine?.length).toBeLessThanOrEqual(MAX_COMMIT_SUBJECT_LENGTH);
      expect(rest.join('\n')).toContain('- line one');
    }
  });

  it('shortens long commit subjects at clause boundaries or clean word boundaries without dangling words', () => {
    expect(
      shortenCommitSubject(
        'feat(api): add rate limiting; expose retry headers, and log blocked callers for audit',
      ),
    ).toBe('feat(api): add rate limiting; expose retry headers');

    expect(
      shortenCommitSubject(
        'fix: resolve race condition in worker shutdown and prevent duplicate flush on exit',
      ),
    ).toBe('fix: resolve race condition in worker shutdown');

    expect(
      shortenCommitSubject(
        'refactor: simplify configuration loading pipeline across workspace folders for all hosts',
      ),
    ).toBe('refactor: simplify configuration loading pipeline across workspace');

    // Word boundary stripping dangling preposition/article when no clause boundary fits.
    const dangling = shortenCommitSubject(
      'fix: prevent memory leaks in background terminal observers during the session',
    );
    expect(dangling.length).toBeLessThanOrEqual(72);
    expect(dangling).toBe('fix: prevent memory leaks in background terminal observers during');
  });

  it('includes explicit commit type rules in reduce prompt and <= 4 traced cases in tests prompt', () => {
    const reduceMessages = buildCommitReduceMessages('- raised timeoutMs', '');
    const sys = reduceMessages[0]?.content ?? '';
    expect(sys).toContain('<= 72 characters');
    expect(sys).toContain('feat for new behaviour');
    expect(sys).toContain('fix for bug fixes');
    expect(sys).toContain('refactor for restructuring without behaviour change');
    expect(sys).toContain('perf for performance improvements');
    expect(sys).toContain('chore ONLY for tooling or maintenance');

    const testsBuilt = WORKFLOW_SPECS.tests.buildPrompt(
      inputFor('tests', { languageId: 'typescript', selection: 'export const f = () => 1;' }),
    );
    expect(testsBuilt.system).toContain('at most 4 boundary-focused');
    expect(testsBuilt.system).toContain('trailing comment tracing the computation');
  });

  it('post-processes fix using collision-free <edit_N> tags and rejects missing/incomplete tags', () => {
    const collisionSource = 'const tag = "<edit>x</edit>";';
    const tags = pickEditTags(collisionSource);
    expect(tags).toEqual({ sel: 'selection_1', edit: 'edit_1' });

    const fixInput = inputFor('fix', {
      formattedContext: collisionSource,
      selection: 'const x: number = "bad";',
      editTags: tags,
    });
    const built = WORKFLOW_SPECS.fix.buildPrompt(fixInput);
    expect(built.system).toContain('<edit_1>');
    expect(built.user).toContain('<selection_1>');

    const ok = WORKFLOW_SPECS.fix.postProcess(
      '```ts\n<edit_1>const x: string = "ok";</edit_1>\n```',
      fixInput,
    );
    expect(ok).toEqual({
      ok: true,
      text: 'const x: string = "ok";',
      normalized: true,
      metadata: { editTag: 'edit_1' },
    });

    const missing = WORKFLOW_SPECS.fix.postProcess('<edit_1>const x = 1;', fixInput);
    expect(missing.ok).toBe(false);
  });

  it('validates review, tests, name, explain, explain-error, and summarize post-processors', () => {
    const reviewPrompt = WORKFLOW_SPECS.review.buildPrompt(
      inputFor('review', {
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = a / 0;',
      }),
    );
    expect(reviewPrompt.user).toContain('L2+ const b = a / 0;');

    expect(
      WORKFLOW_SPECS.review.postProcess(
        '- `src/a.ts:2` [bug] Division by zero.',
        inputFor('review'),
      ).ok,
    ).toBe(true);
    expect(
      WORKFLOW_SPECS.review.postProcess(
        '- src/workflows/prompts.test.ts:42 [bug] Missing guard.',
        inputFor('review'),
      ).ok,
    ).toBe(true);
    expect(
      WORKFLOW_SPECS.review.postProcess('No issues found in staged changes.', inputFor('review'))
        .ok,
    ).toBe(true);
    expect(
      WORKFLOW_SPECS.review.postProcess('Looks pretty reasonable overall.', inputFor('review')).ok,
    ).toBe(false);
    expect(
      WORKFLOW_SPECS.review.postProcess('file:L14 [bug] Division by zero.', inputFor('review')).ok,
    ).toBe(false);
    expect(
      WORKFLOW_SPECS.review.postProcess(
        '- `src/a.ts:2` [bug] Division by zero.\nNo issues found in staged changes.',
        inputFor('review'),
      ),
    ).toEqual({
      ok: true,
      text: '- `src/a.ts:2` [bug] Division by zero.',
      normalized: true,
    });

    expect(
      WORKFLOW_SPECS.tests.postProcess(
        '```ts\nit("adds numbers", () => { expect(add(1, 2)).toBe(3); });\n```',
        inputFor('tests', { languageId: 'typescript' }),
      ),
    ).toEqual({
      ok: true,
      text: 'it("adds numbers", () => { expect(add(1, 2)).toBe(3); });',
      normalized: true,
    });
    expect(
      WORKFLOW_SPECS.tests.postProcess('You should test edge cases.', inputFor('tests')).ok,
    ).toBe(false);

    expect(
      WORKFLOW_SPECS.name.postProcess(
        '1. `retryLimit` — clear noun phrase\n2. `maxAttempts` — idiomatic cap',
        inputFor('name'),
      ).ok,
    ).toBe(true);
    expect(WORKFLOW_SPECS.name.postProcess('Try `retryLimit`.', inputFor('name')).ok).toBe(false);

    expect(WORKFLOW_SPECS.explain.postProcess('Summary.\n- Detail', inputFor('explain')).ok).toBe(
      true,
    );
    expect(WORKFLOW_SPECS.explain.postProcess('   ', inputFor('explain')).ok).toBe(false);

    expect(
      WORKFLOW_SPECS['explain-error'].postProcess(
        '**Cause**: null value',
        inputFor('explain-error'),
      ).ok,
    ).toBe(true);
    expect(WORKFLOW_SPECS['explain-error'].postProcess('', inputFor('explain-error')).ok).toBe(
      false,
    );

    expect(
      WORKFLOW_SPECS.summarize.postProcess('Parses URLs and formats ports.', inputFor('summarize'))
        .ok,
    ).toBe(true);
    expect(WORKFLOW_SPECS.summarize.postProcess('', inputFor('summarize')).ok).toBe(false);
  });
});
