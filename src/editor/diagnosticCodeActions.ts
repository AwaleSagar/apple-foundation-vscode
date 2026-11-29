import * as vscode from 'vscode';
import { proposalScheme } from '../inline/proposal';

export const FIX_DIAGNOSTIC_COMMAND = 'appleFoundation.fixDiagnostic';
export const EXPLAIN_ERROR_COMMAND = 'appleFoundation.explainError';

export function selectPrimaryDiagnostic(
  diagnostics: readonly vscode.Diagnostic[],
): vscode.Diagnostic | undefined {
  if (diagnostics.length === 0) return undefined;
  let best = diagnostics[0];
  if (!best) return undefined;
  for (let i = 1; i < diagnostics.length; i++) {
    const candidate = diagnostics[i];
    if (!candidate) continue;
    if (candidate.severity < best.severity) {
      best = candidate;
    }
  }
  return best;
}

export class DiagnosticCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (document.uri.scheme === proposalScheme) return [];
    if (context.only && !context.only.intersects(vscode.CodeActionKind.QuickFix)) return [];

    const primary = selectPrimaryDiagnostic(context.diagnostics);
    if (!primary) return [];

    const actions: vscode.CodeAction[] = [];
    const isWritable = vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) !== false;
    if (isWritable) {
      const fixAction = new vscode.CodeAction(
        'Fix with Local Chat',
        vscode.CodeActionKind.QuickFix,
      );
      fixAction.diagnostics = [primary];
      fixAction.isPreferred = false;
      fixAction.command = {
        command: FIX_DIAGNOSTIC_COMMAND,
        title: 'Fix with Local Chat',
        arguments: [document.uri, primary],
      };
      actions.push(fixAction);
    }

    const explainAction = new vscode.CodeAction(
      'Explain problem with Local Chat',
      vscode.CodeActionKind.QuickFix,
    );
    explainAction.diagnostics = [primary];
    explainAction.isPreferred = false;
    explainAction.command = {
      command: EXPLAIN_ERROR_COMMAND,
      title: 'Explain problem with Local Chat',
      arguments: [document.uri, primary],
    };
    actions.push(explainAction);

    return actions;
  }
}

export function registerDiagnosticCodeActions(): vscode.Disposable {
  return vscode.languages.registerCodeActionsProvider(
    [{ scheme: 'file' }, { scheme: 'untitled' }],
    new DiagnosticCodeActionProvider(),
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  );
}
