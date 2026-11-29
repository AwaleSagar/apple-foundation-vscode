import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { proposalScheme } from '../inline/proposal';
import {
  DiagnosticCodeActionProvider,
  EXPLAIN_ERROR_COMMAND,
  FIX_DIAGNOSTIC_COMMAND,
  selectPrimaryDiagnostic,
} from './diagnosticCodeActions';

function makeDocument(scheme = 'file', path = '/workspace/app.ts'): vscode.TextDocument {
  return {
    uri: vscode.Uri.from({ scheme, path }),
    fileName: path,
    languageId: 'typescript',
    version: 1,
  } as unknown as vscode.TextDocument;
}

describe('DiagnosticCodeActionProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty when no diagnostics or when document uses proposalScheme', () => {
    const provider = new DiagnosticCodeActionProvider();
    const diag = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 5),
      'Type error',
      vscode.DiagnosticSeverity.Error,
    );

    expect(
      provider.provideCodeActions(makeDocument('file'), new vscode.Range(0, 0, 0, 5), {
        triggerKind: vscode.CodeActionTriggerKind.Automatic,
        diagnostics: [],
        only: undefined,
      }),
    ).toEqual([]);

    expect(
      provider.provideCodeActions(
        makeDocument(proposalScheme, '/id/app.ts'),
        new vscode.Range(0, 0, 0, 5),
        {
          triggerKind: vscode.CodeActionTriggerKind.Automatic,
          diagnostics: [diag],
          only: undefined,
        },
      ),
    ).toEqual([]);
  });

  it('picks the highest-severity diagnostic and sets isPreferred = false', () => {
    const hint = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 4),
      'Unused local',
      vscode.DiagnosticSeverity.Hint,
    );
    const error = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 4),
      'Cannot find name x',
      vscode.DiagnosticSeverity.Error,
    );
    const warning = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 4),
      'Deprecated symbol',
      vscode.DiagnosticSeverity.Warning,
    );

    expect(selectPrimaryDiagnostic([hint, warning, error])).toBe(error);

    const provider = new DiagnosticCodeActionProvider();
    const doc = makeDocument('file');
    const actions = provider.provideCodeActions(doc, new vscode.Range(0, 0, 0, 4), {
      triggerKind: vscode.CodeActionTriggerKind.Invoke,
      diagnostics: [hint, warning, error],
      only: undefined,
    });

    expect(actions).toHaveLength(2);
    expect(actions[0]?.title).toBe('Fix with Local Chat');
    expect(actions[0]?.kind).toBe(vscode.CodeActionKind.QuickFix);
    expect(actions[0]?.isPreferred).toBe(false);
    expect(actions[0]?.diagnostics).toEqual([error]);
    expect(actions[0]?.command).toEqual({
      command: FIX_DIAGNOSTIC_COMMAND,
      title: 'Fix with Local Chat',
      arguments: [doc.uri, error],
    });

    expect(actions[1]?.title).toBe('Explain problem with Local Chat');
    expect(actions[1]?.kind).toBe(vscode.CodeActionKind.QuickFix);
    expect(actions[1]?.isPreferred).toBe(false);
    expect(actions[1]?.diagnostics).toEqual([error]);
    expect(actions[1]?.command).toEqual({
      command: EXPLAIN_ERROR_COMMAND,
      title: 'Explain problem with Local Chat',
      arguments: [doc.uri, error],
    });
  });

  it('omits Fix with Local Chat on read-only filesystems while keeping Explain problem', () => {
    vi.spyOn(vscode.workspace.fs, 'isWritableFileSystem').mockReturnValue(false);

    const provider = new DiagnosticCodeActionProvider();
    const doc = makeDocument('readonly', '/virtual/file.ts');
    const warning = new vscode.Diagnostic(
      new vscode.Range(1, 0, 1, 3),
      'Readonly warning',
      vscode.DiagnosticSeverity.Warning,
    );

    const actions = provider.provideCodeActions(doc, new vscode.Range(1, 0, 1, 3), {
      triggerKind: vscode.CodeActionTriggerKind.Automatic,
      diagnostics: [warning],
      only: vscode.CodeActionKind.QuickFix,
    });

    expect(actions).toHaveLength(1);
    expect(actions[0]?.title).toBe('Explain problem with Local Chat');
    expect(actions[0]?.command?.command).toBe(EXPLAIN_ERROR_COMMAND);
  });

  it('skips when context.only requests a non-QuickFix kind', () => {
    const provider = new DiagnosticCodeActionProvider();
    const doc = makeDocument('file');
    const error = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 1),
      'Syntax error',
      vscode.DiagnosticSeverity.Error,
    );

    const actions = provider.provideCodeActions(doc, new vscode.Range(0, 0, 0, 1), {
      triggerKind: vscode.CodeActionTriggerKind.Invoke,
      diagnostics: [error],
      only: vscode.CodeActionKind.RefactorExtract,
    });

    expect(actions).toEqual([]);
  });
});
