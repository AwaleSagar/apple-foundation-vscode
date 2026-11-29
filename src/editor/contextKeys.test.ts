import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { proposalScheme } from '../inline/proposal';
import {
  EDITOR_HAS_DIAGNOSTIC_KEY,
  HAS_TERMINAL_OUTPUT_KEY,
  registerEditorContextKeys,
} from './contextKeys';

describe('registerEditorContextKeys', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
    (vscode.window as { activeTerminal: unknown }).activeTerminal = undefined;
  });

  it('syncs editorHasDiagnostic on editor and diagnostic changes and ignores proposalScheme', () => {
    const fileA = vscode.Uri.file('/workspace/a.ts');
    const fileB = vscode.Uri.file('/workspace/b.ts');
    const proposalUri = vscode.Uri.from({ scheme: proposalScheme, path: '/id/a.ts' });

    const activeEditorEmitter = new vscode.EventEmitter<vscode.TextEditor | undefined>();
    const diagEmitter = new vscode.EventEmitter<vscode.DiagnosticChangeEvent>();
    const setContextCalls: Array<[string, unknown]> = [];

    vi.spyOn(vscode.window, 'onDidChangeActiveTextEditor').mockImplementation(
      activeEditorEmitter.event as typeof vscode.window.onDidChangeActiveTextEditor,
    );
    vi.spyOn(vscode.languages, 'onDidChangeDiagnostics').mockImplementation(
      diagEmitter.event as typeof vscode.languages.onDidChangeDiagnostics,
    );
    vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (cmd, key, val) => {
      if (cmd === 'setContext') setContextCalls.push([String(key), val]);
      return undefined;
    });

    const diagMap = new Map<string, vscode.Diagnostic[]>();
    vi.spyOn(vscode.languages, 'getDiagnostics').mockImplementation(((uri?: vscode.Uri) =>
      uri
        ? (diagMap.get(uri.toString()) ?? [])
        : []) as unknown as typeof vscode.languages.getDiagnostics);

    const editorA = { document: { uri: fileA } } as unknown as vscode.TextEditor;
    const editorB = { document: { uri: fileB } } as unknown as vscode.TextEditor;
    const proposalEditor = { document: { uri: proposalUri } } as unknown as vscode.TextEditor;

    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = editorA;

    const disposable = registerEditorContextKeys();
    expect(setContextCalls).toEqual([
      [EDITOR_HAS_DIAGNOSTIC_KEY, false],
      [HAS_TERMINAL_OUTPUT_KEY, false],
    ]);
    setContextCalls.length = 0;

    // Unrelated URI diagnostic change should not emit redundant updates.
    diagMap.set(fileB.toString(), [
      new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), 'Err', vscode.DiagnosticSeverity.Error),
    ]);
    diagEmitter.fire({ uris: [fileB] });
    expect(setContextCalls).toEqual([]);

    // Active file gets a diagnostic -> true.
    diagMap.set(fileA.toString(), [
      new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), 'Err', vscode.DiagnosticSeverity.Error),
    ]);
    diagEmitter.fire({ uris: [fileA] });
    expect(setContextCalls).toEqual([[EDITOR_HAS_DIAGNOSTIC_KEY, true]]);
    setContextCalls.length = 0;

    // Switching to proposal scheme forces false even if diagnostics exist.
    diagMap.set(proposalUri.toString(), [
      new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), 'Err', vscode.DiagnosticSeverity.Error),
    ]);
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = proposalEditor;
    activeEditorEmitter.fire(proposalEditor);
    expect(setContextCalls).toEqual([[EDITOR_HAS_DIAGNOSTIC_KEY, false]]);
    setContextCalls.length = 0;

    // Switching to editorB (has diagnostic) -> true.
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = editorB;
    activeEditorEmitter.fire(editorB);
    expect(setContextCalls).toEqual([[EDITOR_HAS_DIAGNOSTIC_KEY, true]]);
    setContextCalls.length = 0;

    disposable.dispose();
    expect(setContextCalls).toEqual([
      [EDITOR_HAS_DIAGNOSTIC_KEY, false],
      [HAS_TERMINAL_OUTPUT_KEY, false],
    ]);

    activeEditorEmitter.dispose();
    diagEmitter.dispose();
  });

  it('syncs hasTerminalOutput from terminal observer and active terminal changes', () => {
    const activeTerminalEmitter = new vscode.EventEmitter<vscode.Terminal | undefined>();
    const closeTerminalEmitter = new vscode.EventEmitter<vscode.Terminal>();
    const observerEmitter = new vscode.EventEmitter<void>();
    const setContextCalls: Array<[string, unknown]> = [];

    vi.spyOn(vscode.window, 'onDidChangeActiveTerminal').mockImplementation(
      activeTerminalEmitter.event as typeof vscode.window.onDidChangeActiveTerminal,
    );
    vi.spyOn(vscode.window, 'onDidCloseTerminal').mockImplementation(
      closeTerminalEmitter.event as typeof vscode.window.onDidCloseTerminal,
    );
    vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (cmd, key, val) => {
      if (cmd === 'setContext') setContextCalls.push([String(key), val]);
      return undefined;
    });

    const term1 = { name: 'zsh' } as unknown as vscode.Terminal;
    const term2 = { name: 'bash' } as unknown as vscode.Terminal;
    const snapshots = new Set<vscode.Terminal>();

    (vscode.window as { activeTerminal: unknown }).activeTerminal = term1;

    const disposable = registerEditorContextKeys({
      onDidChange: observerEmitter.event,
      getSnapshot: (terminal) =>
        terminal && snapshots.has(terminal) ? { output: 'err' } : undefined,
    });

    expect(setContextCalls).toContainEqual([HAS_TERMINAL_OUTPUT_KEY, false]);
    setContextCalls.length = 0;

    snapshots.add(term1);
    observerEmitter.fire();
    expect(setContextCalls).toEqual([[HAS_TERMINAL_OUTPUT_KEY, true]]);
    setContextCalls.length = 0;

    (vscode.window as { activeTerminal: unknown }).activeTerminal = term2;
    activeTerminalEmitter.fire(term2);
    expect(setContextCalls).toEqual([[HAS_TERMINAL_OUTPUT_KEY, false]]);
    setContextCalls.length = 0;

    snapshots.delete(term1);
    closeTerminalEmitter.fire(term1);
    expect(setContextCalls).toEqual([]);

    disposable.dispose();
    activeTerminalEmitter.dispose();
    closeTerminalEmitter.dispose();
    observerEmitter.dispose();
  });
});
