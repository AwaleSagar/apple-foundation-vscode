import { basename } from 'node:path';
import * as vscode from 'vscode';
import {
  CONTEXT_PRIORITIES,
  type ContextCollector,
  type ContextItem,
  type ContextSnapshot,
  estimateTokens,
  hashContent,
  type TerminalObserver,
} from '../context';
import { readLimits } from '../core/config';
import { type ProposalReview, proposalScheme } from '../inline/proposal';
import type { NativeClient } from '../native/client';
import type { LocalChat } from '../ui/localChat';
import type { PinTarget } from '../ui/protocol';
import {
  fenceBlock,
  type PromptLibraryService,
  type SlashCommandInfo,
  type WorkflowRegistry,
} from '../workflows';
import { registerEditorContextKeys } from './contextKeys';
import { registerDiagnosticCodeActions, selectPrimaryDiagnostic } from './diagnosticCodeActions';

export interface EditorIntegrationsDependencies {
  readonly client: Pick<NativeClient, 'status'>;
  readonly chat: Pick<LocalChat, 'run' | 'focus' | 'pinContext' | 'clearAllHistory'>;
  readonly workflows: Pick<WorkflowRegistry, 'run' | 'listSlashCommands'>;
  readonly contextCollector: Pick<ContextCollector, 'collect'>;
  readonly proposalReview: Pick<ProposalReview, 'generate'>;
  readonly promptLibrary?: Pick<PromptLibraryService, 'workspacePromptsBlockedByTrust'> | undefined;
  readonly terminalObserver: Pick<
    TerminalObserver,
    'onDidChange' | 'getSnapshot' | 'getLatestSnapshot'
  >;
}

const DIAGNOSTIC_CURSOR_TOLERANCE_LINES = 2;
export const TEST_DRAFT_HEADER_TEXT =
  'Draft tests from Local Chat (on-device). Check each expected value.';

const HASH_COMMENT_LANGUAGES = new Set([
  'python',
  'ruby',
  'shellscript',
  'perl',
  'r',
  'yaml',
  'toml',
  'makefile',
  'elixir',
]);

const DASH_COMMENT_LANGUAGES = new Set(['lua', 'sql', 'haskell', 'elm', 'ada']);

export function commentPrefixForLanguage(languageId: string): string {
  const normalized = languageId.trim().toLowerCase();
  if (HASH_COMMENT_LANGUAGES.has(normalized)) return '#';
  if (DASH_COMMENT_LANGUAGES.has(normalized)) return '--';
  return '//';
}

export function prependTestDraftHeader(content: string, languageId: string): string {
  const trimmed = content.trimStart();
  if (trimmed.includes(TEST_DRAFT_HEADER_TEXT)) {
    return content;
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const header = `${commentPrefixForLanguage(languageId)} ${TEST_DRAFT_HEADER_TEXT}`;
  if (trimmed.startsWith('#!')) {
    const firstBreak = content.indexOf('\n');
    if (firstBreak === -1) return `${content}${eol}${header}`;
    return `${content.slice(0, firstBreak + 1)}${header}${eol}${content.slice(firstBreak + 1)}`;
  }
  return `${header}${eol}${content}`;
}

function severityLabel(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'diagnostic';
  }
}

function formatDiagnosticSummary(doc: vscode.TextDocument, diag: vscode.Diagnostic): string {
  const file = basename(doc.fileName || doc.uri.path) || doc.uri.path;
  const line = diag.range.start.line + 1;
  const col = diag.range.start.character + 1;
  const sev = severityLabel(diag.severity);
  const source = diag.source ? `[${diag.source}] ` : '';
  return `${file}:${line}:${col} ${sev}: ${source}${diag.message}`;
}

function pickEditorDiagnostic(
  doc: vscode.TextDocument,
  diagnostics: readonly vscode.Diagnostic[],
): vscode.Diagnostic | undefined {
  if (diagnostics.length === 0) return undefined;
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor && activeEditor.document.uri.toString() === doc.uri.toString()) {
    const minLine =
      Math.min(activeEditor.selection.start.line, activeEditor.selection.active.line) -
      DIAGNOSTIC_CURSOR_TOLERANCE_LINES;
    const maxLine =
      Math.max(activeEditor.selection.end.line, activeEditor.selection.active.line) +
      DIAGNOSTIC_CURSOR_TOLERANCE_LINES;
    const nearCursor = diagnostics.filter(
      (diag) => diag.range.end.line >= minLine && diag.range.start.line <= maxLine,
    );
    const cursorPrimary = selectPrimaryDiagnostic(nearCursor);
    if (cursorPrimary) return cursorPrimary;
  }
  return selectPrimaryDiagnostic(diagnostics);
}

async function resolveTargetDocument(uri?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  if (uri) {
    const active = vscode.window.activeTextEditor?.document;
    if (active && active.uri.toString() === uri.toString()) return active;
    const visible = vscode.window.visibleTextEditors.find(
      (editor) => editor.document.uri.toString() === uri.toString(),
    );
    if (visible) return visible.document;
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      return undefined;
    }
  }
  return vscode.window.activeTextEditor?.document;
}

function computeFixRange(doc: vscode.TextDocument, diag: vscode.Diagnostic): vscode.Range {
  const lastLineIndex = Math.max(0, doc.lineCount - 1);
  const startLine = Math.max(0, Math.min(lastLineIndex, diag.range.start.line - 1));
  const endLine = Math.max(startLine, Math.min(lastLineIndex, diag.range.end.line + 1));
  const endChar = doc.lineAt(endLine).range.end.character;
  return new vscode.Range(startLine, 0, endLine, endChar);
}

function patchFixSnapshot(
  base: ContextSnapshot,
  doc: vscode.TextDocument,
  targetRange: vscode.Range,
  diagnostic: vscode.Diagnostic,
): { readonly snapshot: ContextSnapshot; readonly extraItems: ContextItem[] } {
  const targetText = doc.getText(targetRange);
  const fileName = basename(doc.fileName || doc.uri.path) || doc.uri.path;
  const lineRange = {
    startLine: targetRange.start.line + 1,
    endLine: targetRange.end.line + 1,
  };
  const selectionItem: ContextItem = {
    id: 'auto:selection',
    kind: 'selection',
    source: 'workflow',
    label: 'Target code',
    detail: `${fileName}:${lineRange.startLine}-${lineRange.endLine}`,
    content: targetText,
    languageId: doc.languageId,
    filePath: fileName,
    uri: doc.uri.toString(),
    range: lineRange,
    priority: CONTEXT_PRIORITIES.selection,
    pinned: false,
    enabled: true,
    truncatable: true,
    lazy: false,
    estimatedTokens: estimateTokens(targetText),
    contentHash: hashContent(targetText),
  };

  const docUri = doc.uri.toString();
  const filteredItems = base.items.filter(
    (item) => item.id !== 'auto:selection' && (item.pinned || !item.uri || item.uri === docUri),
  );
  filteredItems.unshift(selectionItem);

  const extraItems: ContextItem[] = [];
  const hasMatchingDiagnostic = filteredItems.some(
    (item) => item.kind === 'diagnostics' && item.uri === docUri && item.content.trim() !== '',
  );
  if (!hasMatchingDiagnostic) {
    const diagText = formatDiagnosticSummary(doc, diagnostic);
    extraItems.push({
      id: 'workflow:fix-diagnostic',
      kind: 'diagnostics',
      source: 'workflow',
      label: 'Target diagnostic',
      detail: `${fileName}:${diagnostic.range.start.line + 1}`,
      content: diagText,
      filePath: fileName,
      uri: docUri,
      priority: CONTEXT_PRIORITIES.workflow,
      pinned: false,
      enabled: true,
      truncatable: false,
      lazy: false,
      estimatedTokens: estimateTokens(diagText),
      contentHash: hashContent(diagText),
    });
  }

  return {
    snapshot: {
      ...base,
      activeUri: docUri,
      fileName,
      filePath: base.filePath ?? fileName,
      languageId: doc.languageId,
      selectionText: targetText,
      selectionRange: lineRange,
      diagnosticCount: Math.max(base.diagnosticCount, 1),
      items: filteredItems,
    },
    extraItems,
  };
}

export function registerEditorIntegrations(
  deps: EditorIntegrationsDependencies,
): vscode.Disposable {
  const fixDiagnostic = async (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) => {
    const doc = await resolveTargetDocument(uri);
    if (!doc) {
      void vscode.window.showInformationMessage('Open a file with a diagnostic to propose a fix.');
      return undefined;
    }
    if (
      doc.uri.scheme === proposalScheme ||
      vscode.workspace.fs.isWritableFileSystem(doc.uri.scheme) === false
    ) {
      void vscode.window.showInformationMessage('Cannot propose fixes in a read-only document.');
      return undefined;
    }
    const targetDiag =
      diagnostic ?? pickEditorDiagnostic(doc, vscode.languages.getDiagnostics(doc.uri));
    if (!targetDiag) {
      void vscode.window.showInformationMessage('No diagnostics found in the active file.');
      return undefined;
    }

    const targetRange = computeFixRange(doc, targetDiag);
    const label = `Proposed fix (L${targetDiag.range.start.line + 1})`;
    const diagPrompt = formatDiagnosticSummary(doc, targetDiag);

    return deps.proposalReview.generate(
      { document: doc, version: doc.version, range: targetRange },
      label,
      async (deviceContext, token) => {
        const collected = await deps.contextCollector.collect({
          enabledKinds: ['diagnostics', 'excerpt', 'outline'],
          token,
        });
        if (token.isCancellationRequested) throw new Error('Cancelled.');
        const { snapshot, extraItems } = patchFixSnapshot(collected, doc, targetRange, targetDiag);
        const result = await deps.workflows.run(
          {
            workflowId: 'fix',
            prompt: diagPrompt,
            snapshot,
            extraItems,
            deviceContext,
            limits: readLimits(),
          },
          token,
        );
        return doc.eol === vscode.EndOfLine.CRLF
          ? result.text.replace(/\r?\n/g, '\r\n')
          : result.text;
      },
    );
  };

  const explainError = async (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) => {
    const targetDoc = await resolveTargetDocument(uri);
    if (diagnostic && targetDoc) {
      return deps.chat.run('explain-error', formatDiagnosticSummary(targetDoc, diagnostic));
    }
    if (targetDoc && targetDoc.uri.scheme !== proposalScheme) {
      const diag = pickEditorDiagnostic(targetDoc, vscode.languages.getDiagnostics(targetDoc.uri));
      if (diag) {
        return deps.chat.run('explain-error', formatDiagnosticSummary(targetDoc, diag));
      }
    }

    const termSnap =
      deps.terminalObserver.getSnapshot() ?? deps.terminalObserver.getLatestSnapshot();
    if (termSnap && termSnap.exitCode !== undefined && termSnap.exitCode !== 0) {
      const prompt = termSnap.commandLine
        ? `Explain why \`${termSnap.commandLine}\` exited with code ${termSnap.exitCode}.`
        : `Explain the failed terminal command (exit ${termSnap.exitCode}).`;
      return deps.chat.run('explain-error', prompt);
    }

    const activeEditor = vscode.window.activeTextEditor;
    if (
      activeEditor &&
      activeEditor.document.uri.scheme !== proposalScheme &&
      !activeEditor.selection.isEmpty &&
      activeEditor.document.getText(activeEditor.selection).trim()
    ) {
      return deps.chat.run('explain-error', '');
    }

    const pasted = await vscode.window.showInputBox({
      title: 'Local Chat · Explain error',
      prompt: 'Paste an error message or stack trace to explain',
    });
    if (!pasted?.trim()) return undefined;
    return deps.chat.run('explain-error', pasted.trim());
  };

  const reviewStaged = (source?: vscode.SourceControl) => deps.chat.run('review', '', source);

  const generateTests = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme === proposalScheme) {
      void vscode.window.showInformationMessage(
        'Open a source file or select code to generate unit tests.',
      );
      return undefined;
    }

    try {
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Generating unit tests on your Mac…',
          cancellable: true,
        },
        async (_progress, token) => {
          const status = await deps.client.status(token);
          if (token.isCancellationRequested) return undefined;
          if (status.reason) {
            void vscode.window.showWarningMessage(status.reason);
            return undefined;
          }

          const snapshot = await deps.contextCollector.collect({
            enabledKinds: ['selection', 'excerpt', 'outline'],
            token,
          });
          if (token.isCancellationRequested) return undefined;

          const result = await deps.workflows.run(
            {
              workflowId: 'tests',
              snapshot,
              deviceContext: { context: status.context, exact: status.exact },
              limits: readLimits(),
            },
            token,
          );
          if (token.isCancellationRequested || !result.text.trim()) return undefined;

          const testDoc = await vscode.workspace.openTextDocument({
            language: editor.document.languageId,
            content: prependTestDraftHeader(result.text, editor.document.languageId),
          });
          await vscode.window.showTextDocument(testDoc, { preview: false });
          return testDoc;
        },
      );
    } catch (error) {
      if (!(error instanceof Error && error.message === 'Cancelled.')) {
        void vscode.window.showWarningMessage(
          error instanceof Error ? error.message : String(error),
        );
      }
      return undefined;
    }
  };

  const suggestNames = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme === proposalScheme) {
      void vscode.window.showInformationMessage(
        'Open a source file or select an identifier to suggest names.',
      );
      return undefined;
    }
    return deps.chat.run('name');
  };

  const summarizeFile = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme === proposalScheme) {
      void vscode.window.showInformationMessage('Open a file to summarize it.');
      return undefined;
    }
    return deps.chat.run('summarize');
  };

  const explainTerminalOutput = async (terminal?: vscode.Terminal) => {
    const targetTerminal = terminal ?? vscode.window.activeTerminal;
    const snapshot =
      deps.terminalObserver.getSnapshot(targetTerminal) ??
      (terminal ? undefined : deps.terminalObserver.getLatestSnapshot());

    if (!snapshot || (!snapshot.output.trim() && !snapshot.commandLine.trim())) {
      const choice = await vscode.window.showInformationMessage(
        'No terminal output has been captured yet. Run a command in a terminal with VS Code shell integration enabled, or paste the error into Local Chat.',
        'Open Local Chat',
      );
      if (choice === 'Open Local Chat') {
        await deps.chat.focus();
      }
      return undefined;
    }

    const activeSnapshot = deps.terminalObserver.getSnapshot();
    const isActiveSnapshot =
      activeSnapshot !== undefined &&
      activeSnapshot.terminalId === snapshot.terminalId &&
      activeSnapshot.updatedAt === snapshot.updatedAt &&
      activeSnapshot.commandLine === snapshot.commandLine &&
      activeSnapshot.output === snapshot.output;

    const exitLabel = snapshot.exitCode !== undefined ? ` (exit ${snapshot.exitCode})` : '';
    const summaryPrompt = snapshot.commandLine
      ? `Explain the terminal output from \`${snapshot.commandLine}\`${exitLabel}.`
      : `Explain the terminal output from ${snapshot.terminalName}${exitLabel}.`;

    const autoEnabledByExplainError =
      isActiveSnapshot && snapshot.exitCode !== undefined && snapshot.exitCode !== 0;
    const prompt = autoEnabledByExplainError
      ? summaryPrompt
      : `${summaryPrompt}\n\n${fenceBlock(
          `Terminal output (${snapshot.commandLine || snapshot.terminalName}${exitLabel})`,
          snapshot.output,
        )}`;

    return deps.chat.run('explain-error', prompt);
  };

  const runPrompt = async () => {
    const commands = deps.workflows.listSlashCommands();
    if (commands.length === 0) {
      void vscode.window.showInformationMessage('No prompts or workflows are available.');
      return undefined;
    }

    type PromptPick = vscode.QuickPickItem & { readonly slash: SlashCommandInfo };
    const picks: PromptPick[] = commands.map((slash) => ({
      label: `/${slash.command}`,
      description: slash.title,
      detail:
        slash.source === 'workspace-file'
          ? `${slash.description} · Workspace prompt`
          : slash.source === 'user-setting'
            ? `${slash.description} · User prompt`
            : slash.description,
      slash,
    }));

    const placeHolder = deps.promptLibrary?.workspacePromptsBlockedByTrust
      ? 'Choose a workflow or user prompt (workspace .localchat/prompts disabled until trusted)'
      : 'Choose a workflow or custom prompt';

    const choice = await vscode.window.showQuickPick(picks, { placeHolder });
    if (!choice) return undefined;

    if (choice.slash.id === 'fix') {
      return fixDiagnostic();
    }
    if (choice.slash.id === 'tests') {
      return generateTests();
    }
    return deps.chat.run(choice.slash.id);
  };

  const pinContext = (target?: PinTarget) => deps.chat.pinContext(target);

  const clearHistory = async (options?: boolean | { readonly confirm?: boolean | undefined }) => {
    const skipConfirm =
      options === false ||
      (typeof options === 'object' && options !== null && options.confirm === false);

    if (!skipConfirm) {
      const choice = await vscode.window.showWarningMessage(
        'Clear all saved Local Chat conversations for this workspace?',
        { modal: true },
        'Clear History',
      );
      if (choice !== 'Clear History') return false;
    }

    await deps.chat.clearAllHistory();
    return true;
  };

  return vscode.Disposable.from(
    registerDiagnosticCodeActions(),
    registerEditorContextKeys(deps.terminalObserver),
    vscode.commands.registerCommand('appleFoundation.fixDiagnostic', fixDiagnostic),
    vscode.commands.registerCommand('appleFoundation.explainError', explainError),
    vscode.commands.registerCommand('appleFoundation.reviewStaged', reviewStaged),
    vscode.commands.registerCommand('appleFoundation.generateTests', generateTests),
    vscode.commands.registerCommand('appleFoundation.suggestNames', suggestNames),
    vscode.commands.registerCommand('appleFoundation.summarizeFile', summarizeFile),
    vscode.commands.registerCommand('appleFoundation.explainTerminalOutput', explainTerminalOutput),
    vscode.commands.registerCommand('appleFoundation.runPrompt', runPrompt),
    vscode.commands.registerCommand('appleFoundation.pinContext', pinContext),
    vscode.commands.registerCommand('appleFoundation.clearHistory', clearHistory),
  );
}
