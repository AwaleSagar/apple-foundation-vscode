import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { ContextItem, ContextSnapshot } from '../context/types';
import { type ContextMaterializer, type WorkflowClient, WorkflowRegistry } from './registry';

const TOKEN_OK = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
} as unknown as vscode.CancellationToken;

function makeSnapshot(overrides: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    capturedAt: 1,
    hasStagedDiff: false,
    hasUnstagedDiff: false,
    diagnosticCount: 0,
    items: [],
    warnings: [],
    ...overrides,
  };
}

function makeItem(overrides: Partial<ContextItem> & Pick<ContextItem, 'id' | 'kind'>): ContextItem {
  return {
    source: 'auto',
    label: overrides.kind,
    content: '',
    priority: 500,
    pinned: false,
    enabled: false,
    truncatable: true,
    estimatedTokens: 0,
    ...overrides,
  };
}

describe('WorkflowRegistry', () => {
  it('keeps disabled chips excluded in free-form chat and streams prose deltas', async () => {
    const seenPrompts: string[] = [];
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (messages, _limits, _token, onDelta) => {
        seenPrompts.push(messages.map((m) => m.content).join('\n'));
        onDelta('Hello ');
        onDelta('world');
      }),
    };
    const registry = new WorkflowRegistry(client);
    const snapshot = makeSnapshot({
      selectionText: 'const a = 1;',
      items: [
        makeItem({
          id: 'auto:selection',
          kind: 'selection',
          content: 'const a = 1;',
          priority: 900,
          enabled: true,
          estimatedTokens: 12,
        }),
        makeItem({
          id: 'auto:excerpt',
          kind: 'excerpt',
          content: 'SECRET_DISABLED_EXCERPT',
          priority: 650,
          enabled: false,
          estimatedTokens: 24,
        }),
      ],
    });

    const deltas: string[] = [];
    const result = await registry.run(
      {
        prompt: 'Explain this',
        snapshot,
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
        onDelta: (d) => deltas.push(d),
      },
      TOKEN_OK,
    );

    expect(deltas).toEqual(['Hello ', 'world']);
    expect(result.text).toBe('Hello world');
    expect(seenPrompts[0]).toContain('const a = 1;');
    expect(seenPrompts[0]).not.toContain('SECRET_DISABLED_EXCERPT');
    expect(result.totalMs).toBeGreaterThanOrEqual(0);
    expect(result.firstTokenMs).toBeGreaterThanOrEqual(0);
  });

  it('materializes lazy required items for workflows and auto-enables terminal on error when no diagnostics exist', async () => {
    const materializeChip = vi.fn(async (item: ContextItem) => ({
      ...item,
      content: 'line 1\nline 2',
      enabled: true,
      lazy: false,
      estimatedTokens: 13,
    }));
    const collector: ContextMaterializer = { materializeChip };
    let capturedUserPrompt = '';
    const client: WorkflowClient = {
      generate: vi.fn(async (messages, _limits, _token, onDelta) => {
        capturedUserPrompt = messages.at(-1)?.content ?? '';
        onDelta('**Cause**\nType error\n\n**Where to look**\nfoo.ts\n\n**Fix**\nFix it');
      }),
    };

    const registry = new WorkflowRegistry(client, { contextCollector: collector });
    const result = await registry.run(
      {
        workflowId: 'explain-error',
        snapshot: makeSnapshot({
          items: [
            makeItem({
              id: 'auto:terminal',
              kind: 'terminal',
              content: 'Error: ENOENT at line 1',
              priority: 360,
              enabled: false,
              estimatedTokens: 23,
              meta: {
                kind: 'terminal',
                terminalName: 'zsh',
                commandLine: 'node index.js',
                exitCode: 1,
                truncated: false,
              },
            }),
            makeItem({
              id: 'auto:excerpt',
              kind: 'excerpt',
              lazy: true,
              enabled: false,
            }),
          ],
        }),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
      },
      TOKEN_OK,
    );

    expect(result.workflowId).toBe('explain-error');
    expect(capturedUserPrompt).toContain('Error: ENOENT at line 1');
    expect(materializeChip).not.toHaveBeenCalled(); // excerpt not in explain-error requiredContextKinds
  });

  it('retries buffered workflow once on malformed output and throws on unrecoverable /fix failure', async () => {
    let calls = 0;
    const client: WorkflowClient = {
      generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
        calls += 1;
        if (calls === 1) {
          onDelta('Here is a commit message for your diff:');
        } else {
          onDelta('```text\nfix: increase timeout from 2000 to 5000\n```');
        }
      }),
    };
    const registry = new WorkflowRegistry(client);
    const deltas: string[] = [];

    const commitRes = await registry.run(
      {
        workflowId: 'commit',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content:
                'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-2000\n+5000',
              enabled: true,
              estimatedTokens: 60,
            }),
          ],
        }),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
        onDelta: (d) => deltas.push(d),
      },
      TOKEN_OK,
    );

    expect(calls).toBe(2);
    expect(deltas).toEqual([]); // commit is buffered before post-processing
    expect(commitRes.retried).toBe(true);
    expect(commitRes.text).toBe('fix: increase timeout from 2000 to 5000');

    // Now verify /fix throws if retry still lacks <edit>...</edit> tags.
    const badFixClient: WorkflowClient = {
      generate: vi.fn(async (_m, _l, _t, onDelta) => {
        onDelta('Just change line 1 to const x = 2;');
      }),
    };
    const badFixRegistry = new WorkflowRegistry(badFixClient);
    await expect(
      badFixRegistry.run(
        {
          workflowId: 'fix',
          prompt: 'Fix type error',
          snapshot: makeSnapshot({
            selectionText: 'const x: number = "a";',
            diagnosticCount: 1,
          }),
          deviceContext: { context: 4096, exact: false },
          limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
        },
        TOKEN_OK,
      ),
    ).rejects.toThrow(/Could not extract a valid code fix/);
  });

  it('runs map-reduce on large multi-file staged diff for commit and emits chunk progress', async () => {
    const fileSections = Array.from({ length: 4 }, (_, i) =>
      [
        `diff --git a/src/mod${i}.ts b/src/mod${i}.ts`,
        `--- a/src/mod${i}.ts`,
        `+++ b/src/mod${i}.ts`,
        '@@ -1,3 +1,4 @@',
        ' export function fn() {',
        `+  const val = ${i + 100}; // ${'padding '.repeat(25)}`,
        '   return val;',
        ' }',
      ].join('\n'),
    ).join('\n');

    let step = 0;
    const progressMessages: string[] = [];
    const client: WorkflowClient = {
      generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
        step += 1;
        if (step <= 4) {
          onDelta(`- updated mod${step - 1}`);
        } else {
          onDelta('feat: add padded module helpers');
        }
      }),
    };

    const registry = new WorkflowRegistry(client);
    const result = await registry.run(
      {
        workflowId: 'commit',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content: fileSections,
              enabled: true,
              estimatedTokens: Buffer.byteLength(fileSections, 'utf8'),
            }),
          ],
        }),
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
        onProgress: (msg) => progressMessages.push(msg),
      },
      TOKEN_OK,
    );

    expect(result.chunked).toBe(true);
    expect(result.chunkCount).toBeGreaterThan(1);
    expect(result.text).toBe('feat: add padded module helpers');
    expect(progressMessages.some((m) => /^Summarizing chunk 1 of \d+$/.test(m))).toBe(true);
    expect(progressMessages).toContain('Combining chunk summaries');
  });

  it('renders custom prompt entries and filters followUps by snapshot context', async () => {
    const seenUsers: string[] = [];
    const client: WorkflowClient = {
      generate: vi.fn(async (messages, _limits, _token, onDelta) => {
        seenUsers.push(messages.at(-1)?.content ?? '');
        onDelta('Done.');
      }),
    };
    const registry = new WorkflowRegistry(client);

    const customResult = await registry.run(
      {
        customEntry: {
          id: 'user:audit',
          name: 'audit',
          title: 'Security audit',
          description: 'Audit code',
          origin: 'user-setting',
          template: 'Audit {{selection}} for {{input}}',
          outputFormat: 'markdown',
          contextKinds: ['selection'],
        },
        prompt: 'XSS',
        snapshot: makeSnapshot({
          selectionText: 'el.innerHTML = x;',
          items: [
            makeItem({
              id: 'auto:selection',
              kind: 'selection',
              content: 'el.innerHTML = x;',
              enabled: false,
              estimatedTokens: 17,
            }),
          ],
        }),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
      },
      TOKEN_OK,
    );

    expect(customResult.customPromptId).toBe('user:audit');
    expect(seenUsers[0]).toContain('Audit el.innerHTML = x; for XSS');

    // Follow-ups when no selection is present exclude has-selection actions.
    const explainResult = await registry.run(
      {
        workflowId: 'explain',
        prompt: 'What is RAII?',
        snapshot: makeSnapshot(),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
      },
      TOKEN_OK,
    );
    expect(explainResult.followUps).toEqual([]);
  });

  it('runs summarize map-reduce using outline symbols, review map-reduce, validation errors, and listSlashCommands', async () => {
    const longFile = [
      'export function alpha() {',
      `  const a = "${'alpha '.repeat(25)}";`,
      '  return a;',
      '}',
      '',
      'export function beta() {',
      `  const b = "${'beta '.repeat(25)}";`,
      '  return b;',
      '}',
    ].join('\n');

    const seenMessages: string[] = [];
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (messages, _limits, _token, onDelta) => {
        const userMsg = messages.at(-1)?.content ?? '';
        seenMessages.push(userMsg);
        if (userMsg.includes('Section summaries')) {
          onDelta('Summarizes alpha and beta.\n\n**Key symbols**\n- `alpha`\n- `beta`');
        } else if (userMsg.includes('Chunk findings:')) {
          onDelta('- `src/x.ts:3` [risk] Possible overflow.');
        } else if (userMsg.includes('Diff chunk')) {
          onDelta('- `src/x.ts:3` [risk] Possible overflow.');
        } else {
          onDelta('- handles part');
        }
      }),
    };

    const fakePromptLibrary = {
      entries: [
        {
          id: 'workspace:sec',
          name: 'sec',
          title: 'Security',
          description: 'Check security',
          origin: 'workspace-file' as const,
          template: 'Audit {{selection}}',
          outputFormat: 'markdown' as const,
        },
      ],
      getEntry: (id: string) =>
        id === 'sec'
          ? {
              id: 'workspace:sec',
              name: 'sec',
              title: 'Security',
              description: 'Check security',
              origin: 'workspace-file' as const,
              template: 'Audit {{selection}}',
              outputFormat: 'markdown' as const,
            }
          : undefined,
    };

    const registry = new WorkflowRegistry(client, {
      promptLibrary: fakePromptLibrary as never,
    });

    const commands = registry.listSlashCommands();
    expect(commands.filter((c) => c.source === 'builtin')).toHaveLength(9);
    expect(commands.find((c) => c.id === 'workspace:sec')?.command).toBe('sec');

    const summarizeResult = await registry.run(
      {
        workflowId: 'summarize',
        snapshot: makeSnapshot({
          fileName: 'pair.ts',
          languageId: 'typescript',
          items: [
            makeItem({
              id: 'auto:file',
              kind: 'file',
              content: longFile,
              enabled: true,
              estimatedTokens: Buffer.byteLength(longFile, 'utf8'),
            }),
            makeItem({
              id: 'auto:outline',
              kind: 'outline',
              content: 'function alpha (L1-L4)\nfunction beta (L6-L9)',
              enabled: true,
              estimatedTokens: 45,
            }),
          ],
        }),
        deviceContext: { context: 600, exact: false },
        limits: { maxContextTokens: 600, maxOutputTokens: 128 },
      },
      TOKEN_OK,
    );
    expect(summarizeResult.chunked).toBe(true);
    expect(summarizeResult.text).toContain('`alpha`');

    // Review map-reduce annotates chunks with line numbers.
    const bigDiff = Array.from({ length: 3 }, (_, idx) =>
      [
        `diff --git a/src/x${idx}.ts b/src/x${idx}.ts`,
        `--- a/src/x${idx}.ts`,
        `+++ b/src/x${idx}.ts`,
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        `+const b = "${'review '.repeat(30)}";`,
      ].join('\n'),
    ).join('\n');
    const reviewResult = await registry.run(
      {
        workflowId: 'review',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content: bigDiff,
              enabled: true,
              estimatedTokens: Buffer.byteLength(bigDiff, 'utf8'),
            }),
          ],
        }),
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
      },
      TOKEN_OK,
    );
    expect(reviewResult.chunked).toBe(true);
    expect(seenMessages.some((m) => m.includes('L2+ const b ='))).toBe(true);

    // Pre-condition validation errors.
    await expect(
      registry.run(
        {
          workflowId: 'commit',
          snapshot: makeSnapshot(),
          deviceContext: { context: 4096, exact: false },
          limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
        },
        TOKEN_OK,
      ),
    ).rejects.toThrow(/No staged changes/);

    await expect(
      registry.run(
        {
          workflowId: 'explain',
          snapshot: makeSnapshot(),
          deviceContext: { context: 4096, exact: false },
          limits: { maxContextTokens: 4096, maxOutputTokens: 512 },
        },
        TOKEN_OK,
      ),
    ).rejects.toThrow(/Select code in an editor first/);
  });

  it('does not double-count selection in packContext budget and does not leak disabled selection', async () => {
    const selectionText = 'const x = 1;\n'.repeat(18);
    let capturedUser = '';
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (messages, _limits, _token, onDelta) => {
        capturedUser = messages.at(-1)?.content ?? '';
        onDelta('Explanation.');
      }),
    };
    const registry = new WorkflowRegistry(client);

    // Budget can fit selection once (~234 bytes) + fixed prompt + rules, NOT twice (~468 bytes).
    const res = await registry.run(
      {
        workflowId: 'explain',
        prompt: 'Explain',
        snapshot: makeSnapshot({
          selectionText,
          items: [
            makeItem({
              id: 'auto:selection',
              kind: 'selection',
              content: selectionText,
              priority: 900,
              enabled: true,
              estimatedTokens: Buffer.byteLength(selectionText, 'utf8'),
            }),
          ],
        }),
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
      },
      TOKEN_OK,
    );

    expect(res.packed.included.find((p) => p.item.kind === 'selection')?.truncated).toBe(false);
    expect(res.packed.budget.overflow).toBe(false);
    expect(capturedUser).toContain('const x = 1;');

    // When the user disables auto:selection chip in free-form chat, snapshot.selectionText must not leak.
    const disabledRes = await registry.run(
      {
        prompt: 'What is a closure?',
        snapshot: makeSnapshot({
          selectionText: 'SECRET_DISABLED_SELECTION',
          items: [
            makeItem({
              id: 'auto:selection',
              kind: 'selection',
              content: 'SECRET_DISABLED_SELECTION',
              priority: 900,
              enabled: false,
              estimatedTokens: 25,
            }),
          ],
        }),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 256 },
      },
      TOKEN_OK,
    );

    expect(disabledRes.packed.included).toHaveLength(0);
    expect(capturedUser).not.toContain('SECRET_DISABLED_SELECTION');
  });

  it('retries >72-char commit subjects and deterministically shortens when retry still exceeds 72 chars', async () => {
    const tooLongFirst =
      'feat: add retry budget tracking, expose helper status, and update default limits across modules';
    const tooLongSecond =
      'feat: add retry budget tracking: expose helper status, and preserve existing configuration defaults';

    // Single-shot: retry still > 72 -> deterministic clause-boundary shortening.
    let singleCalls = 0;
    const singleClient: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (_m, _l, _t, onDelta) => {
        singleCalls += 1;
        onDelta(singleCalls === 1 ? tooLongFirst : tooLongSecond);
      }),
    };
    const singleRegistry = new WorkflowRegistry(singleClient);
    const singleRes = await singleRegistry.run(
      {
        workflowId: 'commit',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-1\n+2',
              enabled: true,
              estimatedTokens: 60,
            }),
          ],
        }),
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 256 },
      },
      TOKEN_OK,
    );
    expect(singleCalls).toBe(2);
    expect(singleRes.retried).toBe(true);
    expect(singleRes.text.length).toBeLessThanOrEqual(72);
    expect(singleRes.text).toBe('feat: add retry budget tracking: expose helper status');

    // Map-reduce: reduce > 72 -> retry still > 72 -> deterministic clause-boundary shortening.
    const bigDiff = Array.from({ length: 3 }, (_, i) =>
      [
        `diff --git a/src/m${i}.ts b/src/m${i}.ts`,
        `--- a/src/m${i}.ts`,
        `+++ b/src/m${i}.ts`,
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        `+const v${i} = ${i}; // ${'long padding '.repeat(25)}`,
      ].join('\n'),
    ).join('\n');

    let mrCalls = 0;
    const mrClient: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (messages, _l, _t, onDelta) => {
        mrCalls += 1;
        const last = messages.at(-1)?.content ?? '';
        if (last.includes('Diff chunk')) {
          onDelta('- update module constant');
        } else {
          onDelta(tooLongSecond);
        }
      }),
    };
    const mrRegistry = new WorkflowRegistry(mrClient);
    const mrRes = await mrRegistry.run(
      {
        workflowId: 'commit',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content: bigDiff,
              enabled: true,
              estimatedTokens: Buffer.byteLength(bigDiff, 'utf8'),
            }),
          ],
        }),
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
      },
      TOKEN_OK,
    );
    expect(mrCalls).toBeGreaterThanOrEqual(5); // 3 map chunks + reduce + retry
    expect(mrRes.chunked).toBe(true);
    expect(mrRes.retried).toBe(true);
    expect(mrRes.text.length).toBeLessThanOrEqual(72);
    expect(mrRes.text).toBe('feat: add retry budget tracking: expose helper status');
  });

  it('reports exact 8 of 10 chunk coverage for a 10-chunk review without claiming full review or history trimming', async () => {
    const tenFileDiff = Array.from({ length: 10 }, (_, idx) =>
      [
        `diff --git a/src/f${idx}.ts b/src/f${idx}.ts`,
        `--- a/src/f${idx}.ts`,
        `+++ b/src/f${idx}.ts`,
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        `+const v${idx} = "${'payload '.repeat(14)}";`,
      ].join('\n'),
    ).join('\n');

    const onTrimmed = vi.fn();
    let reduceSystem = '';
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (messages, _limits, _token, onDelta) => {
        const userMsg = messages.at(-1)?.content ?? '';
        if (userMsg.includes('Chunk findings:')) {
          reduceSystem = messages[0]?.content ?? '';
          // Simulate a model overclaiming full review despite partial input.
          onDelta('No issues found in staged changes.');
        } else {
          onDelta('No issues in this chunk.');
        }
      }),
    };

    const registry = new WorkflowRegistry(client);
    const result = await registry.run(
      {
        workflowId: 'review',
        snapshot: makeSnapshot({
          hasStagedDiff: true,
          items: [
            makeItem({
              id: 'auto:stagedDiff',
              kind: 'stagedDiff',
              content: tenFileDiff,
              enabled: true,
              estimatedTokens: Buffer.byteLength(tenFileDiff, 'utf8'),
            }),
          ],
        }),
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
        onTrimmed,
      },
      TOKEN_OK,
    );

    expect(result.chunked).toBe(true);
    expect(result.chunkCount).toBe(8);
    expect(result.availableChunkCount).toBe(10);
    expect(result.omittedChunkCount).toBe(2);
    expect(result.trimmed).toBe(false);
    expect(onTrimmed).not.toHaveBeenCalled();

    expect(result.coverage?.historyTrimmed).toBe(false);
    expect(result.coverage?.partial).toBe(true);
    expect(result.coverage?.truncatedFiles).toEqual([]);
    expect(result.coverage?.chunks?.processed).toBe(8);
    expect(result.coverage?.chunks?.available).toBe(10);
    expect(result.coverage?.chunks?.omitted).toBe(2);
    expect(result.coverage?.chunks?.complete).toBe(false);
    expect(result.coverage?.chunks?.omittedLabels).toEqual(['src/f8.ts', 'src/f9.ts']);
    expect(result.coverage?.chunks?.omittedChunks.map((c) => c.index)).toEqual([8, 9]);

    const chunkNotice = result.notices?.find((n) => n.kind === 'chunks-omitted');
    expect(chunkNotice).toBeDefined();
    expect(chunkNotice?.severity).toBe('warning');
    expect(chunkNotice?.message).toContain('8 of 10');
    expect(chunkNotice?.message).toContain('src/f8.ts');
    expect(chunkNotice?.message).toContain('src/f9.ts');
    expect(result.notices?.some((n) => n.kind === 'history-trimmed')).toBe(false);

    // Must not claim a full review either in prompt instruction or final output.
    expect(reduceSystem).toContain('8 of 10');
    expect(result.text).not.toBe('No issues found in staged changes.');
    expect(result.text).toContain('8 of 10');
  });

  it('reports 33 KiB file truncation separately from chunk omission and history trimming', async () => {
    const truncatedContent = `${'const line = 1;\n'.repeat(2048)}\n[… truncated at 32 KiB …]`;
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (_messages, _limits, _token, onDelta) => {
        onDelta('Summary of large file.\n\n**Key symbols**\n- `line`');
      }),
    };

    const registry = new WorkflowRegistry(client);
    const result = await registry.run(
      {
        workflowId: 'summarize',
        snapshot: makeSnapshot({
          fileName: 'large.ts',
          filePath: 'src/large.ts',
          languageId: 'typescript',
          items: [
            makeItem({
              id: 'auto:file',
              kind: 'file',
              label: 'large.ts',
              filePath: 'src/large.ts',
              detail: 'src/large.ts (truncated)',
              content: truncatedContent,
              enabled: true,
              estimatedTokens: Buffer.byteLength(truncatedContent, 'utf8'),
              meta: {
                kind: 'file',
                truncated: true,
                originalBytes: 33 * 1024,
                includedBytes: 32 * 1024,
                limitBytes: 32 * 1024,
                fileName: 'large.ts',
              },
            }),
          ],
        }),
        deviceContext: { context: 65536, exact: false },
        limits: { maxContextTokens: 65536, maxOutputTokens: 256 },
      },
      TOKEN_OK,
    );

    expect(result.trimmed).toBe(false);
    expect(result.coverage?.historyTrimmed).toBe(false);
    expect(result.coverage?.partial).toBe(true);
    expect(result.coverage?.truncatedFiles).toEqual([
      {
        fileName: 'large.ts',
        filePath: 'src/large.ts',
        originalBytes: 33 * 1024,
        includedBytes: 32 * 1024,
        limitBytes: 32 * 1024,
      },
    ]);

    const fileNotice = result.notices?.find((n) => n.kind === 'file-truncated');
    expect(fileNotice).toBeDefined();
    expect(fileNotice?.severity).toBe('warning');
    expect(fileNotice?.message).toContain('src/large.ts');
    expect(fileNotice?.message).toContain('33 KiB');
    expect(fileNotice?.message).toContain('32 KiB');
    expect(result.notices?.some((n) => n.kind === 'history-trimmed')).toBe(false);
    expect(result.notices?.some((n) => n.kind === 'chunks-omitted')).toBe(false);
  });

  it('keeps history trimming distinct from chunk omissions and file truncation', async () => {
    const client: WorkflowClient = {
      generate: vi.fn<WorkflowClient['generate']>(async (_messages, _limits, _token, onDelta) => {
        onDelta('Short answer.');
      }),
    };

    const registry = new WorkflowRegistry(client);
    const longHistory = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${idx}: ${'history text '.repeat(40)}`,
    }));

    const result = await registry.run(
      {
        prompt: 'Follow-up question',
        snapshot: makeSnapshot(),
        history: longHistory,
        deviceContext: { context: 768, exact: false },
        limits: { maxContextTokens: 768, maxOutputTokens: 128 },
      },
      TOKEN_OK,
    );

    expect(result.trimmed).toBe(true);
    expect(result.coverage?.historyTrimmed).toBe(true);
    expect(result.coverage?.partial).toBe(false);
    expect(result.coverage?.truncatedFiles).toEqual([]);
    expect(result.coverage?.chunks).toBeUndefined();
    expect(result.notices).toEqual([
      {
        kind: 'history-trimmed',
        severity: 'info',
        message: 'Earlier conversation turns were trimmed to fit the context window.',
      },
    ]);
  });
});
