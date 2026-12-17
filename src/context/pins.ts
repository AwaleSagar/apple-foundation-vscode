import { basename } from 'node:path';
import * as vscode from 'vscode';
import type { HelperLogger } from '../native/client';
import { parseUnifiedDiffStats } from './diff';
import { tryGetGitDiff } from './git';
import { estimateTokens, hashContent, utf8ByteLength } from './packer';
import type { TerminalExecutionSnapshot } from './terminalBuffer';
import { CONTEXT_PRIORITIES, type ContextItem, type LineRange } from './types';

export const MAX_PINS_BYTES_PER_CONVERSATION = 8 * 1024;
export const MAX_PINNED_FILE_BYTES = 32 * 1024;
const MAX_INLINE_PIN_CONTENT_BYTES = 3 * 1024;

export type PinDescriptor =
  | {
      readonly id: string;
      readonly kind: 'selection';
      readonly label: string;
      readonly uri?: string | undefined;
      readonly filePath?: string | undefined;
      readonly languageId?: string | undefined;
      readonly range?: LineRange | undefined;
      readonly content: string;
    }
  | {
      readonly id: string;
      readonly kind: 'file';
      readonly label: string;
      readonly uri: string;
      readonly filePath?: string | undefined;
      readonly languageId?: string | undefined;
      readonly range?: LineRange | undefined;
    }
  | {
      readonly id: string;
      readonly kind: 'symbol';
      readonly label: string;
      readonly uri: string;
      readonly filePath?: string | undefined;
      readonly languageId?: string | undefined;
      readonly range: LineRange;
    }
  | {
      readonly id: string;
      readonly kind: 'stagedDiff' | 'unstagedDiff';
      readonly label: string;
      readonly repoRoot?: string | undefined;
    }
  | {
      readonly id: string;
      readonly kind: 'diagnostics';
      readonly label: string;
      readonly uri?: string | undefined;
    }
  | {
      readonly id: string;
      readonly kind: 'terminal';
      readonly label: string;
      readonly terminalName?: string | undefined;
      readonly commandLine?: string | undefined;
      readonly exitCode?: number | undefined;
      readonly content: string;
    };

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

interface RawObject {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly label?: unknown;
  readonly content?: unknown;
  readonly uri?: unknown;
  readonly filePath?: unknown;
  readonly languageId?: unknown;
  readonly range?: unknown;
  readonly repoRoot?: unknown;
  readonly terminalName?: unknown;
  readonly commandLine?: unknown;
  readonly exitCode?: unknown;
  readonly startLine?: unknown;
  readonly endLine?: unknown;
}

function isRecord(value: unknown): value is RawObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLineRange(value: unknown): LineRange | undefined {
  if (!isRecord(value)) return undefined;
  const startLine = value.startLine;
  const endLine = value.endLine;
  if (
    typeof startLine !== 'number' ||
    typeof endLine !== 'number' ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return undefined;
  }
  return { startLine, endLine };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parsePinDescriptor(raw: unknown): PinDescriptor | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw.id;
  const kind = raw.kind;
  const label = raw.label;
  if (typeof id !== 'string' || !id || typeof kind !== 'string' || typeof label !== 'string') {
    return undefined;
  }

  switch (kind) {
    case 'selection': {
      const content = raw.content;
      if (typeof content !== 'string') return undefined;
      const uri = optionalString(raw.uri);
      const filePath = optionalString(raw.filePath);
      const languageId = optionalString(raw.languageId);
      const range = parseLineRange(raw.range);
      return {
        id,
        kind: 'selection',
        label,
        ...(uri !== undefined ? { uri } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(range !== undefined ? { range } : {}),
        content: truncateUtf8Bytes(content, MAX_INLINE_PIN_CONTENT_BYTES).text,
      };
    }
    case 'file': {
      const uri = raw.uri;
      if (typeof uri !== 'string' || !uri) return undefined;
      const filePath = optionalString(raw.filePath);
      const languageId = optionalString(raw.languageId);
      const range = parseLineRange(raw.range);
      return {
        id,
        kind: 'file',
        label,
        uri,
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(range !== undefined ? { range } : {}),
      };
    }
    case 'symbol': {
      const uri = raw.uri;
      const range = parseLineRange(raw.range);
      if (typeof uri !== 'string' || !uri || !range) return undefined;
      const filePath = optionalString(raw.filePath);
      const languageId = optionalString(raw.languageId);
      return {
        id,
        kind: 'symbol',
        label,
        uri,
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        range,
      };
    }
    case 'stagedDiff':
    case 'unstagedDiff': {
      const repoRoot = optionalString(raw.repoRoot);
      return {
        id,
        kind,
        label,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
      };
    }
    case 'diagnostics': {
      const uri = optionalString(raw.uri);
      return {
        id,
        kind: 'diagnostics',
        label,
        ...(uri !== undefined ? { uri } : {}),
      };
    }
    case 'terminal': {
      const content = raw.content;
      if (typeof content !== 'string') return undefined;
      const terminalName = optionalString(raw.terminalName);
      const commandLine = optionalString(raw.commandLine);
      const exitCode = typeof raw.exitCode === 'number' ? raw.exitCode : undefined;
      return {
        id,
        kind: 'terminal',
        label,
        ...(terminalName !== undefined ? { terminalName } : {}),
        ...(commandLine !== undefined ? { commandLine } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        content: truncateUtf8Bytes(content, MAX_INLINE_PIN_CONTENT_BYTES).text,
      };
    }
    default:
      return undefined;
  }
}

function enforcePinBudget(pins: readonly PinDescriptor[]): PinDescriptor[] {
  const result = [...pins];
  while (
    result.length > 0 &&
    utf8ByteLength(JSON.stringify(result)) > MAX_PINS_BYTES_PER_CONVERSATION
  ) {
    result.shift();
  }
  return result;
}

function displayPath(uri: vscode.Uri): string {
  const rel = vscode.workspace.asRelativePath(uri, false);
  if (rel && rel !== uri.toString()) return rel;
  return basename(uri.fsPath || uri.path) || uri.path;
}

async function readFileSlice(
  uri: vscode.Uri,
  range: LineRange | undefined,
  logger: HelperLogger | undefined,
  onWarning?: (warning: string) => void,
): Promise<
  | {
      content: string;
      languageId?: string | undefined;
      truncated: boolean;
      originalBytes: number;
      includedBytes: number;
    }
  | undefined
> {
  let fullText: string | undefined;
  let languageId: string | undefined;

  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    fullText = doc.getText();
    languageId = doc.languageId;
  } catch {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      fullText = Buffer.from(bytes).toString('utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger?.warn(`Failed to read pinned file ${uri.toString()}: ${detail}`);
      onWarning?.(`Pinned file unavailable (${displayPath(uri)}): ${detail}`);
      return undefined;
    }
  }

  let sliced = fullText;
  if (range) {
    const lines = fullText.split(/\r?\n/);
    const startIdx = Math.max(0, range.startLine - 1);
    const endIdx = Math.min(lines.length, range.endLine);
    sliced = lines.slice(startIdx, endIdx).join('\n');
  }

  const originalBytes = utf8ByteLength(sliced);
  const bounded = truncateUtf8Bytes(sliced, MAX_PINNED_FILE_BYTES);
  const includedBytes = utf8ByteLength(bounded.text);
  return {
    content: bounded.truncated ? `${bounded.text}\n[… truncated at 32 KiB …]` : bounded.text,
    ...(languageId !== undefined ? { languageId } : {}),
    truncated: bounded.truncated,
    originalBytes,
    includedBytes,
  };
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
  }
}

/**
 * Per-conversation store for user-pinned context items with bounded JSON
 * serialization (`<= 8 KiB` per conversation) for `workspaceState`.
 */
export class PinnedContextStore {
  private readonly pinsByConversation = new Map<string, PinDescriptor[]>();
  private readonly listeners = new Set<(conversationId: string) => void>();

  constructor(private readonly logger?: HelperLogger) {}

  readonly onDidChange = (listener: (conversationId: string) => void): vscode.Disposable => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  list(conversationId: string): readonly PinDescriptor[] {
    return this.pinsByConversation.get(conversationId) ?? [];
  }

  exportPins(conversationId: string): PinDescriptor[] {
    return enforcePinBudget(this.list(conversationId));
  }

  importPins(conversationId: string, raw: unknown): PinDescriptor[] {
    if (!Array.isArray(raw)) {
      this.pinsByConversation.delete(conversationId);
      return [];
    }
    const parsed: PinDescriptor[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const descriptor = parsePinDescriptor(item);
      if (descriptor && !seen.has(descriptor.id)) {
        seen.add(descriptor.id);
        parsed.push(descriptor);
      }
    }
    const bounded = enforcePinBudget(parsed);
    if (bounded.length === 0) {
      this.pinsByConversation.delete(conversationId);
    } else {
      this.pinsByConversation.set(conversationId, bounded);
    }
    return bounded;
  }

  pinSelection(
    conversationId: string,
    item?: {
      readonly label?: string | undefined;
      readonly content: string;
      readonly uri?: string | undefined;
      readonly filePath?: string | undefined;
      readonly languageId?: string | undefined;
      readonly range?: LineRange | undefined;
    },
  ): PinDescriptor | undefined {
    let resolved = item;
    if (!resolved) {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) return undefined;
      const content = editor.document.getText(editor.selection);
      if (!content.trim()) return undefined;
      resolved = {
        content,
        uri: editor.document.uri.toString(),
        filePath: displayPath(editor.document.uri),
        languageId: editor.document.languageId,
        range: {
          startLine: editor.selection.start.line + 1,
          endLine: editor.selection.end.line + 1,
        },
      };
    }

    if (!resolved.content.trim()) return undefined;
    const boundedContent = truncateUtf8Bytes(resolved.content, MAX_INLINE_PIN_CONTENT_BYTES).text;
    const rangeTag = resolved.range ? `:${resolved.range.startLine}-${resolved.range.endLine}` : '';
    const fileTag = resolved.filePath ? ` ${resolved.filePath}` : '';
    const descriptor: PinDescriptor = {
      id: `pin:selection:${hashContent(boundedContent).slice(0, 8)}`,
      kind: 'selection',
      label: resolved.label ?? `Pinned selection${fileTag}`,
      ...(resolved.uri !== undefined ? { uri: resolved.uri } : {}),
      ...(resolved.filePath !== undefined ? { filePath: resolved.filePath } : {}),
      ...(resolved.languageId !== undefined ? { languageId: resolved.languageId } : {}),
      ...(resolved.range !== undefined ? { range: resolved.range } : {}),
      content: boundedContent,
    };
    if (rangeTag && !resolved.label && resolved.filePath) {
      return this.upsert(conversationId, {
        ...descriptor,
        label: `Pinned ${resolved.filePath} (L${resolved.range?.startLine}-${resolved.range?.endLine})`,
      });
    }
    return this.upsert(conversationId, descriptor);
  }

  async pinFile(
    conversationId: string,
    uri?: vscode.Uri,
    range?: LineRange,
  ): Promise<PinDescriptor | undefined> {
    const activeEditor = vscode.window.activeTextEditor;
    const targetUri = uri ?? activeEditor?.document.uri;
    if (!targetUri) return undefined;

    const filePath = displayPath(targetUri);
    const targetStr = targetUri.toString();
    const activeDoc = activeEditor?.document;
    const languageId =
      activeDoc && activeDoc.uri.toString() === targetStr ? activeDoc.languageId : undefined;
    const rangeSuffix = range ? `:${range.startLine}-${range.endLine}` : '';
    const descriptor: PinDescriptor = {
      id: `pin:file:${targetStr}${rangeSuffix}`,
      kind: 'file',
      label: range
        ? `${basename(filePath)} (L${range.startLine}-${range.endLine})`
        : basename(filePath),
      uri: targetStr,
      filePath,
      ...(languageId !== undefined ? { languageId } : {}),
      ...(range !== undefined ? { range } : {}),
    };
    return this.upsert(conversationId, descriptor);
  }

  pinSymbol(
    conversationId: string,
    symbol: {
      readonly name: string;
      readonly uri: vscode.Uri;
      readonly filePath?: string | undefined;
      readonly languageId?: string | undefined;
      readonly range: LineRange;
    },
  ): PinDescriptor {
    const filePath = symbol.filePath ?? displayPath(symbol.uri);
    const uriStr = symbol.uri.toString();
    const descriptor: PinDescriptor = {
      id: `pin:symbol:${uriStr}:${symbol.range.startLine}-${symbol.range.endLine}:${symbol.name}`,
      kind: 'symbol',
      label: symbol.name,
      uri: uriStr,
      filePath,
      ...(symbol.languageId !== undefined ? { languageId: symbol.languageId } : {}),
      range: symbol.range,
    };
    return this.upsert(conversationId, descriptor);
  }

  pinDiff(conversationId: string, staged: boolean, repoRoot?: string): PinDescriptor {
    const kind = staged ? 'stagedDiff' : 'unstagedDiff';
    const descriptor: PinDescriptor = {
      id: `pin:${kind}`,
      kind,
      label: staged ? 'Staged diff' : 'Unstaged diff',
      ...(repoRoot !== undefined ? { repoRoot } : {}),
    };
    return this.upsert(conversationId, descriptor);
  }

  pinDiagnostics(conversationId: string, uri?: vscode.Uri): PinDescriptor | undefined {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!targetUri) return undefined;
    const filePath = displayPath(targetUri);
    const uriStr = targetUri.toString();
    const descriptor: PinDescriptor = {
      id: `pin:diagnostics:${uriStr}`,
      kind: 'diagnostics',
      label: `Diagnostics (${basename(filePath)})`,
      uri: uriStr,
    };
    return this.upsert(conversationId, descriptor);
  }

  pinTerminal(
    conversationId: string,
    snapshot?: TerminalExecutionSnapshot,
  ): PinDescriptor | undefined {
    if (!snapshot || (!snapshot.output.trim() && !snapshot.commandLine.trim())) return undefined;
    const boundedContent = truncateUtf8Bytes(snapshot.output, MAX_INLINE_PIN_CONTENT_BYTES).text;
    const descriptor: PinDescriptor = {
      id: 'pin:terminal:latest',
      kind: 'terminal',
      label: snapshot.commandLine ? `Terminal: ${snapshot.commandLine}` : 'Terminal output',
      terminalName: snapshot.terminalName,
      commandLine: snapshot.commandLine,
      ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
      content: boundedContent,
    };
    return this.upsert(conversationId, descriptor);
  }

  unpin(conversationId: string, pinId: string): boolean {
    const existing = this.pinsByConversation.get(conversationId);
    if (!existing) return false;
    const next = existing.filter((pin) => pin.id !== pinId);
    if (next.length === existing.length) return false;
    if (next.length === 0) {
      this.pinsByConversation.delete(conversationId);
    } else {
      this.pinsByConversation.set(conversationId, next);
    }
    this.emitChange(conversationId);
    return true;
  }

  clear(conversationId: string): void {
    if (this.pinsByConversation.delete(conversationId)) {
      this.emitChange(conversationId);
    }
  }

  async resolveItems(
    conversationId: string,
    token?: vscode.CancellationToken,
    warnings?: string[],
  ): Promise<ContextItem[]> {
    const descriptors = this.list(conversationId);
    const items: ContextItem[] = [];

    for (const descriptor of descriptors) {
      if (token?.isCancellationRequested) break;
      const item = await this.materializeDescriptor(descriptor, token, warnings);
      if (item) items.push(item);
    }

    return items;
  }

  private upsert(conversationId: string, descriptor: PinDescriptor): PinDescriptor {
    const current = this.pinsByConversation.get(conversationId) ?? [];
    const filtered = current.filter((item) => item.id !== descriptor.id);
    const next = enforcePinBudget([...filtered, descriptor]);
    this.pinsByConversation.set(conversationId, next);
    this.emitChange(conversationId);
    return descriptor;
  }

  private async materializeDescriptor(
    descriptor: PinDescriptor,
    token?: vscode.CancellationToken,
    warnings?: string[],
  ): Promise<ContextItem | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const onWarning = warnings ? (msg: string) => warnings.push(msg) : undefined;

    switch (descriptor.kind) {
      case 'selection':
        return {
          id: descriptor.id,
          kind: 'selection',
          source: 'pinned',
          label: descriptor.label,
          ...(descriptor.filePath !== undefined ? { detail: descriptor.filePath } : {}),
          content: descriptor.content,
          ...(descriptor.languageId !== undefined ? { languageId: descriptor.languageId } : {}),
          ...(descriptor.filePath !== undefined ? { filePath: descriptor.filePath } : {}),
          ...(descriptor.uri !== undefined ? { uri: descriptor.uri } : {}),
          ...(descriptor.range !== undefined ? { range: descriptor.range } : {}),
          priority: CONTEXT_PRIORITIES.pinned,
          pinned: true,
          enabled: true,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(descriptor.content),
          contentHash: hashContent(descriptor.content),
        };

      case 'file':
      case 'symbol': {
        const uri = vscode.Uri.parse(descriptor.uri);
        const fileData = await readFileSlice(uri, descriptor.range, this.logger, onWarning);
        if (!fileData) return undefined;
        const languageId = descriptor.languageId ?? fileData.languageId;
        const filePath = descriptor.filePath ?? displayPath(uri);
        return {
          id: descriptor.id,
          kind: 'file',
          source: 'pinned',
          label: descriptor.label,
          detail: fileData.truncated ? `${filePath} (truncated)` : filePath,
          content: fileData.content,
          ...(languageId !== undefined ? { languageId } : {}),
          filePath,
          uri: descriptor.uri,
          ...(descriptor.range !== undefined ? { range: descriptor.range } : {}),
          priority: CONTEXT_PRIORITIES.pinned,
          pinned: true,
          enabled: true,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(fileData.content),
          contentHash: hashContent(fileData.content),
          meta: {
            kind: 'file',
            truncated: fileData.truncated,
            originalBytes: fileData.originalBytes,
            includedBytes: fileData.includedBytes,
            limitBytes: MAX_PINNED_FILE_BYTES,
            fileName: basename(filePath),
          },
        };
      }

      case 'stagedDiff':
      case 'unstagedDiff': {
        const staged = descriptor.kind === 'stagedDiff';
        const diffResult = await tryGetGitDiff(
          staged,
          descriptor.repoRoot ? { rootUri: vscode.Uri.file(descriptor.repoRoot) } : undefined,
          { logger: this.logger, onWarning },
        );
        if (!diffResult) return undefined;
        const stats = parseUnifiedDiffStats(diffResult.diff);
        return {
          id: descriptor.id,
          kind: descriptor.kind,
          source: 'pinned',
          label: descriptor.label,
          detail: stats.summary,
          content: diffResult.diff,
          languageId: 'diff',
          priority: CONTEXT_PRIORITIES.pinned,
          pinned: true,
          enabled: true,
          truncatable: true,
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

      case 'diagnostics': {
        const uri = descriptor.uri
          ? vscode.Uri.parse(descriptor.uri)
          : vscode.window.activeTextEditor?.document.uri;
        if (!uri) return undefined;
        const diagnostics = vscode.languages.getDiagnostics(uri);
        if (diagnostics.length === 0) return undefined;
        const lines = diagnostics.slice(0, 15).map((diag) => {
          const line = diag.range.start.line + 1;
          const sev = severityLabel(diag.severity);
          const source = diag.source ? `[${diag.source}] ` : '';
          return `L${line} ${sev}: ${source}${diag.message}`;
        });
        const content = lines.join('\n');
        const errorCount = diagnostics.filter(
          (d) => d.severity === vscode.DiagnosticSeverity.Error,
        ).length;
        const warningCount = diagnostics.filter(
          (d) => d.severity === vscode.DiagnosticSeverity.Warning,
        ).length;
        return {
          id: descriptor.id,
          kind: 'diagnostics',
          source: 'pinned',
          label: descriptor.label,
          detail: `${diagnostics.length} diagnostics`,
          content,
          filePath: displayPath(uri),
          uri: uri.toString(),
          priority: CONTEXT_PRIORITIES.pinned,
          pinned: true,
          enabled: true,
          truncatable: diagnostics.length > 5,
          lazy: false,
          estimatedTokens: estimateTokens(content),
          contentHash: hashContent(content),
          meta: {
            kind: 'diagnostics',
            scope: 'file',
            count: diagnostics.length,
            errorCount,
            warningCount,
          },
        };
      }

      case 'terminal':
        return {
          id: descriptor.id,
          kind: 'terminal',
          source: 'pinned',
          label: descriptor.label,
          ...(descriptor.exitCode !== undefined ? { detail: `exit ${descriptor.exitCode}` } : {}),
          content: descriptor.content,
          priority: CONTEXT_PRIORITIES.pinned,
          pinned: true,
          enabled: true,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(descriptor.content),
          contentHash: hashContent(descriptor.content),
          meta: {
            kind: 'terminal',
            terminalName: descriptor.terminalName ?? 'Terminal',
            commandLine: descriptor.commandLine ?? '',
            ...(descriptor.exitCode !== undefined ? { exitCode: descriptor.exitCode } : {}),
            truncated: false,
          },
        };
    }
  }

  private emitChange(conversationId: string): void {
    for (const listener of [...this.listeners]) {
      listener(conversationId);
    }
  }
}
