import type * as vscode from 'vscode';
import type { PinDescriptor } from '../context/pins';
import type { LineRange } from '../context/types';
import { type HistoryTurn, takeRecentHistory } from '../core/history';
import type { FollowUpAction, OutputFormat, WorkflowId } from '../workflows/types';
import type { ExchangeView, ReplyStats, TurnNoticeKind, TurnNoticeView } from './protocol';

export const CONVERSATIONS_STORAGE_KEY = 'appleFoundation.localChat.conversations.v1';
export const ACTIVE_ID_STORAGE_KEY = 'appleFoundation.localChat.activeId.v1';

export const MAX_SAVED_CONVERSATIONS = 20;
export const MAX_PERSISTED_TURNS = 40;
export const MAX_PERSISTED_CHARS_PER_CONVERSATION = 64_000;
export const MAX_TOTAL_PERSISTED_CHARS = 512_000;
export const MAX_PERSISTED_TITLE_CHARS = 60;
export const MAX_PERSISTED_DRAFT_CHARS = 4_000;
export const MAX_PERSISTED_PINS_CHARS = 8_192;

export type PersistedPinDescriptor = PinDescriptor;

export interface PersistedConversation {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly draft: string;
  readonly turns: readonly ExchangeView[];
  readonly history: readonly HistoryTurn[];
  readonly pins: readonly PinDescriptor[];
}

export interface PersistedStoreState {
  readonly version: 1;
  readonly activeId: string;
  readonly conversations: readonly PersistedConversation[];
}

const VALID_WORKFLOW_IDS = new Set<WorkflowId>([
  'explain',
  'doc',
  'commit',
  'fix',
  'review',
  'tests',
  'name',
  'explain-error',
  'summarize',
]);

const VALID_OUTPUT_FORMATS = new Set<OutputFormat>(['markdown', 'code', 'text']);
const VALID_NOTICE_KINDS = new Set<TurnNoticeKind>([
  'chunkCoverage',
  'fileTruncated',
  'historyTrimmed',
  'info',
  'warning',
  'error',
]);
const VALID_FOLLOWUP_WHENS = new Set<NonNullable<FollowUpAction['when']>>([
  'always',
  'has-selection',
  'has-diff',
  'has-diagnostics',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isWorkflowId(value: unknown): value is WorkflowId {
  return typeof value === 'string' && VALID_WORKFLOW_IDS.has(value as WorkflowId);
}

function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === 'string' && VALID_OUTPUT_FORMATS.has(value as OutputFormat);
}

export function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return value.slice(0, 1);
  return `${value.slice(0, maxChars - 1)}…`;
}

export function deriveConversationTitle(
  explicitTitle: string | undefined,
  turns: readonly ExchangeView[],
  draft: string,
): string {
  const cleanExplicit = explicitTitle?.replace(/\s+/g, ' ').trim() ?? '';
  if (cleanExplicit && cleanExplicit !== 'New chat') {
    return truncateText(cleanExplicit, MAX_PERSISTED_TITLE_CHARS);
  }
  const firstUser = turns[0]?.user.replace(/\s+/g, ' ').trim() ?? '';
  if (firstUser) return truncateText(firstUser, MAX_PERSISTED_TITLE_CHARS);
  const cleanDraft = draft.replace(/\s+/g, ' ').trim();
  if (cleanDraft) return truncateText(cleanDraft, MAX_PERSISTED_TITLE_CHARS);
  return 'New chat';
}

function sanitizeLineRange(raw: unknown): LineRange | undefined {
  if (!isRecord(raw)) return undefined;
  const startLine = raw['startLine'];
  const endLine = raw['endLine'];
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

function sanitizeReplyStats(raw: unknown): ReplyStats | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['onDevice'] !== true || !isFiniteNonNegativeNumber(raw['totalMs'])) return undefined;
  const firstTokenMs = isFiniteNonNegativeNumber(raw['firstTokenMs'])
    ? raw['firstTokenMs']
    : undefined;
  const tokensPerSec = isFiniteNonNegativeNumber(raw['tokensPerSec'])
    ? raw['tokensPerSec']
    : undefined;
  const estimatedOutputTokens = isFiniteNonNegativeNumber(raw['estimatedOutputTokens'])
    ? raw['estimatedOutputTokens']
    : undefined;
  const chunkCount =
    typeof raw['chunkCount'] === 'number' &&
    Number.isInteger(raw['chunkCount']) &&
    raw['chunkCount'] >= 1
      ? raw['chunkCount']
      : undefined;
  return {
    onDevice: true,
    totalMs: raw['totalMs'],
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    ...(estimatedOutputTokens !== undefined ? { estimatedOutputTokens } : {}),
    ...(chunkCount !== undefined ? { chunkCount } : {}),
  };
}

function sanitizeFollowUps(raw: unknown): readonly FollowUpAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: FollowUpAction[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = entry['id'];
    const label = entry['label'];
    if (typeof id !== 'string' || !id || typeof label !== 'string' || !label) continue;
    const workflowId = isWorkflowId(entry['workflowId']) ? entry['workflowId'] : undefined;
    const command = typeof entry['command'] === 'string' ? entry['command'] : undefined;
    const prompt = typeof entry['prompt'] === 'string' ? entry['prompt'] : undefined;
    const rawWhen = entry['when'];
    const when =
      typeof rawWhen === 'string' &&
      VALID_FOLLOWUP_WHENS.has(rawWhen as NonNullable<FollowUpAction['when']>)
        ? (rawWhen as NonNullable<FollowUpAction['when']>)
        : undefined;
    result.push({
      id,
      label,
      ...(workflowId !== undefined ? { workflowId } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(when !== undefined ? { when } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function sanitizeNotices(raw: unknown): readonly TurnNoticeView[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: TurnNoticeView[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const kind = entry['kind'];
    const text = entry['text'];
    if (
      typeof kind !== 'string' ||
      !VALID_NOTICE_KINDS.has(kind as TurnNoticeKind) ||
      typeof text !== 'string' ||
      !text
    ) {
      continue;
    }
    const detail = optionalString(entry['detail']);
    const processedChunks = isFiniteNonNegativeNumber(entry['processedChunks'])
      ? Math.floor(entry['processedChunks'])
      : undefined;
    const availableChunks = isFiniteNonNegativeNumber(entry['availableChunks'])
      ? Math.floor(entry['availableChunks'])
      : undefined;
    const omittedChunks = isFiniteNonNegativeNumber(entry['omittedChunks'])
      ? Math.floor(entry['omittedChunks'])
      : undefined;
    const rawLabels = entry['omittedLabels'];
    const omittedLabels = Array.isArray(rawLabels)
      ? rawLabels.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 12)
      : undefined;
    const originalBytes = isFiniteNonNegativeNumber(entry['originalBytes'])
      ? Math.floor(entry['originalBytes'])
      : undefined;
    const includedBytes = isFiniteNonNegativeNumber(entry['includedBytes'])
      ? Math.floor(entry['includedBytes'])
      : undefined;
    const fileName = optionalString(entry['fileName']);
    result.push({
      kind: kind as TurnNoticeKind,
      text,
      ...(detail !== undefined ? { detail } : {}),
      ...(processedChunks !== undefined ? { processedChunks } : {}),
      ...(availableChunks !== undefined ? { availableChunks } : {}),
      ...(omittedChunks !== undefined ? { omittedChunks } : {}),
      ...(omittedLabels && omittedLabels.length > 0 ? { omittedLabels } : {}),
      ...(originalBytes !== undefined ? { originalBytes } : {}),
      ...(includedBytes !== undefined ? { includedBytes } : {}),
      ...(fileName !== undefined ? { fileName } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function sanitizeExchange(raw: unknown): ExchangeView | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const format = raw['format'];
  const user = raw['user'];
  const assistant = raw['assistant'];
  const notice = raw['notice'];
  if (
    typeof id !== 'string' ||
    !id ||
    !isOutputFormat(format) ||
    typeof user !== 'string' ||
    typeof assistant !== 'string' ||
    typeof notice !== 'string'
  ) {
    return undefined;
  }
  const workflowId = isWorkflowId(raw['workflowId']) ? raw['workflowId'] : undefined;
  const notices = sanitizeNotices(raw['notices']);
  const stats = sanitizeReplyStats(raw['stats']);
  const followUps = sanitizeFollowUps(raw['followUps']);
  return {
    id,
    format,
    ...(workflowId !== undefined ? { workflowId } : {}),
    user,
    assistant,
    notice,
    ...(notices !== undefined ? { notices } : {}),
    ...(stats !== undefined ? { stats } : {}),
    ...(followUps !== undefined ? { followUps } : {}),
  };
}

function sanitizeHistory(raw: unknown): HistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  const valid: HistoryTurn[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const role = item['role'];
    const content = item['content'];
    if ((role === 'user' || role === 'assistant') && typeof content === 'string') {
      valid.push({ role, content });
    }
  }
  let recent = takeRecentHistory(valid, MAX_PERSISTED_TURNS);
  while (recent[0]?.role === 'assistant') {
    recent = recent.slice(1);
  }
  return recent;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function sanitizePin(raw: unknown): PinDescriptor | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const kind = raw['kind'];
  const label = raw['label'];
  if (
    typeof id !== 'string' ||
    !id ||
    typeof kind !== 'string' ||
    typeof label !== 'string' ||
    !label
  ) {
    return undefined;
  }
  switch (kind) {
    case 'selection': {
      const content = raw['content'];
      if (typeof content !== 'string') return undefined;
      const uri = optionalString(raw['uri']);
      const filePath = optionalString(raw['filePath']);
      const languageId = optionalString(raw['languageId']);
      const range = sanitizeLineRange(raw['range']);
      return {
        id,
        kind: 'selection',
        label,
        ...(uri !== undefined ? { uri } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(languageId !== undefined ? { languageId } : {}),
        ...(range !== undefined ? { range } : {}),
        content,
      };
    }
    case 'file': {
      const uri = raw['uri'];
      if (typeof uri !== 'string' || !uri) return undefined;
      const filePath = optionalString(raw['filePath']);
      const languageId = optionalString(raw['languageId']);
      const range = sanitizeLineRange(raw['range']);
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
      const uri = raw['uri'];
      const range = sanitizeLineRange(raw['range']);
      if (typeof uri !== 'string' || !uri || !range) return undefined;
      const filePath = optionalString(raw['filePath']);
      const languageId = optionalString(raw['languageId']);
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
      const repoRoot = optionalString(raw['repoRoot']);
      return {
        id,
        kind,
        label,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
      };
    }
    case 'diagnostics': {
      const uri = optionalString(raw['uri']);
      return {
        id,
        kind: 'diagnostics',
        label,
        ...(uri !== undefined ? { uri } : {}),
      };
    }
    case 'terminal': {
      const content = raw['content'];
      if (typeof content !== 'string') return undefined;
      const terminalName = optionalString(raw['terminalName']);
      const commandLine = optionalString(raw['commandLine']);
      const exitCode =
        typeof raw['exitCode'] === 'number' && Number.isFinite(raw['exitCode'])
          ? raw['exitCode']
          : undefined;
      return {
        id,
        kind: 'terminal',
        label,
        ...(terminalName !== undefined ? { terminalName } : {}),
        ...(commandLine !== undefined ? { commandLine } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        content,
      };
    }
    default:
      return undefined;
  }
}

function boundPins(pins: readonly PinDescriptor[]): PinDescriptor[] {
  const result: PinDescriptor[] = [];
  for (const pin of pins) {
    const candidate = [...result, pin];
    if (JSON.stringify(candidate).length <= MAX_PERSISTED_PINS_CHARS) {
      result.push(pin);
      continue;
    }
    if ((pin.kind === 'selection' || pin.kind === 'terminal') && result.length === 0) {
      const overhead = JSON.stringify([{ ...pin, content: '' }]).length;
      const budget = Math.max(0, MAX_PERSISTED_PINS_CHARS - overhead);
      if (budget > 0) {
        result.push({ ...pin, content: truncateText(pin.content, budget) });
      }
    }
    break;
  }
  return result;
}

function sanitizeConversation(raw: unknown): PersistedConversation | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const updatedAt = raw['updatedAt'];
  if (typeof id !== 'string' || !id || !isFiniteNonNegativeNumber(updatedAt)) {
    return undefined;
  }
  const rawTurns = Array.isArray(raw['turns']) ? raw['turns'] : [];
  const turns: ExchangeView[] = [];
  for (const entry of rawTurns) {
    const clean = sanitizeExchange(entry);
    if (clean) turns.push(clean);
  }
  const draft = typeof raw['draft'] === 'string' ? raw['draft'] : '';
  const history = sanitizeHistory(raw['history']);
  const rawPins = Array.isArray(raw['pins']) ? raw['pins'] : [];
  const pins: PersistedPinDescriptor[] = [];
  for (const entry of rawPins) {
    const clean = sanitizePin(entry);
    if (clean) pins.push(clean);
  }
  const rawTitle = typeof raw['title'] === 'string' ? raw['title'] : undefined;
  return enforceConversationBounds({
    id,
    title: deriveConversationTitle(rawTitle, turns, draft),
    updatedAt,
    draft,
    turns,
    history,
    pins,
  });
}

function dropOldestHistoryPair(history: HistoryTurn[]): HistoryTurn[] {
  if (history.length >= 2 && history[0]?.role === 'user' && history[1]?.role === 'assistant') {
    return history.slice(2);
  }
  return history.slice(1);
}

export function enforceConversationBounds(
  conversation: PersistedConversation,
): PersistedConversation {
  let turns =
    conversation.turns.length > MAX_PERSISTED_TURNS
      ? conversation.turns.slice(conversation.turns.length - MAX_PERSISTED_TURNS)
      : [...conversation.turns];
  let history = sanitizeHistory(conversation.history);
  let draft = truncateText(conversation.draft, MAX_PERSISTED_DRAFT_CHARS);
  let pins = boundPins(conversation.pins);
  const title = deriveConversationTitle(conversation.title, turns, draft);

  const build = (): PersistedConversation => ({
    id: conversation.id,
    title,
    updatedAt: conversation.updatedAt,
    draft,
    turns,
    history,
    pins,
  });

  let current = build();
  while (JSON.stringify(current).length > MAX_PERSISTED_CHARS_PER_CONVERSATION) {
    if (history.length > 0 && (turns.length <= 1 || history.length > turns.length)) {
      history = dropOldestHistoryPair(history);
    } else if (turns.length > 1) {
      turns = turns.slice(1);
      if (history.length > 0) history = dropOldestHistoryPair(history);
    } else if (pins.length > 0) {
      pins = pins.slice(0, pins.length - 1);
    } else if (draft.length > 0) {
      draft = draft.length <= 64 ? '' : truncateText(draft, Math.floor(draft.length / 2));
    } else if (history.length > 0) {
      const first = history[0];
      const next = history[1];
      const maxSingle = Math.max(0, Math.floor(MAX_PERSISTED_CHARS_PER_CONVERSATION / 4));
      if (first && first.content.length > maxSingle) {
        history[0] = { role: first.role, content: truncateText(first.content, maxSingle) };
      } else if (next && next.content.length > maxSingle) {
        history[1] = { role: next.role, content: truncateText(next.content, maxSingle) };
      } else {
        history = [];
      }
    } else if (turns.length === 1 && turns[0]) {
      const only = turns[0];
      const maxField = Math.max(64, Math.floor(MAX_PERSISTED_CHARS_PER_CONVERSATION / 3));
      const trimmedAssistant = truncateText(
        only.assistant,
        Math.min(maxField, Math.max(32, Math.floor(only.assistant.length / 2))),
      );
      const trimmedUser = truncateText(
        only.user,
        Math.min(maxField, Math.max(32, Math.floor(only.user.length / 2))),
      );
      const trimmedNotice = truncateText(only.notice, 256);
      if (
        trimmedAssistant === only.assistant &&
        trimmedUser === only.user &&
        trimmedNotice === only.notice &&
        only.notices === undefined &&
        only.followUps === undefined
      ) {
        turns = [];
      } else {
        const { notices: _droppedNotices, followUps: _droppedFollowUps, ...rest } = only;
        turns = [
          {
            ...rest,
            user: trimmedUser,
            assistant: trimmedAssistant,
            notice: trimmedNotice,
          },
        ];
      }
    } else {
      break;
    }
    current = build();
  }
  return current;
}

export function enforceStoreBounds(state: PersistedStoreState): PersistedStoreState {
  const seen = new Set<string>();
  const normalized: PersistedConversation[] = [];
  for (const conv of state.conversations) {
    if (!conv.id || seen.has(conv.id)) continue;
    seen.add(conv.id);
    normalized.push(enforceConversationBounds(conv));
  }
  normalized.sort((a, b) => b.updatedAt - a.updatedAt);

  let kept = normalized.slice(0, MAX_SAVED_CONVERSATIONS);
  let activeId = kept.some((c) => c.id === state.activeId) ? state.activeId : (kept[0]?.id ?? '');

  let candidate: PersistedStoreState = { version: 1, activeId, conversations: kept };
  while (JSON.stringify(candidate).length > MAX_TOTAL_PERSISTED_CHARS && kept.length > 1) {
    let evictIndex = kept.length - 1;
    if (kept[evictIndex]?.id === activeId) {
      evictIndex = kept.length - 2;
    }
    kept = [...kept.slice(0, evictIndex), ...kept.slice(evictIndex + 1)];
    if (!kept.some((c) => c.id === activeId)) {
      activeId = kept[0]?.id ?? '';
    }
    candidate = { version: 1, activeId, conversations: kept };
  }
  return candidate;
}

export function loadConversationStore(memento: vscode.Memento | undefined): PersistedStoreState {
  if (!memento) return { version: 1, activeId: '', conversations: [] };
  const raw = memento.get<unknown>(CONVERSATIONS_STORAGE_KEY);
  const rawActiveId = memento.get<unknown>(ACTIVE_ID_STORAGE_KEY);
  if (!isRecord(raw) || raw['version'] !== 1 || !Array.isArray(raw['conversations'])) {
    return { version: 1, activeId: '', conversations: [] };
  }
  const conversations: PersistedConversation[] = [];
  for (const entry of raw['conversations']) {
    const clean = sanitizeConversation(entry);
    if (clean) conversations.push(clean);
  }
  const preferredActiveId =
    typeof rawActiveId === 'string' && rawActiveId
      ? rawActiveId
      : typeof raw['activeId'] === 'string'
        ? raw['activeId']
        : '';
  return enforceStoreBounds({
    version: 1,
    activeId: preferredActiveId,
    conversations,
  });
}

export async function saveConversationStore(
  memento: vscode.Memento | undefined,
  state: PersistedStoreState,
): Promise<PersistedStoreState> {
  const bounded = enforceStoreBounds(state);
  if (!memento) return bounded;
  await memento.update(CONVERSATIONS_STORAGE_KEY, bounded);
  await memento.update(ACTIVE_ID_STORAGE_KEY, bounded.activeId);
  return bounded;
}

export async function clearConversationStore(memento: vscode.Memento | undefined): Promise<void> {
  if (!memento) return;
  await memento.update(CONVERSATIONS_STORAGE_KEY, undefined);
  await memento.update(ACTIVE_ID_STORAGE_KEY, undefined);
}
