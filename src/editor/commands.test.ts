import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { ContextSnapshot } from '../context';
import { proposalScheme } from '../inline/proposal';
import type { WorkflowResult } from '../workflows';
import {
  commentPrefixForLanguage,
  type EditorIntegrationsDependencies,
  prependTestDraftHeader,
  registerEditorIntegrations,
  TEST_DRAFT_HEADER_TEXT,
} from './commands';

type CommandHandler = (...args: unknown[]) => unknown;

function makeDoc(options: {
  path?: string;
  scheme?: string;
  languageId?: string;
  lines?: string[];
  eol?: vscode.EndOfLine;
}) {
  const lines = options.lines ?? ['const x: number = "bad";', 'export { x };'];
  const eolChar = options.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const fullText = lines.join(eolChar);
  const uri = vscode.Uri.from({
    scheme: options.scheme ?? 'file',
    path: options.path ?? '/workspace/app.ts',
  });
  return {
    uri,
    fileName: uri.path,
    languageId: options.languageId ?? 'typescript',
    version: 1,
    isClosed: false,
    eol: options.eol ?? vscode.EndOfLine.LF,
    lineCount: lines.length,
    lineAt: (index: number) => ({
      text: lines[index] ?? '',
      range: new vscode.Range(index, 0, index, (lines[index] ?? '').length),
    }),
    getText: (range?: vscode.Range) => {
      if (!range) return fullText;
      return lines.slice(range.start.line, range.end.line + 1).join(eolChar);
    },
  } as unknown as vscode.TextDocument;
}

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

describe('registerEditorIntegrations', () => {
  const handlers = new Map<string, CommandHandler>();
  const infoMessages: string[] = [];
  const warningMessages: string[] = [];
  let disposable: vscode.Disposable | undefined;

  beforeEach(() => {
    handlers.clear();
    infoMessages.length = 0;
    warningMessages.length = 0;

    vi.spyOn(vscode.commands, 'registerCommand').mockImplementation((id, handler) => {
      handlers.set(id, handler as CommandHandler);
      return new vscode.Disposable(() => {
        handlers.delete(id);
      });
    });
    vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    vi.spyOn(vscode.window, 'showInformationMessage').mockImplementation(async (msg: string) => {
      infoMessages.push(msg);
      return undefined;
    });
    vi.spyOn(vscode.window, 'showWarningMessage').mockImplementation(async (msg: string) => {
      warningMessages.push(msg);
      return undefined;
    });
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
    (vscode.window as { activeTerminal: unknown }).activeTerminal = undefined;
    (vscode.window as { visibleTextEditors: readonly vscode.TextEditor[] }).visibleTextEditors = [];
  });

  afterEach(() => {
    disposable?.dispose();
    disposable = undefined;
    vi.restoreAllMocks();
  });

  function setupDeps(overrides: Partial<EditorIntegrationsDependencies> = {}) {
    const termEmitter = new vscode.EventEmitter<void>();
    const deps: EditorIntegrationsDependencies = {
      client: {
        status: vi.fn().mockResolvedValue({ context: 4096, exact: true }),
      },
      chat: {
        run: vi.fn().mockResolvedValue('ok'),
        focus: vi.fn().mockResolvedValue(undefined),
        pinContext: vi.fn().mockResolvedValue(undefined),
        clearAllHistory: vi.fn().mockResolvedValue(undefined),
      },
      workflows: {
        run: vi.fn().mockResolvedValue({
          workflowId: 'fix',
          label: 'Fix',
          text: 'const x = 1;',
          rawText: '<edit>const x = 1;</edit>',
          outputFormat: 'code',
          delivery: 'proposal',
          chunked: false,
          chunkCount: 1,
          retried: false,
          trimmed: false,
          totalMs: 12,
          packed: {
            included: [],
            dropped: [],
            history: [],
            historyTrimmed: false,
            formattedContext: '',
            budget: {
              totalWindow: 4096,
              inputBudget: 3072,
              reservedOutput: 1024,
              systemTokens: 10,
              promptTokens: 10,
              historyTokens: 0,
              contextTokens: 0,
              usedInputTokens: 20,
              remainingInputTokens: 3052,
              exact: true,
              overflow: false,
            },
          },
          followUps: [],
        } satisfies WorkflowResult),
        listSlashCommands: vi.fn().mockReturnValue([
          {
            id: 'fix',
            command: 'fix',
            title: 'Fix diagnostic',
            description: 'Propose a fix',
            source: 'builtin',
          },
          {
            id: 'tests',
            command: 'tests',
            title: 'Generate unit tests',
            description: 'Write tests',
            source: 'builtin',
          },
          {
            id: 'workspace:audit',
            command: 'audit',
            title: 'Security audit',
            description: 'Audit code',
            source: 'workspace-file',
          },
        ]),
      },
      contextCollector: {
        collect: vi.fn().mockResolvedValue(makeSnapshot()),
      },
      proposalReview: {
        generate: vi.fn(async (_target, _label, fn) => {
          const cts = new vscode.CancellationTokenSource();
          await fn({ context: 4096, exact: true }, cts.token);
          cts.dispose();
          return vscode.Uri.from({ scheme: proposalScheme, path: '/1/app.ts' });
        }),
      },
      promptLibrary: {
        workspacePromptsBlockedByTrust: false,
      },
      terminalObserver: {
        onDidChange: termEmitter.event,
        getSnapshot: vi.fn().mockReturnValue(undefined),
        getLatestSnapshot: vi.fn().mockReturnValue(undefined),
      },
      ...overrides,
    };
    disposable = registerEditorIntegrations(deps);
    return deps;
  }

  it('registers all 10 commands and proposes a CRLF-preserving diagnostic fix', async () => {
    const doc = makeDoc({
      lines: ['const a = 1;', 'const b: number = "oops";', 'export { a, b };'],
      eol: vscode.EndOfLine.CRLF,
    });
    const diag = new vscode.Diagnostic(
      new vscode.Range(1, 18, 1, 24),
      'Type string is not assignable to type number',
      vscode.DiagnosticSeverity.Error,
    );
    diag.source = 'ts';

    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
      document: doc,
      selection: new vscode.Selection(1, 18, 1, 18),
    };

    const generateSpy = vi.fn(async (_target, _label, fn) => {
      const cts = new vscode.CancellationTokenSource();
      const output = await fn({ context: 4096, exact: true }, cts.token);
      cts.dispose();
      return output;
    });

    const deps = setupDeps({
      proposalReview: { generate: generateSpy },
      workflows: {
        run: vi.fn().mockResolvedValue({
          text: 'const a = 1;\nconst b: number = 0;\nexport { a, b };',
        } as WorkflowResult),
        listSlashCommands: vi.fn().mockReturnValue([]),
      },
    });

    for (const id of [
      'appleFoundation.fixDiagnostic',
      'appleFoundation.explainError',
      'appleFoundation.reviewStaged',
      'appleFoundation.generateTests',
      'appleFoundation.suggestNames',
      'appleFoundation.summarizeFile',
      'appleFoundation.explainTerminalOutput',
      'appleFoundation.runPrompt',
      'appleFoundation.pinContext',
      'appleFoundation.clearHistory',
    ]) {
      expect(handlers.has(id)).toBe(true);
    }

    const fixed = await handlers.get('appleFoundation.fixDiagnostic')?.(doc.uri, diag);
    expect(fixed).toBe('const a = 1;\r\nconst b: number = 0;\r\nexport { a, b };');
    expect(deps.contextCollector.collect).toHaveBeenCalledWith(
      expect.objectContaining({ enabledKinds: ['diagnostics', 'excerpt', 'outline'] }),
    );
    expect(deps.workflows.run).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'fix',
        prompt: 'app.ts:2:19 error: [ts] Type string is not assignable to type number',
      }),
      expect.anything(),
    );
  });

  it('refuses fixDiagnostic on read-only filesystems', async () => {
    vi.spyOn(vscode.workspace.fs, 'isWritableFileSystem').mockReturnValue(false);
    const doc = makeDoc({ scheme: 'readonly', path: '/virtual/ro.ts' });
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
      document: doc,
      selection: new vscode.Selection(0, 0, 0, 0),
    };
    const deps = setupDeps();
    await handlers.get('appleFoundation.fixDiagnostic')?.();
    expect(deps.proposalReview.generate).not.toHaveBeenCalled();
    expect(infoMessages).toContain('Cannot propose fixes in a read-only document.');
  });

  it('resolves explainError in priority order: diagnostic -> failed terminal -> selection -> InputBox', async () => {
    const doc = makeDoc({ lines: ['throw new Error("boom");'] });
    const diag = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 5),
      'Syntax error',
      vscode.DiagnosticSeverity.Error,
    );
    const getDiags = vi
      .spyOn(vscode.languages, 'getDiagnostics')
      .mockImplementation((() => [diag]) as unknown as typeof vscode.languages.getDiagnostics);
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
      document: doc,
      selection: new vscode.Selection(0, 0, 0, 5),
    };

    const getLatestSnapshot = vi.fn().mockReturnValue({
      terminalId: 't1',
      terminalName: 'zsh',
      commandLine: 'vitest run',
      output: 'FAIL test.ts',
      exitCode: 1,
      running: false,
      truncated: false,
      updatedAt: 100,
    });
    const deps = setupDeps({
      terminalObserver: {
        onDidChange: new vscode.EventEmitter<void>().event,
        getSnapshot: vi.fn().mockReturnValue(undefined),
        getLatestSnapshot,
      },
    });

    await handlers.get('appleFoundation.explainError')?.();
    expect(deps.chat.run).toHaveBeenLastCalledWith(
      'explain-error',
      'app.ts:1:1 error: Syntax error',
    );

    getDiags.mockImplementation((() => []) as unknown as typeof vscode.languages.getDiagnostics);
    await handlers.get('appleFoundation.explainError')?.();
    expect(deps.chat.run).toHaveBeenLastCalledWith(
      'explain-error',
      'Explain why `vitest run` exited with code 1.',
    );

    getLatestSnapshot.mockReturnValue(undefined);
    await handlers.get('appleFoundation.explainError')?.();
    expect(deps.chat.run).toHaveBeenLastCalledWith('explain-error', '');

    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(
      'TypeError: undefined is not a function',
    );
    await handlers.get('appleFoundation.explainError')?.();
    expect(deps.chat.run).toHaveBeenLastCalledWith(
      'explain-error',
      'TypeError: undefined is not a function',
    );
  });

  it('opens generated unit tests in an untitled editor matching source language', async () => {
    const doc = makeDoc({ languageId: 'python', path: '/workspace/calc.py' });
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
      document: doc,
      selection: new vscode.Selection(0, 0, 0, 0),
    };
    const createdDoc = makeDoc({ languageId: 'python', path: 'Untitled-1' });
    const openSpy = vi.spyOn(vscode.workspace, 'openTextDocument').mockResolvedValue(createdDoc);
    const showSpy = vi
      .spyOn(vscode.window, 'showTextDocument')
      .mockResolvedValue({} as vscode.TextEditor);

    const deps = setupDeps({
      workflows: {
        run: vi.fn().mockResolvedValue({
          text: 'def test_add():\n    assert 1 + 1 == 2',
        } as WorkflowResult),
        listSlashCommands: vi.fn().mockReturnValue([]),
      },
    });

    const result = await handlers.get('appleFoundation.generateTests')?.();
    expect(result).toBe(createdDoc);
    expect(deps.workflows.run).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: 'tests' }),
      expect.anything(),
    );
    expect(openSpy).toHaveBeenCalledWith({
      language: 'python',
      content: `# ${TEST_DRAFT_HEADER_TEXT}\ndef test_add():\n    assert 1 + 1 == 2`,
    });
    expect(showSpy).toHaveBeenCalledWith(createdDoc, { preview: false });
  });

  it('handles explainTerminalOutput with captured output or offers Open Local Chat when empty', async () => {
    const deps = setupDeps();
    vi.spyOn(vscode.window, 'showInformationMessage').mockImplementation((async (msg: string) => {
      infoMessages.push(msg);
      return 'Open Local Chat';
    }) as unknown as typeof vscode.window.showInformationMessage);

    await handlers.get('appleFoundation.explainTerminalOutput')?.();
    expect(infoMessages[0]).toContain('shell integration');
    expect(deps.chat.focus).toHaveBeenCalledTimes(1);

    const snap = {
      terminalId: 't1',
      terminalName: 'zsh',
      commandLine: 'swift build',
      output: 'error: cannot find type Foo',
      exitCode: 1,
      running: false,
      truncated: false,
      updatedAt: 200,
    };
    (deps.terminalObserver.getSnapshot as ReturnType<typeof vi.fn>).mockImplementation((t) =>
      t === undefined ? snap : undefined,
    );
    const otherTerminal = { name: 'bash' } as vscode.Terminal;
    // Active terminal matches when no specific terminal passed:
    await handlers.get('appleFoundation.explainTerminalOutput')?.();
    expect(deps.chat.run).toHaveBeenLastCalledWith(
      'explain-error',
      'Explain the terminal output from `swift build` (exit 1).',
    );

    // Explicit non-active terminal includes fenced terminal output directly:
    const explicitSnap = {
      ...snap,
      terminalId: 't2',
      commandLine: 'pytest',
      output: 'AssertionError: 1 != 2',
    };
    (deps.terminalObserver.getSnapshot as ReturnType<typeof vi.fn>).mockImplementation((t) =>
      t === otherTerminal ? explicitSnap : snap,
    );
    await handlers.get('appleFoundation.explainTerminalOutput')?.(otherTerminal);
    expect((deps.chat.run as ReturnType<typeof vi.fn>).mock.lastCall?.[1]).toContain(
      'AssertionError: 1 != 2',
    );

    // Active terminal with exitCode === 0 also includes fenced output so editor diagnostics cannot suppress it:
    const zeroExitSnap = {
      ...snap,
      commandLine: 'node script.js',
      output: 'Warning: unhandled promise rejection',
      exitCode: 0,
    };
    (deps.terminalObserver.getSnapshot as ReturnType<typeof vi.fn>).mockReturnValue(zeroExitSnap);
    await handlers.get('appleFoundation.explainTerminalOutput')?.();
    expect((deps.chat.run as ReturnType<typeof vi.fn>).mock.lastCall?.[1]).toContain(
      'Warning: unhandled promise rejection',
    );
  });

  it('excludes unrelated file items when fixDiagnostic targets a non-active document', async () => {
    const otherDoc = makeDoc({ path: '/workspace/other.ts', lines: ['const x = 1;'] });
    const targetDoc = makeDoc({ path: '/workspace/target.ts', lines: ['const y: number = "a";'] });
    vi.spyOn(vscode.workspace, 'openTextDocument').mockResolvedValue(targetDoc);
    const diag = new vscode.Diagnostic(
      new vscode.Range(0, 18, 0, 21),
      'Type error',
      vscode.DiagnosticSeverity.Error,
    );

    const deps = setupDeps({
      contextCollector: {
        collect: vi.fn().mockResolvedValue(
          makeSnapshot({
            items: [
              {
                id: 'auto:excerpt',
                kind: 'excerpt',
                source: 'auto',
                label: 'Cursor excerpt',
                content: 'other file',
                uri: otherDoc.uri.toString(),
                priority: 650,
                pinned: false,
                enabled: true,
                truncatable: true,
                estimatedTokens: 10,
              },
              {
                id: 'pin:stagedDiff',
                kind: 'stagedDiff',
                source: 'pinned',
                label: 'Staged diff',
                content: 'diff --git a/target.ts b/target.ts',
                priority: 1000,
                pinned: true,
                enabled: true,
                truncatable: true,
                estimatedTokens: 10,
              },
            ],
          }),
        ),
      },
    });

    await handlers.get('appleFoundation.fixDiagnostic')?.(targetDoc.uri, diag);
    const runArg = (deps.workflows.run as ReturnType<typeof vi.fn>).mock.lastCall?.[0] as {
      snapshot: ContextSnapshot;
      extraItems: unknown[];
    };
    expect(runArg.snapshot.items.some((i) => i.id === 'auto:excerpt')).toBe(false);
    expect(runArg.snapshot.items.some((i) => i.id === 'pin:stagedDiff')).toBe(true);
    expect(runArg.snapshot.items.some((i) => i.id === 'auto:selection')).toBe(true);
    expect(runArg.extraItems).toHaveLength(1);
  });

  it('delegates reviewStaged, suggestNames, summarizeFile, pinContext, runPrompt, and clearHistory', async () => {
    const doc = makeDoc({});
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
      document: doc,
      selection: new vscode.Selection(0, 0, 0, 5),
    };
    const deps = setupDeps();

    const scm = { rootUri: vscode.Uri.file('/workspace') };
    await handlers.get('appleFoundation.reviewStaged')?.(scm);
    expect(deps.chat.run).toHaveBeenCalledWith('review', '', scm);

    await handlers.get('appleFoundation.suggestNames')?.();
    expect(deps.chat.run).toHaveBeenCalledWith('name');

    await handlers.get('appleFoundation.summarizeFile')?.();
    expect(deps.chat.run).toHaveBeenCalledWith('summarize');

    await handlers.get('appleFoundation.pinContext')?.('file');
    expect(deps.chat.pinContext).toHaveBeenCalledWith('file');

    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce({
      label: '/audit',
      slash: {
        id: 'workspace:audit',
        command: 'audit',
        title: 'Security audit',
        description: 'Audit code',
        source: 'workspace-file',
      },
    } as unknown as vscode.QuickPickItem);
    await handlers.get('appleFoundation.runPrompt')?.();
    expect(deps.chat.run).toHaveBeenCalledWith('workspace:audit');

    // clearHistory cancels when modal warning is dismissed:
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValueOnce(undefined);
    expect(await handlers.get('appleFoundation.clearHistory')?.()).toBe(false);
    expect(deps.chat.clearAllHistory).not.toHaveBeenCalled();

    // clearHistory clears when confirmed:
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValueOnce(
      'Clear History' as unknown as vscode.MessageItem,
    );
    expect(await handlers.get('appleFoundation.clearHistory')?.()).toBe(true);
    expect(deps.chat.clearAllHistory).toHaveBeenCalledTimes(1);

    // clearHistory skips prompt when invoked with { confirm: false }:
    expect(await handlers.get('appleFoundation.clearHistory')?.({ confirm: false })).toBe(true);
    expect(deps.chat.clearAllHistory).toHaveBeenCalledTimes(2);
  });
});

describe('prependTestDraftHeader', () => {
  it('picks the target language comment prefix and avoids duplicating existing headers', () => {
    expect(commentPrefixForLanguage('typescript')).toBe('//');
    expect(commentPrefixForLanguage('swift')).toBe('//');
    expect(commentPrefixForLanguage('python')).toBe('#');
    expect(commentPrefixForLanguage('ruby')).toBe('#');
    expect(commentPrefixForLanguage('shellscript')).toBe('#');
    expect(commentPrefixForLanguage('lua')).toBe('--');
    expect(commentPrefixForLanguage('sql')).toBe('--');
    expect(commentPrefixForLanguage('haskell')).toBe('--');

    const tsDraft = prependTestDraftHeader('test("a", () => {});', 'typescript');
    expect(tsDraft).toBe(`// ${TEST_DRAFT_HEADER_TEXT}\ntest("a", () => {});`);
    expect(prependTestDraftHeader(tsDraft, 'typescript')).toBe(tsDraft);

    const luaDraft = prependTestDraftHeader('assert(true)', 'lua');
    expect(luaDraft).toBe(`-- ${TEST_DRAFT_HEADER_TEXT}\nassert(true)`);

    const shebangDraft = prependTestDraftHeader(
      '#!/usr/bin/env python3\ndef test_ok(): pass',
      'python',
    );
    expect(shebangDraft).toBe(
      `#!/usr/bin/env python3\n# ${TEST_DRAFT_HEADER_TEXT}\ndef test_ok(): pass`,
    );
  });
});
