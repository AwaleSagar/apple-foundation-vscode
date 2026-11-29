import { basename } from 'node:path';
import * as vscode from 'vscode';
import { CONTEXT_PRIORITIES, type ContextItem, estimateTokens, hashContent } from '../context';
import { getStagedDiff } from './git';
import type { TurnContext } from './prompts';

const MAX_REFERENCE_BYTES = 16 * 1024;

function clampReferenceText(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_REFERENCE_BYTES) {
    return text;
  }
  const buf = Buffer.from(text, 'utf8');
  let end = MAX_REFERENCE_BYTES;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8')}\n[… truncated …]`;
}

function isUriLike(value: unknown): value is vscode.Uri {
  return (
    typeof value === 'object' &&
    value !== null &&
    'scheme' in value &&
    'path' in value &&
    typeof (value as { scheme: unknown }).scheme === 'string' &&
    typeof (value as { path: unknown }).path === 'string'
  );
}

function isLocationLike(value: unknown): value is vscode.Location {
  return (
    typeof value === 'object' &&
    value !== null &&
    'uri' in value &&
    'range' in value &&
    isUriLike((value as { uri: unknown }).uri)
  );
}

function displayPath(uri: vscode.Uri): string {
  try {
    const rel = vscode.workspace.asRelativePath(uri, false);
    if (rel && rel !== uri.path) return rel;
  } catch {
    // Fallback to basename below.
  }
  return basename(uri.fsPath || uri.path) || uri.path;
}

export async function collectParticipantReferences(
  references: readonly vscode.ChatPromptReference[] | undefined,
): Promise<ContextItem[]> {
  if (!references || references.length === 0) return [];
  const items: ContextItem[] = [];

  for (let i = 0; i < references.length; i++) {
    const ref = references[i];
    if (!ref) continue;
    const value = ref.value;

    if (typeof value === 'string') {
      const content = clampReferenceText(value);
      if (!content.trim()) continue;
      items.push({
        id: `ref:${ref.id}:${i}`,
        kind: 'reference',
        source: 'pinned',
        label: ref.modelDescription || 'Reference',
        content,
        priority: CONTEXT_PRIORITIES.reference,
        pinned: true,
        enabled: true,
        truncatable: true,
        lazy: false,
        estimatedTokens: estimateTokens(content),
        contentHash: hashContent(content),
      });
      continue;
    }

    if (isLocationLike(value)) {
      try {
        const doc = await vscode.workspace.openTextDocument(value.uri);
        const raw = doc.getText(value.range);
        const content = clampReferenceText(raw);
        if (!content.trim()) continue;
        const filePath = displayPath(value.uri);
        items.push({
          id: `ref:${ref.id}:${i}`,
          kind: 'reference',
          source: 'pinned',
          label: basename(filePath) || 'Reference',
          content,
          languageId: doc.languageId,
          filePath,
          uri: value.uri.toString(),
          range: {
            startLine: value.range.start.line + 1,
            endLine: value.range.end.line + 1,
          },
          priority: CONTEXT_PRIORITIES.reference,
          pinned: true,
          enabled: true,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(content),
          contentHash: hashContent(content),
        });
      } catch {
        // Ignore unreadable location references.
      }
      continue;
    }

    if (isUriLike(value)) {
      try {
        let raw: string | undefined;
        let languageId: string | undefined;
        try {
          const doc = await vscode.workspace.openTextDocument(value);
          raw = doc.getText();
          languageId = doc.languageId;
        } catch {
          const bytes = await vscode.workspace.fs.readFile(value);
          raw = new TextDecoder('utf-8').decode(bytes);
        }
        if (!raw) continue;
        const content = clampReferenceText(raw);
        if (!content.trim()) continue;
        const filePath = displayPath(value);
        items.push({
          id: `ref:${ref.id}:${i}`,
          kind: 'reference',
          source: 'pinned',
          label: basename(filePath) || 'Reference',
          content,
          ...(languageId !== undefined ? { languageId } : {}),
          filePath,
          uri: value.toString(),
          priority: CONTEXT_PRIORITIES.reference,
          pinned: true,
          enabled: true,
          truncatable: true,
          lazy: false,
          estimatedTokens: estimateTokens(content),
          contentHash: hashContent(content),
        });
      } catch {
        // Ignore unreadable URI references.
      }
    }
  }

  return items;
}

export async function turnContext(
  command: string | undefined,
  prompt: string,
  source?: { rootUri?: vscode.Uri | undefined },
): Promise<TurnContext> {
  if (command === 'commit' || command === 'review') {
    return { command, prompt, diff: await getStagedDiff(source) };
  }
  const editor = vscode.window.activeTextEditor;
  const selection =
    editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : undefined;
  if (!editor || selection === undefined || selection.trim() === '') {
    if ((command === 'explain' || command === 'doc') && !prompt.trim())
      throw new Error('Select code in an editor first.');
    return { command, prompt };
  }
  return {
    command,
    prompt,
    selection,
    languageId: editor.document.languageId,
    fileName: editor.document.uri.path.split('/').pop(),
  };
}
