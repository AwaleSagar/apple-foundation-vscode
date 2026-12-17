import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { ContextCollector, MAX_FILE_BYTES } from './collectors';
import {
  getRepoChangeSummary,
  getStagedDiff,
  getUnstagedDiff,
  onDidChangeGitState,
  tryGetGitDiff,
} from './git';
import { MAX_PINNED_FILE_BYTES, MAX_PINS_BYTES_PER_CONVERSATION, PinnedContextStore } from './pins';
import { TerminalObserver } from './terminal';

interface MutableWindow {
  activeTextEditor: unknown;
  activeTerminal: unknown;
  onDidStartTerminalShellExecution: (listener: (e: unknown) => void) => vscode.Disposable;
  onDidEndTerminalShellExecution: (listener: (e: unknown) => void) => vscode.Disposable;
  onDidCloseTerminal: (listener: (t: unknown) => void) => vscode.Disposable;
  onDidChangeActiveTerminal: (listener: (t: unknown) => void) => vscode.Disposable;
  showQuickPick: (items: unknown[], opts?: unknown) => Promise<unknown>;
}

interface MutableLanguages {
  getDiagnostics: (uri?: vscode.Uri) => readonly vscode.Diagnostic[];
}

interface MutableExtensions {
  getExtension: (id: string) => unknown;
}

interface MutableCommands {
  executeCommand: (command: string, ...args: unknown[]) => Promise<unknown>;
}

interface MutableWorkspace {
  openTextDocument: (uri: vscode.Uri) => Promise<unknown>;
  fs: {
    isWritableFileSystem: () => boolean;
    readFile: (uri: vscode.Uri) => Promise<Uint8Array>;
  };
}

const mutableWindow = vscode.window as unknown as MutableWindow;
const mutableLanguages = vscode.languages as unknown as MutableLanguages;
const mutableExtensions = vscode.extensions as unknown as MutableExtensions;
const mutableCommands = vscode.commands as unknown as MutableCommands;
const mutableWorkspace = vscode.workspace as unknown as MutableWorkspace;

const origWindow = {
  activeTextEditor: mutableWindow.activeTextEditor,
  activeTerminal: mutableWindow.activeTerminal,
  onDidStartTerminalShellExecution: mutableWindow.onDidStartTerminalShellExecution,
  onDidEndTerminalShellExecution: mutableWindow.onDidEndTerminalShellExecution,
  onDidCloseTerminal: mutableWindow.onDidCloseTerminal,
  onDidChangeActiveTerminal: mutableWindow.onDidChangeActiveTerminal,
  showQuickPick: mutableWindow.showQuickPick,
};
const origLanguages = { getDiagnostics: mutableLanguages.getDiagnostics };
const origExtensions = { getExtension: mutableExtensions.getExtension };
const origCommands = { executeCommand: mutableCommands.executeCommand };
const origWorkspace = {
  openTextDocument: mutableWorkspace.openTextDocument,
  readFile: mutableWorkspace.fs.readFile,
};

function makeEditor(options: {
  text?: string;
  uri?: vscode.Uri;
  languageId?: string;
  selection?: vscode.Selection;
}) {
  const text = options.text ?? ['line1', 'const a = 1;', 'const b = 2;', 'line4'].join('\n');
  const lines = text.split('\n');
  const uri = options.uri ?? vscode.Uri.file('/workspace/src/app.ts');
  const selection = options.selection ?? new vscode.Selection(1, 0, 1, 12);
  const document = {
    uri,
    fileName: uri.fsPath,
    languageId: options.languageId ?? 'typescript',
    lineCount: lines.length,
    getText: (range?: vscode.Range) => {
      if (!range) return text;
      const slice = lines.slice(range.start.line, range.end.line + 1);
      if (slice.length === 1) {
        return (slice[0] ?? '').slice(range.start.character, range.end.character);
      }
      return slice.join('\n');
    },
  };
  return { document, selection };
}

describe('ContextCollector, PinnedContextStore, TerminalObserver, and git', () => {
  beforeEach(() => {
    mutableWindow.activeTextEditor = undefined;
    mutableWindow.activeTerminal = undefined;
    mutableWindow.onDidStartTerminalShellExecution = origWindow.onDidStartTerminalShellExecution;
    mutableWindow.onDidEndTerminalShellExecution = origWindow.onDidEndTerminalShellExecution;
    mutableWindow.onDidCloseTerminal = origWindow.onDidCloseTerminal;
    mutableWindow.onDidChangeActiveTerminal = origWindow.onDidChangeActiveTerminal;
    mutableWindow.showQuickPick = origWindow.showQuickPick;
    mutableLanguages.getDiagnostics = () => [];
    mutableExtensions.getExtension = () => undefined;
    mutableCommands.executeCommand = () => Promise.resolve(undefined);
    mutableWorkspace.openTextDocument = origWorkspace.openTextDocument;
    mutableWorkspace.fs.readFile = origWorkspace.readFile;
  });

  afterEach(() => {
    mutableWindow.activeTextEditor = origWindow.activeTextEditor;
    mutableWindow.activeTerminal = origWindow.activeTerminal;
    mutableWindow.onDidStartTerminalShellExecution = origWindow.onDidStartTerminalShellExecution;
    mutableWindow.onDidEndTerminalShellExecution = origWindow.onDidEndTerminalShellExecution;
    mutableWindow.onDidCloseTerminal = origWindow.onDidCloseTerminal;
    mutableWindow.onDidChangeActiveTerminal = origWindow.onDidChangeActiveTerminal;
    mutableWindow.showQuickPick = origWindow.showQuickPick;
    mutableLanguages.getDiagnostics = origLanguages.getDiagnostics;
    mutableExtensions.getExtension = origExtensions.getExtension;
    mutableCommands.executeCommand = origCommands.executeCommand;
    mutableWorkspace.openTextDocument = origWorkspace.openTextDocument;
    mutableWorkspace.fs.readFile = origWorkspace.readFile;
  });

  it('keeps free-form passive collection cheap and enables only selection + cursor diagnostics', async () => {
    const uri = vscode.Uri.file('/workspace/src/app.ts');
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      text: Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`).join('\n'),
      selection: new vscode.Selection(2, 0, 2, 14),
    });

    const cursorDiag = new vscode.Diagnostic(
      new vscode.Range(2, 0, 2, 10),
      'Type error at cursor',
      vscode.DiagnosticSeverity.Error,
    );
    const farDiag = new vscode.Diagnostic(
      new vscode.Range(25, 0, 25, 10),
      'Warning far away',
      vscode.DiagnosticSeverity.Warning,
    );
    mutableLanguages.getDiagnostics = () => [cursorDiag, farDiag];

    const diffSpy = vi.fn().mockResolvedValue('diff --git a/a.ts b/a.ts\n+x');
    const symbolSpy = vi.fn().mockResolvedValue([]);
    mutableCommands.executeCommand = symbolSpy;
    mutableExtensions.getExtension = () => ({
      isActive: true,
      exports: {
        getAPI: () => ({
          state: 'initialized',
          repositories: [
            {
              rootUri: vscode.Uri.file('/workspace'),
              state: {
                indexChanges: [{ uri }],
                workingTreeChanges: [{ uri }, { uri }],
              },
              diff: diffSpy,
            },
          ],
          getRepository: () => null,
        }),
      },
    });

    const collector = new ContextCollector();
    const snapshot = await collector.collect();

    // Neither repo.diff nor executeDocumentSymbolProvider is invoked during passive refresh!
    expect(diffSpy).not.toHaveBeenCalled();
    expect(symbolSpy).not.toHaveBeenCalled();
    expect(snapshot.hasStagedDiff).toBe(true);
    expect(snapshot.hasUnstagedDiff).toBe(true);
    expect(snapshot.diagnosticCount).toBe(2);

    const byId = new Map(snapshot.items.map((item) => [item.id, item]));
    expect(byId.get('auto:selection')?.enabled).toBe(true);
    expect(byId.get('auto:diagnostics:cursor')?.enabled).toBe(true);
    expect(byId.get('auto:diagnostics:file')?.enabled).toBe(false);
    expect(byId.get('auto:excerpt')?.enabled).toBe(false);
    expect(byId.get('auto:excerpt')?.lazy).toBe(true);
    expect(byId.get('auto:outline')?.enabled).toBe(false);
    expect(byId.get('auto:outline')?.lazy).toBe(true);
    expect(byId.get('auto:stagedDiff')?.enabled).toBe(false);
    expect(byId.get('auto:stagedDiff')?.lazy).toBe(true);
    expect(byId.get('auto:stagedDiff')?.detail).toBe('1 file');
    expect(byId.get('auto:unstagedDiff')?.enabled).toBe(false);
    expect(byId.get('auto:unstagedDiff')?.detail).toBe('2 files');
  });

  it('materializes lazy chips on workflow enabledKinds or materializeChip', async () => {
    const uri = vscode.Uri.file('/workspace/src/app.ts');
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      text: ['export function greet() {', '  return "hi";', '}'].join('\n'),
      selection: new vscode.Selection(1, 0, 1, 0),
    });

    const stagedUnified = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' export function greet() {',
      '+  // added',
      '   return "hi";',
    ].join('\n');

    const diffSpy = vi.fn().mockResolvedValue(stagedUnified);
    const symbolSpy = vi
      .fn()
      .mockResolvedValue([
        new vscode.DocumentSymbol(
          'greet',
          '() => string',
          vscode.SymbolKind.Function,
          new vscode.Range(0, 0, 2, 1),
          new vscode.Range(0, 16, 0, 21),
        ),
      ]);
    mutableCommands.executeCommand = symbolSpy;
    mutableExtensions.getExtension = () => ({
      isActive: true,
      exports: {
        getAPI: () => ({
          state: 'initialized',
          repositories: [
            {
              rootUri: vscode.Uri.file('/workspace'),
              state: { indexChanges: [{ uri }], workingTreeChanges: [] },
              diff: diffSpy,
            },
          ],
          getRepository: () => ({
            rootUri: vscode.Uri.file('/workspace'),
            state: { indexChanges: [{ uri }], workingTreeChanges: [] },
            diff: diffSpy,
          }),
        }),
      },
    });

    // No cursor diagnostics, 1 far diagnostic -> workflow requesting 'diagnostics' enables file diagnostics.
    mutableLanguages.getDiagnostics = () => [
      new vscode.Diagnostic(
        new vscode.Range(2, 0, 2, 1),
        'Missing brace',
        vscode.DiagnosticSeverity.Error,
      ),
    ];
    // Actually cursor is line 1 and tolerance is ±2 so line 2 is cursor diagnostic; place at line 10 for file-only.
    mutableLanguages.getDiagnostics = () => [
      new vscode.Diagnostic(
        new vscode.Range(10, 0, 10, 5),
        'Far error',
        vscode.DiagnosticSeverity.Error,
      ),
    ];

    const collector = new ContextCollector();
    const snapshot = await collector.collect({
      enabledKinds: ['stagedDiff', 'outline', 'diagnostics', 'excerpt', 'file'],
    });

    expect(diffSpy).toHaveBeenCalledWith(true);
    expect(symbolSpy).toHaveBeenCalledWith('vscode.executeDocumentSymbolProvider', uri);

    const byId = new Map(snapshot.items.map((item) => [item.id, item]));
    expect(byId.get('auto:stagedDiff')?.enabled).toBe(true);
    expect(byId.get('auto:stagedDiff')?.meta).toMatchObject({
      kind: 'diff',
      totalAdded: 1,
      totalDeleted: 0,
    });
    expect(byId.get('auto:outline')?.enabled).toBe(true);
    expect(byId.get('auto:outline')?.content).toContain('function greet');
    expect(byId.get('auto:outline')?.content).toContain('[cursor]');
    expect(byId.get('auto:diagnostics:file')?.enabled).toBe(true);
    expect(byId.get('auto:excerpt')?.enabled).toBe(true);
    expect(byId.get('auto:file')?.enabled).toBe(true);

    // Also test direct materializeChip on a lazy outline chip.
    const materialized = await collector.materializeChip({
      id: 'auto:outline',
      kind: 'outline',
      source: 'auto',
      label: 'Symbol outline',
      content: '',
      uri: uri.toString(),
      priority: 520,
      pinned: false,
      enabled: false,
      truncatable: true,
      lazy: true,
      estimatedTokens: 0,
    });
    expect(materialized.enabled).toBe(true);
    expect(materialized.lazy).toBe(false);
    expect(materialized.content).toContain('greet');

    const matExcerpt = await collector.materializeChip({
      id: 'auto:excerpt',
      kind: 'excerpt',
      source: 'auto',
      label: 'Cursor excerpt',
      content: '',
      priority: 650,
      pinned: false,
      enabled: false,
      truncatable: true,
      lazy: true,
      estimatedTokens: 0,
    });
    expect(matExcerpt.enabled).toBe(true);
    expect(matExcerpt.content).toContain('export function greet');

    const matDiff = await collector.materializeChip({
      id: 'auto:stagedDiff',
      kind: 'stagedDiff',
      source: 'auto',
      label: 'Staged diff',
      content: '',
      priority: 340,
      pinned: false,
      enabled: false,
      truncatable: true,
      lazy: true,
      estimatedTokens: 0,
    });
    expect(matDiff.enabled).toBe(true);
    expect(matDiff.content).toContain('+  // added');
  });

  it('respects cancellation token and logs/surfaces runtime provider or git failures', async () => {
    const warnSpy = vi.fn();
    const logger = { warn: warnSpy, error: vi.fn() };
    const observer = new TerminalObserver(undefined, undefined, undefined, logger);
    const collector = new ContextCollector({ terminalObserver: observer, logger });

    const cts = new vscode.CancellationTokenSource();
    cts.cancel();
    const cancelledSnap = await collector.collect({
      enabledKinds: ['stagedDiff', 'outline'],
      token: cts.token,
    });
    expect(cancelledSnap.items).toEqual([]);
    expect(cancelledSnap.warnings).toContain('Context collection cancelled.');

    const uri = vscode.Uri.file('/workspace/src/broken.ts');
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      selection: new vscode.Selection(0, 0, 0, 0),
    });
    mutableCommands.executeCommand = vi.fn().mockRejectedValue(new Error('LSP crashed'));
    mutableExtensions.getExtension = () => ({
      isActive: true,
      exports: {
        getAPI: () => ({
          state: 'initialized',
          repositories: [
            {
              rootUri: vscode.Uri.file('/workspace'),
              state: { indexChanges: [{ uri }], workingTreeChanges: [] },
              diff: vi.fn().mockRejectedValue(new Error('git binary failed')),
            },
          ],
          getRepository: () => null,
        }),
      },
    });

    const warnSnap = await collector.collect({ enabledKinds: ['outline', 'stagedDiff'] });
    expect(warnSpy).toHaveBeenCalled();
    expect(warnSnap.warnings.some((w) => w.includes('Symbol outline unavailable'))).toBe(true);
    expect(warnSnap.warnings.some((w) => w.includes('Git diff unavailable'))).toBe(true);

    observer.dispose();
    cts.dispose();
  });

  it('suppresses duplicate auto chips when singleton stagedDiff, unstagedDiff, or terminal is pinned', async () => {
    const uri = vscode.Uri.file('/workspace/src/app.ts');
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      selection: new vscode.Selection(0, 0, 0, 0),
    });

    const startListeners: ((e: unknown) => void)[] = [];
    mutableWindow.onDidStartTerminalShellExecution = (cb) => {
      startListeners.push(cb);
      return new vscode.Disposable(() => undefined);
    };
    mutableWindow.onDidEndTerminalShellExecution = () => new vscode.Disposable(() => undefined);
    mutableWindow.onDidCloseTerminal = () => new vscode.Disposable(() => undefined);
    mutableWindow.onDidChangeActiveTerminal = () => new vscode.Disposable(() => undefined);

    const terminal = { name: 'zsh' } as unknown as vscode.Terminal;
    mutableWindow.activeTerminal = terminal;
    const observer = new TerminalObserver();
    for (const cb of startListeners) {
      cb({
        terminal,
        execution: {
          commandLine: { value: 'npm test' },
          cwd: undefined,
          read: async function* () {
            yield 'test failed';
          },
        },
      });
    }
    await new Promise((r) => setTimeout(r, 10));

    const repo = {
      rootUri: vscode.Uri.file('/workspace'),
      state: { indexChanges: [{ uri }], workingTreeChanges: [{ uri }] },
      diff: async (staged: boolean) =>
        staged
          ? 'diff --git a/s.ts b/s.ts\n@@ -1 +1 @@\n+1'
          : 'diff --git a/u.ts b/u.ts\n@@ -1 +1 @@\n+2',
    };
    mutableExtensions.getExtension = () => ({
      isActive: true,
      exports: {
        getAPI: () => ({
          state: 'initialized',
          repositories: [repo],
          getRepository: () => repo,
        }),
      },
    });

    const pins = new PinnedContextStore();
    pins.pinDiff('c1', true, '/workspace');
    pins.pinDiff('c1', false, '/workspace');
    pins.pinTerminal('c1', observer.getSnapshot(terminal));

    const collector = new ContextCollector({ pins, terminalObserver: observer });
    const snapshot = await collector.collect({
      conversationId: 'c1',
      enabledKinds: ['stagedDiff', 'unstagedDiff', 'terminal'],
    });

    expect(snapshot.hasStagedDiff).toBe(true);
    expect(snapshot.hasUnstagedDiff).toBe(true);
    expect(snapshot.items.filter((i) => i.kind === 'stagedDiff')).toHaveLength(1);
    expect(snapshot.items.filter((i) => i.kind === 'unstagedDiff')).toHaveLength(1);
    expect(snapshot.items.filter((i) => i.kind === 'terminal')).toHaveLength(1);
    expect(snapshot.items.find((i) => i.id === 'auto:stagedDiff')).toBeUndefined();
    expect(snapshot.items.find((i) => i.id === 'auto:unstagedDiff')).toBeUndefined();
    expect(snapshot.items.find((i) => i.id === 'auto:terminal')).toBeUndefined();

    observer.dispose();
  });

  it('observes terminal shell execution streams, strips ANSI, and purges on close', async () => {
    const startListeners: ((e: unknown) => void)[] = [];
    const endListeners: ((e: unknown) => void)[] = [];
    const closeListeners: ((t: unknown) => void)[] = [];

    mutableWindow.onDidStartTerminalShellExecution = (cb) => {
      startListeners.push(cb);
      return new vscode.Disposable(() => undefined);
    };
    mutableWindow.onDidEndTerminalShellExecution = (cb) => {
      endListeners.push(cb);
      return new vscode.Disposable(() => undefined);
    };
    mutableWindow.onDidCloseTerminal = (cb) => {
      closeListeners.push(cb);
      return new vscode.Disposable(() => undefined);
    };

    const terminal = { name: 'zsh' } as unknown as vscode.Terminal;
    mutableWindow.activeTerminal = terminal;

    const observer = new TerminalObserver();
    const changeSpy = vi.fn();
    observer.onDidChange(changeSpy);

    const execution = {
      commandLine: { value: 'vitest run' },
      cwd: vscode.Uri.file('/workspace'),
      read: async function* () {
        yield '\x1b[31mFAIL\x1b[0m src/a.test.ts\r\n';
        yield 'Expected 1 to be 2\n';
      },
    };

    for (const cb of startListeners) {
      cb({ terminal, execution });
    }
    // Let async stream loop drain.
    await new Promise((r) => setTimeout(r, 15));

    for (const cb of endListeners) {
      cb({ terminal, execution, exitCode: 1 });
    }

    const snap = observer.getSnapshot();
    expect(snap).toBeDefined();
    expect(snap?.commandLine).toBe('vitest run');
    expect(snap?.exitCode).toBe(1);
    expect(snap?.output).toBe('FAIL src/a.test.ts\nExpected 1 to be 2');
    expect(observer.hasSnapshot(terminal)).toBe(true);
    expect(changeSpy).toHaveBeenCalled();

    // Terminal chip stays disabled by default in passive collect() and enabled when requested.
    const collector = new ContextCollector({ terminalObserver: observer });
    const passive = await collector.collect();
    expect(passive.items.find((i) => i.id === 'auto:terminal')?.enabled).toBe(false);
    const forWorkflow = await collector.collect({ enabledKinds: ['terminal'] });
    expect(forWorkflow.items.find((i) => i.id === 'auto:terminal')?.enabled).toBe(true);

    // Close purges terminal state.
    for (const cb of closeListeners) {
      cb(terminal);
    }
    expect(observer.getSnapshot(terminal)).toBeUndefined();
    observer.dispose();
  });

  it('pins items per conversation, bounds workspaceState export to 8 KiB, and resolves 32 KiB files', async () => {
    const store = new PinnedContextStore();
    const conv = 'conv-1';
    const fileUri = vscode.Uri.file('/workspace/big.ts');

    mutableWorkspace.openTextDocument = async () => ({
      uri: fileUri,
      languageId: 'typescript',
      getText: () => 'A'.repeat(MAX_PINNED_FILE_BYTES + 500),
    });

    const selPin = store.pinSelection(conv, {
      content: 'const x = 1;',
      filePath: 'src/x.ts',
      languageId: 'typescript',
      range: { startLine: 3, endLine: 3 },
    });
    const filePin = await store.pinFile(conv, fileUri);
    const symPin = store.pinSymbol(conv, {
      name: 'parse',
      uri: fileUri,
      languageId: 'typescript',
      range: { startLine: 1, endLine: 2 },
    });
    const diffPin = store.pinDiff(conv, true, '/workspace');

    expect(selPin).toBeDefined();
    expect(filePin).toBeDefined();
    expect(store.list(conv)).toHaveLength(4);

    // Export / import handles malformed items and enforces <= 8 KiB bound.
    const exported = store.exportPins(conv);
    expect(Buffer.byteLength(JSON.stringify(exported), 'utf8')).toBeLessThanOrEqual(
      MAX_PINS_BYTES_PER_CONVERSATION,
    );

    const store2 = new PinnedContextStore();
    const hugeList = Array.from({ length: 8 }, (_, i) => ({
      id: `pin:selection:${i}`,
      kind: 'selection',
      label: `Sel ${i}`,
      content: 'z'.repeat(2000),
    }));
    const imported = store2.importPins('conv-2', [
      { bad: true },
      ...hugeList,
      { id: 'broken-symbol', kind: 'symbol', label: 'bad' },
    ]);
    expect(Buffer.byteLength(JSON.stringify(imported), 'utf8')).toBeLessThanOrEqual(
      MAX_PINS_BYTES_PER_CONVERSATION,
    );
    expect(imported.every((p) => p.kind === 'selection')).toBe(true);

    // Resolve items caps file read to 32 KiB.
    const resolved = await store.resolveItems(conv);
    const resolvedFile = resolved.find((item) => item.id === filePin?.id);
    expect(resolvedFile?.pinned).toBe(true);
    expect(resolvedFile?.priority).toBe(1000);
    expect(resolvedFile?.content).toContain('[… truncated at 32 KiB …]');

    expect(store.unpin(conv, symPin.id)).toBe(true);
    expect(store.unpin(conv, diffPin.id)).toBe(true);
    store.clear(conv);
    expect(store.list(conv)).toEqual([]);
  });

  it('handles git module errors and inactive extension safely', async () => {
    mutableExtensions.getExtension = () => undefined;
    expect(await getRepoChangeSummary()).toBeUndefined();
    expect(await tryGetGitDiff(true)).toBeUndefined();
    await expect(getStagedDiff()).rejects.toThrow(/Enable the built-in Git extension/);
    await expect(getUnstagedDiff()).rejects.toThrow(/Enable the built-in Git extension/);

    mutableExtensions.getExtension = () => ({
      isActive: false,
      activate: async () => ({
        getAPI: () => ({
          state: 'initialized',
          repositories: [
            {
              rootUri: vscode.Uri.file('/repo'),
              diff: async (staged: boolean) => (staged ? '' : 'diff --git a/x b/x\n+1'),
            },
          ],
          getRepository: () => null,
        }),
      }),
    });

    // Passive summary skips inactive vscode.git extension.
    expect(await getRepoChangeSummary()).toBeUndefined();
    // Explicit unstaged diff activates and returns diff; staged throws clear empty message.
    await expect(getStagedDiff()).rejects.toThrow(/No staged changes/);
    expect(await getUnstagedDiff()).toContain('+1');

    // onDidChangeGitState listens to repo.state.onDidChange and disposes cleanly.
    const stateEmitter = new vscode.EventEmitter<void>();
    mutableExtensions.getExtension = () => ({
      isActive: true,
      exports: {
        getAPI: () => ({
          state: 'initialized',
          repositories: [
            {
              rootUri: vscode.Uri.file('/repo'),
              state: { onDidChange: stateEmitter.event },
              diff: async () => '',
            },
          ],
          getRepository: () => null,
        }),
      },
    });
    const gitChangeSpy = vi.fn();
    const sub = onDidChangeGitState(gitChangeSpy);
    stateEmitter.fire();
    expect(gitChangeSpy).toHaveBeenCalledTimes(1);
    sub.dispose();
    stateEmitter.fire();
    expect(gitChangeSpy).toHaveBeenCalledTimes(1);
    stateEmitter.dispose();
  });

  it('resolves pinned diagnostics, pinned terminal, and SymbolInformation outlines', async () => {
    const uri = vscode.Uri.file('/workspace/src/service.ts');
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      text: 'class Service {\n  run() {}\n}',
      selection: new vscode.Selection(1, 2, 1, 5),
    });
    mutableLanguages.getDiagnostics = () => [
      new vscode.Diagnostic(
        new vscode.Range(1, 2, 1, 5),
        'Unused method',
        vscode.DiagnosticSeverity.Warning,
      ),
    ];
    mutableCommands.executeCommand = vi
      .fn()
      .mockResolvedValue([
        new vscode.SymbolInformation(
          'run',
          vscode.SymbolKind.Method,
          'Service',
          new vscode.Location(uri, new vscode.Range(1, 2, 1, 10)),
        ),
      ]);

    const pins = new PinnedContextStore();
    const diagPin = pins.pinDiagnostics('c1', uri);
    const termPin = pins.pinTerminal('c1', {
      terminalId: 't1',
      terminalName: 'zsh',
      commandLine: 'npm test',
      exitCode: 1,
      running: false,
      output: 'Error: boom',
      truncated: false,
      updatedAt: 1,
    });
    expect(diagPin).toBeDefined();
    expect(termPin).toBeDefined();

    const collector = new ContextCollector({ pins });
    expect(collector.pinnedStore).toBe(pins);

    const snapshot = await collector.collect({
      conversationId: 'c1',
      enabledKinds: ['outline'],
    });
    const pinnedDiag = snapshot.items.find((i) => i.id === diagPin?.id);
    const pinnedTerm = snapshot.items.find((i) => i.id === termPin?.id);
    const outline = snapshot.items.find((i) => i.id === 'auto:outline');

    expect(pinnedDiag?.content).toContain('Unused method');
    expect(pinnedTerm?.content).toBe('Error: boom');
    expect(outline?.enabled).toBe(true);
    expect(outline?.content).toContain('method run (L2) [cursor]');
  });

  it('exposes typed file truncation metadata when an active file exceeds 32 KiB (33 KiB file)', async () => {
    const uri = vscode.Uri.file('/workspace/src/large.ts');
    const oversizedBytes = 33 * 1024;
    const largeText = 'a'.repeat(oversizedBytes);
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      text: largeText,
      selection: new vscode.Selection(0, 0, 0, 0),
    });

    const collector = new ContextCollector();
    const snapshot = await collector.collect({ enabledKinds: ['file'] });
    const fileItem = snapshot.items.find((item) => item.id === 'auto:file');

    expect(fileItem).toBeDefined();
    expect(fileItem?.detail).toContain('(truncated)');
    expect(fileItem?.content).toContain('[… truncated at 32 KiB …]');
    expect(fileItem?.meta).toEqual({
      kind: 'file',
      truncated: true,
      originalBytes: oversizedBytes,
      includedBytes: MAX_FILE_BYTES,
      limitBytes: MAX_FILE_BYTES,
      fileName: 'large.ts',
    });
  });

  it('marks active file metadata as non-truncated when within the 32 KiB cap', async () => {
    const uri = vscode.Uri.file('/workspace/src/small.ts');
    const smallText = 'export const x = 42;\n';
    mutableWindow.activeTextEditor = makeEditor({
      uri,
      text: smallText,
      selection: new vscode.Selection(0, 0, 0, 0),
    });

    const collector = new ContextCollector();
    const snapshot = await collector.collect({ enabledKinds: ['file'] });
    const fileItem = snapshot.items.find((item) => item.id === 'auto:file');

    expect(fileItem?.meta).toEqual({
      kind: 'file',
      truncated: false,
      originalBytes: Buffer.byteLength(smallText, 'utf8'),
      includedBytes: Buffer.byteLength(smallText, 'utf8'),
      limitBytes: MAX_FILE_BYTES,
      fileName: 'small.ts',
    });
  });

  it('exposes typed file truncation metadata on pinned files exceeding 32 KiB', async () => {
    const uri = vscode.Uri.file('/workspace/src/pinnedLarge.ts');
    const oversizedBytes = 33 * 1024;
    const largeText = 'b'.repeat(oversizedBytes);
    mutableWorkspace.openTextDocument = vi.fn().mockResolvedValue({
      uri,
      languageId: 'typescript',
      getText: () => largeText,
    });

    const pins = new PinnedContextStore();
    await pins.pinFile('conv-large', uri);
    const items = await pins.resolveItems('conv-large');
    expect(items).toHaveLength(1);
    expect(items[0]?.detail).toContain('(truncated)');
    expect(items[0]?.meta).toEqual({
      kind: 'file',
      truncated: true,
      originalBytes: oversizedBytes,
      includedBytes: MAX_PINNED_FILE_BYTES,
      limitBytes: MAX_PINNED_FILE_BYTES,
      fileName: 'pinnedLarge.ts',
    });
  });
});
