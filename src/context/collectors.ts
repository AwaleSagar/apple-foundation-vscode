import { basename } from 'node:path';
import * as vscode from 'vscode';
import type { HelperLogger } from '../native/client';
import { parseUnifiedDiffStats } from './diff';
import { getRepoChangeSummary, tryGetGitDiff } from './git';
import { estimateTokens, hashContent, utf8ByteLength } from './packer';
import type { PinnedContextStore } from './pins';
import { formatSymbolOutline, MAX_OUTLINE_LINES, type SymbolInput } from './symbols';
import type { TerminalObserver } from './terminal';
import {
  CONTEXT_PRIORITIES,
  type ContextItem,
  type ContextKind,
  type ContextSnapshot,
  type ContextSource,
  type LineRange,
} from './types';

const MAX_EXCERPT_BYTES = 16 * 1024;
export const MAX_FILE_BYTES = 32 * 1024;
const EXCERPT_RADIUS_LINES = 80;
const DIAGNOSTIC_CURSOR_TOLERANCE_LINES = 2;
const DIAGNOSTIC_SNIPPET_RADIUS_LINES = 3;
const MAX_CURSOR_DIAGNOSTICS = 5;
const MAX_FILE_DIAGNOSTICS = 15;
const DEFAULT_SYMBOL_TIMEOUT_MS = 1_500;

export interface ContextCollectorDependencies {
  readonly pins?: PinnedContextStore | undefined;
  readonly terminalObserver?: TerminalObserver | undefined;
  readonly symbolTimeoutMs?: number | undefined;
  readonly logger?: HelperLogger | undefined;
}

export interface CollectContextOptions {
  readonly conversationId?: string | undefined;
  readonly enabledKinds?: readonly ContextKind[] | undefined;
  readonly enabledItemIds?: ReadonlySet<string> | undefined;
  readonly disabledItemIds?: ReadonlySet<string> | undefined;
  readonly extraItems?: readonly ContextItem[] | undefined;
  readonly source?: { readonly rootUri?: vscode.Uri | undefined } | undefined;
  readonly token?: vscode.CancellationToken | undefined;
}

function relativeDisplayPath(uri: vscode.Uri, fileName?: string): string {
  const rel = vscode.workspace.asRelativePath(uri, false);
  if (rel && rel !== uri.toString()) return rel;
  const fallback = fileName || uri.fsPath || uri.path;
  return basename(fallback) || fallback;
}

function capTextToBytesAroundMiddle(lines: readonly string[], maxBytes: number): string {
  const joined = lines.join('\n');
  if (utf8ByteLength(joined) <= maxBytes) return joined;

  const mid = Math.floor(lines.length / 2);
  let left = mid;
  let right = mid;
  const midLine = lines[mid] ?? '';
  let used = utf8ByteLength(midLine);
  if (used > maxBytes) {
    return Buffer.from(midLine, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  while (left > 0 || right < lines.length - 1) {
    let grew = false;
    if (left > 0) {
      const candidate = lines[left - 1] ?? '';
      const add = utf8ByteLength(candidate) + 1;
      if (used + add <= maxBytes) {
        left -= 1;
        used += add;
        grew = true;
      }
    }
    if (right < lines.length - 1) {
      const candidate = lines[right + 1] ?? '';
      const add = utf8ByteLength(candidate) + 1;
      if (used + add <= maxBytes) {
        right += 1;
        used += add;
        grew = true;
      }
    }
    if (!grew) break;
  }
  return lines.slice(left, right + 1).join('\n');
}

function buildExcerptItem(
  doc: vscode.TextDocument,
  cursorLineZeroBased: number,
  filePath: string,
  priority: number,
  source: ContextSource,
): ContextItem {
  const allLines = doc.getText().split(/\r?\n/);
  const maxLineZero = Math.max(0, allLines.length - 1);
  const clampedCursor = Math.max(0, Math.min(maxLineZero, cursorLineZeroBased));
  const startZero = Math.max(0, clampedCursor - EXCERPT_RADIUS_LINES);
  const endZero = Math.min(maxLineZero, clampedCursor + EXCERPT_RADIUS_LINES);

  const numbered: string[] = [];
  for (let i = startZero; i <= endZero; i++) {
    const lineText = allLines[i];
    if (lineText !== undefined) {
      numbered.push(`${i + 1}: ${lineText}`);
    }
  }
  const content = capTextToBytesAroundMiddle(numbered, MAX_EXCERPT_BYTES);
  const range: LineRange = { startLine: startZero + 1, endLine: endZero + 1 };

  return {
    id: 'auto:excerpt',
    kind: 'excerpt',
    source,
    label: 'Cursor excerpt',
    detail: `${filePath} (L${range.startLine}-${range.endLine} of ${allLines.length})`,
    content,
    languageId: doc.languageId,
    filePath,
    uri: doc.uri.toString(),
    range,
    priority,
    pinned: false,
    enabled: true,
    truncatable: true,
    lazy: false,
    estimatedTokens: estimateTokens(content),
    contentHash: hashContent(content),
  };
}

function buildFileItem(
  doc: vscode.TextDocument,
  filePath: string,
  priority: number,
  source: ContextSource,
  enabled: boolean,
): ContextItem {
  const raw = doc.getText();
  const originalBytes = utf8ByteLength(raw);
  let content = raw;
  let includedBytes = originalBytes;
  let truncated = false;
  if (originalBytes > MAX_FILE_BYTES) {
    const buf = Buffer.from(raw, 'utf8');
    let end = MAX_FILE_BYTES;
    while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    includedBytes = end;
    content = `${buf.subarray(0, end).toString('utf8')}\n[… truncated at 32 KiB …]`;
    truncated = true;
  }

  const fileName = basename(filePath);
  return {
    id: 'auto:file',
    kind: 'file',
    source,
    label: fileName,
    detail: truncated ? `${filePath} (truncated)` : filePath,
    content,
    languageId: doc.languageId,
    filePath,
    uri: doc.uri.toString(),
    priority,
    pinned: false,
    enabled,
    truncatable: true,
    lazy: false,
    estimatedTokens: estimateTokens(content),
    contentHash: hashContent(content),
    meta: {
      kind: 'file',
      truncated,
      originalBytes,
      includedBytes,
      limitBytes: MAX_FILE_BYTES,
      fileName,
    },
  };
}

function severityOrder(severity: vscode.DiagnosticSeverity): number {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 0;
    case vscode.DiagnosticSeverity.Warning:
      return 1;
    case vscode.DiagnosticSeverity.Information:
      return 2;
    case vscode.DiagnosticSeverity.Hint:
      return 3;
  }
}

function severityName(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
  }
}

function formatDiagnosticsContent(
  diagnostics: readonly vscode.Diagnostic[],
  docLines: readonly string[],
  includeSnippet: boolean,
): {
  readonly content: string;
  readonly errorCount: number;
  readonly warningCount: number;
} {
  let errorCount = 0;
  let warningCount = 0;
  const blocks: string[] = [];

  for (const diag of diagnostics) {
    if (diag.severity === vscode.DiagnosticSeverity.Error) errorCount += 1;
    else if (diag.severity === vscode.DiagnosticSeverity.Warning) warningCount += 1;

    const lineOne = diag.range.start.line + 1;
    const colOne = diag.range.start.character + 1;
    const sev = severityName(diag.severity);
    const sourcePrefix = diag.source ? `[${diag.source}] ` : '';
    const header = `L${lineOne}:${colOne} ${sev}: ${sourcePrefix}${diag.message}`;

    if (includeSnippet && docLines.length > 0) {
      const startZero = Math.max(0, diag.range.start.line - DIAGNOSTIC_SNIPPET_RADIUS_LINES);
      const endZero = Math.min(
        docLines.length - 1,
        diag.range.end.line + DIAGNOSTIC_SNIPPET_RADIUS_LINES,
      );
      const snippet: string[] = [];
      for (let i = startZero; i <= endZero; i++) {
        const line = docLines[i];
        if (line !== undefined) {
          const marker = i >= diag.range.start.line && i <= diag.range.end.line ? '>' : ' ';
          snippet.push(`${marker} ${i + 1}: ${line}`);
        }
      }
      blocks.push(`${header}\n${snippet.join('\n')}`);
    } else {
      blocks.push(header);
    }
  }

  return {
    content: blocks.join('\n\n'),
    errorCount,
    warningCount,
  };
}

async function fetchDocumentSymbols(
  uri: vscode.Uri,
  timeoutMs: number,
  token: vscode.CancellationToken | undefined,
  logger: HelperLogger | undefined,
  warnings?: string[],
): Promise<readonly SymbolInput[] | undefined> {
  if (token?.isCancellationRequested) return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelSub: vscode.Disposable | undefined;

  try {
    const queryPromise = Promise.resolve(
      vscode.commands.executeCommand<readonly SymbolInput[] | undefined>(
        'vscode.executeDocumentSymbolProvider',
        uri,
      ),
    ).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      logger?.warn(`Document symbol provider failed for ${uri.toString()}: ${detail}`);
      warnings?.push(`Symbol outline unavailable: ${detail}`);
      return undefined;
    });

    let timedOut = false;
    const timeoutOrCancel = new Promise<readonly SymbolInput[] | undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(undefined);
      }, timeoutMs);
      cancelSub = token?.onCancellationRequested(() => resolve(undefined));
    });

    const result = await Promise.race([queryPromise, timeoutOrCancel]);
    if (timedOut && !token?.isCancellationRequested) {
      logger?.warn(`Document symbol provider timed out after ${timeoutMs}ms for ${uri.toString()}`);
      warnings?.push('Symbol outline timed out.');
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    cancelSub?.dispose();
  }
}

async function buildOutlineItem(
  uri: vscode.Uri,
  filePath: string,
  cursorLine: number | undefined,
  priority: number,
  source: ContextSource,
  timeoutMs: number,
  token: vscode.CancellationToken | undefined,
  logger: HelperLogger | undefined,
  warnings?: string[],
): Promise<ContextItem | undefined> {
  const symbols = await fetchDocumentSymbols(uri, timeoutMs, token, logger, warnings);
  if (token?.isCancellationRequested || !symbols || symbols.length === 0) {
    return undefined;
  }
  const formatted = formatSymbolOutline(symbols, cursorLine, MAX_OUTLINE_LINES);
  if (!formatted.text) return undefined;

  return {
    id: 'auto:outline',
    kind: 'outline',
    source,
    label: 'Symbol outline',
    detail: `${filePath} (${formatted.symbolCount} symbols)`,
    content: formatted.text,
    filePath,
    uri: uri.toString(),
    priority,
    pinned: false,
    enabled: true,
    truncatable: true,
    lazy: false,
    estimatedTokens: estimateTokens(formatted.text),
    contentHash: hashContent(formatted.text),
    meta: {
      kind: 'outline',
      symbolCount: formatted.symbolCount,
      ...(formatted.enclosingSymbol !== undefined
        ? { enclosingSymbol: formatted.enclosingSymbol }
        : {}),
    },
  };
}

/**
 * Passive and on-demand context collector for the sidebar, workflows, and `@apple`.
 *
 * Free-form defaults enable ONLY `selection` and cursor `diagnostics`. Expensive
 * operations (`repo.diff()`, `executeDocumentSymbolProvider`) are never called
 * unless the corresponding chip is enabled/pinned or required by a workflow.
 */
export class ContextCollector {
  private readonly pins: PinnedContextStore | undefined;
  private readonly terminalObserver: TerminalObserver | undefined;
  private readonly symbolTimeoutMs: number;
  private readonly logger: HelperLogger | undefined;

  constructor(deps: ContextCollectorDependencies = {}) {
    this.pins = deps.pins;
    this.terminalObserver = deps.terminalObserver;
    this.symbolTimeoutMs = deps.symbolTimeoutMs ?? DEFAULT_SYMBOL_TIMEOUT_MS;
    this.logger = deps.logger;
  }

  get pinnedStore(): PinnedContextStore | undefined {
    return this.pins;
  }

  async collect(options: CollectContextOptions = {}): Promise<ContextSnapshot> {
    const token = options.token;
    const warnings: string[] = [];
    const items: ContextItem[] = [];
    const capturedAt = Date.now();
    const gitOptions = {
      logger: this.logger,
      onWarning: (msg: string) => warnings.push(msg),
    };

    const editor = vscode.window.activeTextEditor;
    const doc = editor?.document;
    const activeUri = doc?.uri.toString();
    const filePath = doc ? relativeDisplayPath(doc.uri, doc.fileName) : undefined;
    const rawName = doc ? doc.fileName || doc.uri.path : '';
    const fileName = rawName ? basename(rawName) : undefined;
    const languageId = doc?.languageId;
    const cursorLine = editor ? editor.selection.active.line + 1 : undefined;

    const rawSelection =
      editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : undefined;
    const selectionText =
      rawSelection !== undefined && rawSelection.trim() !== '' ? rawSelection : undefined;
    const selectionRange: LineRange | undefined =
      editor && selectionText !== undefined
        ? {
            startLine: editor.selection.start.line + 1,
            endLine: editor.selection.end.line + 1,
          }
        : undefined;

    if (token?.isCancellationRequested) {
      return {
        capturedAt,
        ...(activeUri !== undefined ? { activeUri } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(cursorLine !== undefined ? { cursorLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        hasStagedDiff: false,
        hasUnstagedDiff: false,
        diagnosticCount: 0,
        items: [],
        warnings: ['Context collection cancelled.'],
      };
    }

    const enabledKinds = new Set<ContextKind>(options.enabledKinds ?? []);
    const enabledIds = options.enabledItemIds ?? new Set<string>();
    const disabledIds = options.disabledItemIds ?? new Set<string>();

    const isItemEnabled = (id: string, kind: ContextKind, defaultEnabled: boolean): boolean => {
      if (disabledIds.has(id)) return false;
      if (enabledIds.has(id)) return true;
      if (enabledKinds.has(kind)) return true;
      return defaultEnabled;
    };

    const sourceFor = (kind: ContextKind): ContextSource =>
      enabledKinds.has(kind) ? 'workflow' : 'auto';

    const priorityFor = (kind: ContextKind, base: number): number =>
      enabledKinds.has(kind) ? Math.max(base, CONTEXT_PRIORITIES.workflow) : base;

    // 1. User-pinned items for the active conversation.
    const pinnedEnabledSingletons = new Set<ContextKind>();
    if (this.pins && options.conversationId) {
      const pinnedItems = await this.pins.resolveItems(options.conversationId, token, warnings);
      for (const pin of pinnedItems) {
        const finalPin = disabledIds.has(pin.id) ? { ...pin, enabled: false } : pin;
        items.push(finalPin);
        if (
          finalPin.enabled &&
          (finalPin.kind === 'stagedDiff' ||
            finalPin.kind === 'unstagedDiff' ||
            finalPin.kind === 'terminal')
        ) {
          pinnedEnabledSingletons.add(finalPin.kind);
        }
      }
    }

    if (token?.isCancellationRequested) {
      return {
        capturedAt,
        ...(activeUri !== undefined ? { activeUri } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(cursorLine !== undefined ? { cursorLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        hasStagedDiff: pinnedEnabledSingletons.has('stagedDiff'),
        hasUnstagedDiff: pinnedEnabledSingletons.has('unstagedDiff'),
        diagnosticCount: 0,
        items,
        warnings: [...warnings, 'Context collection cancelled.'],
      };
    }

    let diagnosticCount = 0;

    // 2. Active editor context: selection, cursor/file diagnostics, excerpt, outline, optional full file.
    if (editor && doc && filePath !== undefined) {
      // 2a. Selection (enabled by default when non-empty).
      if (selectionText !== undefined && selectionRange !== undefined) {
        const enabled = isItemEnabled('auto:selection', 'selection', true);
        items.push({
          id: 'auto:selection',
          kind: 'selection',
          source: sourceFor('selection'),
          label: 'Selection',
          detail: `${filePath}:${selectionRange.startLine}-${selectionRange.endLine}`,
          content: selectionText,
          languageId: doc.languageId,
          filePath,
          uri: doc.uri.toString(),
          range: selectionRange,
          priority: CONTEXT_PRIORITIES.selection,
          pinned: false,
          enabled,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(selectionText),
          contentHash: hashContent(selectionText),
        });
      }

      // 2b. Cursor & file diagnostics.
      const rawDiagnostics = vscode.languages.getDiagnostics(doc.uri);
      diagnosticCount = rawDiagnostics.length;
      if (rawDiagnostics.length > 0) {
        const sorted = [...rawDiagnostics].sort((a, b) => {
          const sevDiff = severityOrder(a.severity) - severityOrder(b.severity);
          if (sevDiff !== 0) return sevDiff;
          return a.range.start.line - b.range.start.line;
        });
        const selMinLine =
          Math.min(editor.selection.start.line, editor.selection.active.line) -
          DIAGNOSTIC_CURSOR_TOLERANCE_LINES;
        const selMaxLine =
          Math.max(editor.selection.end.line, editor.selection.active.line) +
          DIAGNOSTIC_CURSOR_TOLERANCE_LINES;

        const cursorDiags: vscode.Diagnostic[] = [];
        const fileDiags: vscode.Diagnostic[] = [];
        for (const diag of sorted) {
          if (diag.range.end.line >= selMinLine && diag.range.start.line <= selMaxLine) {
            cursorDiags.push(diag);
          } else {
            fileDiags.push(diag);
          }
        }

        const docLines = doc.getText().split(/\r?\n/);

        if (cursorDiags.length > 0) {
          const topCursor = cursorDiags.slice(0, MAX_CURSOR_DIAGNOSTICS);
          const formatted = formatDiagnosticsContent(topCursor, docLines, true);
          const enabled = isItemEnabled('auto:diagnostics:cursor', 'diagnostics', true);
          items.push({
            id: 'auto:diagnostics:cursor',
            kind: 'diagnostics',
            source: sourceFor('diagnostics'),
            label: 'Cursor diagnostics',
            detail: `${cursorDiags.length} at cursor`,
            content: formatted.content,
            filePath,
            uri: doc.uri.toString(),
            priority: priorityFor('diagnostics', CONTEXT_PRIORITIES.cursorDiagnostics),
            pinned: false,
            enabled,
            truncatable: false,
            lazy: false,
            estimatedTokens: estimateTokens(formatted.content),
            contentHash: hashContent(formatted.content),
            meta: {
              kind: 'diagnostics',
              scope: 'cursor',
              count: cursorDiags.length,
              errorCount: formatted.errorCount,
              warningCount: formatted.warningCount,
            },
          });
        }

        if (fileDiags.length > 0) {
          const topFile = fileDiags.slice(0, MAX_FILE_DIAGNOSTICS);
          const formatted = formatDiagnosticsContent(topFile, docLines, false);
          // Disabled in free-form chat; auto-enabled for diagnostic workflows only when no cursor diagnostic matched.
          const autoWorkflowEnabled = enabledKinds.has('diagnostics') && cursorDiags.length === 0;
          const enabled =
            !disabledIds.has('auto:diagnostics:file') &&
            (enabledIds.has('auto:diagnostics:file') || autoWorkflowEnabled);
          items.push({
            id: 'auto:diagnostics:file',
            kind: 'diagnostics',
            source: autoWorkflowEnabled ? 'workflow' : 'auto',
            label: 'File diagnostics',
            detail: `${fileDiags.length} in ${fileName ?? filePath}`,
            content: formatted.content,
            filePath,
            uri: doc.uri.toString(),
            priority: autoWorkflowEnabled
              ? Math.max(CONTEXT_PRIORITIES.fileDiagnostics, CONTEXT_PRIORITIES.workflow)
              : CONTEXT_PRIORITIES.fileDiagnostics,
            pinned: false,
            enabled,
            truncatable: true,
            lazy: false,
            estimatedTokens: estimateTokens(formatted.content),
            contentHash: hashContent(formatted.content),
            meta: {
              kind: 'diagnostics',
              scope: 'file',
              count: fileDiags.length,
              errorCount: formatted.errorCount,
              warningCount: formatted.warningCount,
            },
          });
        }
      }

      // 2c. Cursor-centred excerpt (disabled/lazy by default in free-form chat).
      const excerptEnabled = isItemEnabled('auto:excerpt', 'excerpt', false);
      if (excerptEnabled) {
        items.push(
          buildExcerptItem(
            doc,
            editor.selection.active.line,
            filePath,
            priorityFor('excerpt', CONTEXT_PRIORITIES.excerpt),
            sourceFor('excerpt'),
          ),
        );
      } else {
        items.push({
          id: 'auto:excerpt',
          kind: 'excerpt',
          source: 'auto',
          label: 'Cursor excerpt',
          detail: filePath,
          content: '',
          languageId: doc.languageId,
          filePath,
          uri: doc.uri.toString(),
          priority: CONTEXT_PRIORITIES.excerpt,
          pinned: false,
          enabled: false,
          truncatable: true,
          lazy: true,
          estimatedTokens: 0,
        });
      }

      // 2d. Document symbol outline (NEVER executes symbol provider unless enabled/required).
      const outlineEnabled = isItemEnabled('auto:outline', 'outline', false);
      if (outlineEnabled) {
        const outlineItem = await buildOutlineItem(
          doc.uri,
          filePath,
          cursorLine,
          priorityFor('outline', CONTEXT_PRIORITIES.outline),
          sourceFor('outline'),
          this.symbolTimeoutMs,
          token,
          this.logger,
          warnings,
        );
        if (outlineItem) items.push(outlineItem);
      } else {
        items.push({
          id: 'auto:outline',
          kind: 'outline',
          source: 'auto',
          label: 'Symbol outline',
          detail: filePath,
          content: '',
          filePath,
          uri: doc.uri.toString(),
          priority: CONTEXT_PRIORITIES.outline,
          pinned: false,
          enabled: false,
          truncatable: true,
          lazy: true,
          estimatedTokens: 0,
        });
      }

      // 2e. Full document content (only emitted when requested by workflow or explicitly enabled).
      if (enabledKinds.has('file') || enabledIds.has('auto:file')) {
        const fileEnabled = !disabledIds.has('auto:file');
        items.push(
          buildFileItem(
            doc,
            filePath,
            priorityFor('file', CONTEXT_PRIORITIES.file),
            sourceFor('file'),
            fileEnabled,
          ),
        );
      }
    }

    if (token?.isCancellationRequested) {
      return {
        capturedAt,
        ...(activeUri !== undefined ? { activeUri } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(cursorLine !== undefined ? { cursorLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        hasStagedDiff: pinnedEnabledSingletons.has('stagedDiff'),
        hasUnstagedDiff: pinnedEnabledSingletons.has('unstagedDiff'),
        diagnosticCount,
        items,
        warnings: [...warnings, 'Context collection cancelled.'],
      };
    }

    // 3. Recent terminal output (suppressed when already pinned+enabled; disabled by default in free-form chat).
    if (!pinnedEnabledSingletons.has('terminal')) {
      const termSnap =
        this.terminalObserver?.getSnapshot() ?? this.terminalObserver?.getLatestSnapshot();
      if (termSnap && (termSnap.output.trim() !== '' || termSnap.commandLine.trim() !== '')) {
        const termEnabled = isItemEnabled('auto:terminal', 'terminal', false);
        const detailParts: string[] = [];
        if (termSnap.exitCode !== undefined) detailParts.push(`exit ${termSnap.exitCode}`);
        if (termSnap.truncated) detailParts.push('truncated');

        items.push({
          id: 'auto:terminal',
          kind: 'terminal',
          source: sourceFor('terminal'),
          label: termSnap.commandLine ? `Terminal: ${termSnap.commandLine}` : 'Terminal',
          ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
          content: termSnap.output,
          priority: priorityFor('terminal', CONTEXT_PRIORITIES.terminal),
          pinned: false,
          enabled: termEnabled,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(termSnap.output),
          contentHash: hashContent(termSnap.output),
          meta: {
            kind: 'terminal',
            terminalName: termSnap.terminalName,
            commandLine: termSnap.commandLine,
            ...(termSnap.exitCode !== undefined ? { exitCode: termSnap.exitCode } : {}),
            ...(termSnap.cwd !== undefined ? { cwd: termSnap.cwd } : {}),
            truncated: termSnap.truncated,
          },
        });
      }
    }

    // 4. Staged & unstaged git diff chips (cheap repo.state check; NEVER calls repo.diff() unless enabled/required).
    const repoSummary = await getRepoChangeSummary(options.source, gitOptions);
    let hasStagedDiff =
      pinnedEnabledSingletons.has('stagedDiff') || (repoSummary?.stagedCount ?? 0) > 0;
    let hasUnstagedDiff =
      pinnedEnabledSingletons.has('unstagedDiff') || (repoSummary?.unstagedCount ?? 0) > 0;

    if (token?.isCancellationRequested) {
      return {
        capturedAt,
        ...(activeUri !== undefined ? { activeUri } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(cursorLine !== undefined ? { cursorLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        hasStagedDiff,
        hasUnstagedDiff,
        diagnosticCount,
        items,
        warnings: [...warnings, 'Context collection cancelled.'],
      };
    }

    if (!pinnedEnabledSingletons.has('stagedDiff')) {
      const stagedEnabled = isItemEnabled('auto:stagedDiff', 'stagedDiff', false);
      if (stagedEnabled) {
        const stagedDiff = await tryGetGitDiff(true, options.source, gitOptions);
        if (stagedDiff) {
          hasStagedDiff = true;
          const stats = parseUnifiedDiffStats(stagedDiff.diff);
          items.push({
            id: 'auto:stagedDiff',
            kind: 'stagedDiff',
            source: sourceFor('stagedDiff'),
            label: 'Staged diff',
            detail: stats.summary,
            content: stagedDiff.diff,
            languageId: 'diff',
            priority: priorityFor('stagedDiff', CONTEXT_PRIORITIES.stagedDiff),
            pinned: false,
            enabled: true,
            truncatable: true,
            lazy: false,
            estimatedTokens: estimateTokens(stagedDiff.diff),
            contentHash: hashContent(stagedDiff.diff),
            meta: {
              kind: 'diff',
              repoRoot: stagedDiff.repoRoot,
              staged: true,
              files: stats.files,
              totalAdded: stats.totalAdded,
              totalDeleted: stats.totalDeleted,
            },
          });
        }
      } else if (repoSummary && repoSummary.stagedCount > 0) {
        const unit = repoSummary.stagedCount === 1 ? 'file' : 'files';
        items.push({
          id: 'auto:stagedDiff',
          kind: 'stagedDiff',
          source: 'auto',
          label: 'Staged diff',
          detail: `${repoSummary.stagedCount} ${unit}`,
          content: '',
          languageId: 'diff',
          priority: CONTEXT_PRIORITIES.stagedDiff,
          pinned: false,
          enabled: false,
          truncatable: true,
          lazy: true,
          estimatedTokens: 0,
        });
      }
    }

    if (token?.isCancellationRequested) {
      return {
        capturedAt,
        ...(activeUri !== undefined ? { activeUri } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(cursorLine !== undefined ? { cursorLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        hasStagedDiff,
        hasUnstagedDiff,
        diagnosticCount,
        items,
        warnings: [...warnings, 'Context collection cancelled.'],
      };
    }

    if (!pinnedEnabledSingletons.has('unstagedDiff')) {
      const unstagedEnabled = isItemEnabled('auto:unstagedDiff', 'unstagedDiff', false);
      if (unstagedEnabled) {
        const unstagedDiff = await tryGetGitDiff(false, options.source, gitOptions);
        if (unstagedDiff) {
          hasUnstagedDiff = true;
          const stats = parseUnifiedDiffStats(unstagedDiff.diff);
          items.push({
            id: 'auto:unstagedDiff',
            kind: 'unstagedDiff',
            source: sourceFor('unstagedDiff'),
            label: 'Unstaged diff',
            detail: stats.summary,
            content: unstagedDiff.diff,
            languageId: 'diff',
            priority: priorityFor('unstagedDiff', CONTEXT_PRIORITIES.unstagedDiff),
            pinned: false,
            enabled: true,
            truncatable: true,
            lazy: false,
            estimatedTokens: estimateTokens(unstagedDiff.diff),
            contentHash: hashContent(unstagedDiff.diff),
            meta: {
              kind: 'diff',
              repoRoot: unstagedDiff.repoRoot,
              staged: false,
              files: stats.files,
              totalAdded: stats.totalAdded,
              totalDeleted: stats.totalDeleted,
            },
          });
        }
      } else if (repoSummary && repoSummary.unstagedCount > 0) {
        const unit = repoSummary.unstagedCount === 1 ? 'file' : 'files';
        items.push({
          id: 'auto:unstagedDiff',
          kind: 'unstagedDiff',
          source: 'auto',
          label: 'Unstaged diff',
          detail: `${repoSummary.unstagedCount} ${unit}`,
          content: '',
          languageId: 'diff',
          priority: CONTEXT_PRIORITIES.unstagedDiff,
          pinned: false,
          enabled: false,
          truncatable: true,
          lazy: true,
          estimatedTokens: 0,
        });
      }
    }

    // 5. Merge any explicit extra items (such as `@apple` `request.references`).
    if (options.extraItems) {
      const existingIds = new Set(items.map((item) => item.id));
      for (const extra of options.extraItems) {
        if (!existingIds.has(extra.id)) {
          items.push(extra);
          existingIds.add(extra.id);
        }
      }
    }

    return {
      capturedAt,
      ...(activeUri !== undefined ? { activeUri } : {}),
      ...(fileName !== undefined ? { fileName } : {}),
      ...(filePath !== undefined ? { filePath } : {}),
      ...(languageId !== undefined ? { languageId } : {}),
      ...(cursorLine !== undefined ? { cursorLine } : {}),
      ...(selectionText !== undefined ? { selectionText } : {}),
      ...(selectionRange !== undefined ? { selectionRange } : {}),
      hasStagedDiff,
      hasUnstagedDiff,
      diagnosticCount,
      items,
      warnings,
    };
  }

  /**
   * Materialize a lazy chip item (`excerpt`, `outline`, `stagedDiff`, `unstagedDiff`,
   * `file`, `terminal`) on demand when toggled on or required by a workflow.
   */
  async materializeChip(
    item: ContextItem,
    options: Pick<CollectContextOptions, 'source' | 'token'> = {},
  ): Promise<ContextItem> {
    if (options.token?.isCancellationRequested) return item;
    if (!item.lazy && item.content.length > 0) {
      return item.enabled ? item : { ...item, enabled: true };
    }

    switch (item.kind) {
      case 'excerpt': {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return { ...item, enabled: false, lazy: false };
        const filePath =
          item.filePath ?? relativeDisplayPath(editor.document.uri, editor.document.fileName);
        return buildExcerptItem(
          editor.document,
          editor.selection.active.line,
          filePath,
          item.priority,
          item.source,
        );
      }

      case 'outline': {
        const editor = vscode.window.activeTextEditor;
        const targetUri = item.uri ? vscode.Uri.parse(item.uri) : editor?.document.uri;
        if (!targetUri) return { ...item, enabled: false, lazy: false };
        const filePath = item.filePath ?? relativeDisplayPath(targetUri);
        const cursorLine =
          editor && editor.document.uri.toString() === targetUri.toString()
            ? editor.selection.active.line + 1
            : undefined;
        const outline = await buildOutlineItem(
          targetUri,
          filePath,
          cursorLine,
          item.priority,
          item.source,
          this.symbolTimeoutMs,
          options.token,
          this.logger,
        );
        return outline ?? { ...item, enabled: false, lazy: false };
      }

      case 'stagedDiff':
      case 'unstagedDiff': {
        const staged = item.kind === 'stagedDiff';
        const diffResult = await tryGetGitDiff(staged, options.source, { logger: this.logger });
        if (!diffResult) return { ...item, enabled: false, lazy: false };
        const stats = parseUnifiedDiffStats(diffResult.diff);
        return {
          ...item,
          detail: stats.summary,
          content: diffResult.diff,
          languageId: 'diff',
          enabled: true,
          lazy: false,
          estimatedTokens: estimateTokens(diffResult.diff),
          contentHash: hashContent(diffResult.diff),
          meta: {
            kind: 'diff',
            repoRoot: diffResult.repoRoot,
            staged,
            files: stats.files,
            totalAdded: stats.totalAdded,
            totalDeleted: stats.totalDeleted,
          },
        };
      }

      case 'file': {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return { ...item, enabled: false, lazy: false };
        const filePath =
          item.filePath ?? relativeDisplayPath(editor.document.uri, editor.document.fileName);
        return buildFileItem(editor.document, filePath, item.priority, item.source, true);
      }

      case 'terminal': {
        const snap =
          this.terminalObserver?.getSnapshot() ?? this.terminalObserver?.getLatestSnapshot();
        if (!snap) return { ...item, enabled: false, lazy: false };
        return {
          ...item,
          content: snap.output,
          enabled: true,
          lazy: false,
          estimatedTokens: estimateTokens(snap.output),
          contentHash: hashContent(snap.output),
        };
      }

      default:
        return { ...item, enabled: true, lazy: false };
    }
  }
}
