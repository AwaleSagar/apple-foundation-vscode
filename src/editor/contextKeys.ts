import * as vscode from 'vscode';
import { proposalScheme } from '../inline/proposal';

export const EDITOR_HAS_DIAGNOSTIC_KEY = 'appleFoundation.editorHasDiagnostic';
export const HAS_TERMINAL_OUTPUT_KEY = 'appleFoundation.hasTerminalOutput';

export interface TerminalOutputObserverLike {
  readonly onDidChange?: vscode.Event<unknown> | undefined;
  hasOutput?(terminal?: vscode.Terminal): boolean;
  getSnapshot?(terminal?: vscode.Terminal): unknown;
  getLatest?(terminal?: vscode.Terminal): unknown;
}

function editorHasDiagnostic(editor: vscode.TextEditor | undefined): boolean {
  if (!editor || editor.document.uri.scheme === proposalScheme) return false;
  return vscode.languages.getDiagnostics(editor.document.uri).length > 0;
}

function terminalHasOutput(
  observer: TerminalOutputObserverLike | undefined,
  terminal: vscode.Terminal | undefined,
): boolean {
  if (!observer) return false;
  if (typeof observer.hasOutput === 'function') {
    return observer.hasOutput(terminal);
  }
  if (typeof observer.getSnapshot === 'function') {
    return observer.getSnapshot(terminal) !== undefined;
  }
  if (typeof observer.getLatest === 'function') {
    return observer.getLatest(terminal) !== undefined;
  }
  return false;
}

export function registerEditorContextKeys(
  terminalObserver?: TerminalOutputObserverLike,
): vscode.Disposable {
  let lastHasDiagnostic: boolean | undefined;
  let lastHasTerminalOutput: boolean | undefined;

  const setKey = (key: string, value: boolean) => {
    void Promise.resolve(vscode.commands.executeCommand('setContext', key, value)).catch(
      () => undefined,
    );
  };

  const syncDiagnostics = (editor = vscode.window.activeTextEditor) => {
    const next = editorHasDiagnostic(editor);
    if (next === lastHasDiagnostic) return;
    lastHasDiagnostic = next;
    setKey(EDITOR_HAS_DIAGNOSTIC_KEY, next);
  };

  const syncTerminal = (terminal = vscode.window.activeTerminal) => {
    const next = terminalHasOutput(terminalObserver, terminal);
    if (next === lastHasTerminalOutput) return;
    lastHasTerminalOutput = next;
    setKey(HAS_TERMINAL_OUTPUT_KEY, next);
  };

  syncDiagnostics();
  syncTerminal();

  const disposables: vscode.Disposable[] = [
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      syncDiagnostics(editor);
    }),
    vscode.languages.onDidChangeDiagnostics((event) => {
      const active = vscode.window.activeTextEditor;
      if (!active) {
        syncDiagnostics(undefined);
        return;
      }
      const activeUri = active.document.uri.toString();
      if (event.uris.some((uri) => uri.toString() === activeUri)) {
        syncDiagnostics(active);
      }
    }),
    vscode.window.onDidChangeActiveTerminal((terminal) => {
      syncTerminal(terminal);
    }),
    vscode.window.onDidCloseTerminal(() => {
      syncTerminal();
    }),
  ];

  if (terminalObserver?.onDidChange) {
    disposables.push(
      terminalObserver.onDidChange(() => {
        syncTerminal();
      }),
    );
  }

  return new vscode.Disposable(() => {
    for (const disposable of disposables) {
      disposable.dispose();
    }
    setKey(EDITOR_HAS_DIAGNOSTIC_KEY, false);
    setKey(HAS_TERMINAL_OUTPUT_KEY, false);
  });
}
