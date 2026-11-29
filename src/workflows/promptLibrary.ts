import { basename } from 'node:path';
import type { ContextKind, ContextSnapshot } from '../context/types';
import type { OutputFormat, PromptLibraryEntry } from './types';

const VALID_CONTEXT_KINDS = new Set<ContextKind>([
  'selection',
  'excerpt',
  'outline',
  'diagnostics',
  'stagedDiff',
  'unstagedDiff',
  'terminal',
  'file',
  'reference',
]);

export interface PromptTemplateVars {
  readonly selection?: string | undefined;
  readonly fileName?: string | undefined;
  readonly languageId?: string | undefined;
  readonly diagnostics?: string | undefined;
  readonly diff?: string | undefined;
  readonly terminal?: string | undefined;
  readonly input?: string | undefined;
}

export function normalizePromptName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function toTitleFromName(name: string): string {
  const spaced = name.replace(/-/g, ' ').trim();
  if (!spaced) return 'Custom prompt';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"') ? inner.replace(/\\(["\\])/g, '$1') : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function normalizeFormat(raw: string | undefined): OutputFormat {
  if (raw === 'code' || raw === 'text' || raw === 'markdown') {
    return raw;
  }
  return 'markdown';
}

function filterContextKinds(rawItems: readonly unknown[]): readonly ContextKind[] | undefined {
  const out: ContextKind[] = [];
  const seen = new Set<ContextKind>();
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const cleaned = unquote(item).trim() as ContextKind;
    if (VALID_CONTEXT_KINDS.has(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseInlineContextList(rawValue: string): readonly ContextKind[] | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (!inner.trim()) return undefined;
  return filterContextKinds(inner.split(','));
}

export function parsePromptMarkdown(
  raw: string,
  fileName: string,
  sourcePath?: string,
): PromptLibraryEntry | undefined {
  const normalized = raw.replace(/\r\n?/g, '\n');
  let headerLines: string[] = [];
  let body = normalized;

  if (/^---[ \t]*(?:\n|$)/.test(normalized)) {
    const match = /^---[ \t]*\n([\s\S]*?\n)?---[ \t]*(?:\n|$)/.exec(normalized);
    if (!match) {
      // Opening front matter delimiter without a closing delimiter.
      return undefined;
    }
    headerLines = (match[1] ?? '').split('\n');
    body = normalized.slice(match[0].length);
  }

  const template = body.trim();
  if (!template) return undefined;

  const scalars = new Map<string, string>();
  const contextItems: string[] = [];
  let activeListKey: 'context' | null = null;

  for (const line of headerLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    if (activeListKey === 'context') {
      const listMatch = /^[ \t]*-[ \t]+(.+)$/.exec(line);
      if (listMatch?.[1] !== undefined) {
        contextItems.push(unquote(listMatch[1]));
        continue;
      }
      activeListKey = null;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kvMatch?.[1]) continue;
    const key = kvMatch[1];
    const value = kvMatch[2] ?? '';

    if (key === 'context' || key === 'contextKinds') {
      if (value.trim() === '') {
        activeListKey = 'context';
      } else {
        const inline = parseInlineContextList(value);
        if (inline) {
          contextItems.push(...inline);
        }
      }
      continue;
    }

    scalars.set(key, unquote(value));
  }

  const fileStem = basename(fileName).replace(/\.[^.]+$/, '');
  const rawName = scalars.get('name') || fileStem;
  const name = normalizePromptName(rawName);
  if (!name) return undefined;

  const title = scalars.get('title')?.trim() || toTitleFromName(name);
  const description = scalars.get('description')?.trim() || title;
  const format = normalizeFormat(scalars.get('format')?.trim());
  const systemPrompt =
    scalars.get('system')?.trim() || scalars.get('systemPrompt')?.trim() || undefined;
  const contextKinds = filterContextKinds(contextItems);

  return {
    id: `workspace:${name}`,
    name,
    title,
    description,
    origin: 'workspace-file',
    sourcePath,
    systemPrompt,
    template,
    outputFormat: format,
    contextKinds,
  };
}

interface RawUserPromptConfig {
  readonly name?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly prompt?: unknown;
  readonly systemPrompt?: unknown;
  readonly system?: unknown;
  readonly format?: unknown;
  readonly context?: unknown;
  readonly contextKinds?: unknown;
}

export function parseUserPromptEntries(raw: unknown): PromptLibraryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: PromptLibraryEntry[] = [];
  const seenNames = new Set<string>();

  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as RawUserPromptConfig;
    const rawName = typeof record.name === 'string' ? record.name : '';
    const name = normalizePromptName(rawName);
    const promptBody = typeof record.prompt === 'string' ? record.prompt.trim() : '';
    if (!name || !promptBody || seenNames.has(name)) continue;
    seenNames.add(name);

    const title =
      typeof record.title === 'string' && record.title.trim()
        ? record.title.trim()
        : toTitleFromName(name);
    const description =
      typeof record.description === 'string' && record.description.trim()
        ? record.description.trim()
        : title;
    const systemPrompt =
      typeof record.systemPrompt === 'string' && record.systemPrompt.trim()
        ? record.systemPrompt.trim()
        : typeof record.system === 'string' && record.system.trim()
          ? record.system.trim()
          : undefined;
    const format = normalizeFormat(
      typeof record.format === 'string' ? record.format.trim() : undefined,
    );
    const rawContext = Array.isArray(record.context)
      ? record.context
      : Array.isArray(record.contextKinds)
        ? record.contextKinds
        : [];
    const contextKinds = filterContextKinds(rawContext);

    entries.push({
      id: `user:${name}`,
      name,
      title,
      description,
      origin: 'user-setting',
      systemPrompt,
      template: promptBody,
      outputFormat: format,
      contextKinds,
    });
  }

  return entries;
}

export function renderPromptTemplate(template: string, vars: PromptTemplateVars): string {
  const values = new Map<string, string>([
    ['selection', vars.selection ?? ''],
    ['fileName', vars.fileName ?? ''],
    ['languageId', vars.languageId ?? ''],
    ['diagnostics', vars.diagnostics ?? ''],
    ['diff', vars.diff ?? ''],
    ['terminal', vars.terminal ?? ''],
    ['input', vars.input ?? ''],
  ]);

  return template.replace(
    /\{\{(selection|fileName|languageId|diagnostics|diff|terminal|input)\}\}/g,
    (match, key: string) => values.get(key) ?? match,
  );
}

export function templateVarsFromSnapshot(
  snapshot: ContextSnapshot,
  inputText: string,
): PromptTemplateVars {
  const findKind = (kind: ContextKind) =>
    snapshot.items.find((item) => item.kind === kind && item.content.trim() !== '')?.content;
  const staged = findKind('stagedDiff');
  const unstaged = findKind('unstagedDiff');

  return {
    selection: snapshot.selectionText ?? findKind('selection'),
    fileName: snapshot.fileName,
    languageId: snapshot.languageId,
    diagnostics: findKind('diagnostics'),
    diff: staged ?? unstaged,
    terminal: findKind('terminal'),
    input: inputText,
  };
}
