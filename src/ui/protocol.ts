import type { ContextKind, ContextSource } from '../context/types';
import type {
  FollowUpAction,
  OutputFormat,
  SlashCommandInfo,
  WorkflowId,
} from '../workflows/types';

export interface ReplyStats {
  readonly firstTokenMs?: number | undefined;
  readonly totalMs: number;
  readonly tokensPerSec?: number | undefined;
  readonly estimatedOutputTokens?: number | undefined;
  readonly chunkCount?: number | undefined;
  readonly onDevice: true;
}

export type TurnNoticeKind =
  | 'chunkCoverage'
  | 'fileTruncated'
  | 'historyTrimmed'
  | 'info'
  | 'warning'
  | 'error';

export interface TurnNoticeView {
  readonly kind: TurnNoticeKind;
  readonly text: string;
  readonly detail?: string | undefined;
  readonly processedChunks?: number | undefined;
  readonly availableChunks?: number | undefined;
  readonly omittedChunks?: number | undefined;
  readonly omittedLabels?: readonly string[] | undefined;
  readonly originalBytes?: number | undefined;
  readonly includedBytes?: number | undefined;
  readonly fileName?: string | undefined;
}

export interface ExchangeView {
  readonly id: string;
  readonly format: OutputFormat;
  readonly workflowId?: WorkflowId | undefined;
  readonly user: string;
  readonly assistant: string;
  readonly notice: string;
  readonly notices?: readonly TurnNoticeView[] | undefined;
  readonly stats?: ReplyStats | undefined;
  readonly followUps?: readonly FollowUpAction[] | undefined;
}

export interface ContextChipView {
  readonly id: string;
  readonly kind: ContextKind;
  readonly source: ContextSource;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly preview?: string | undefined;
  readonly tokens: number;
  readonly exact: boolean;
  readonly pinned: boolean;
  readonly enabled: boolean;
  readonly lazy?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}

export type RelatedCodeStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'unavailable' | 'error';

export interface RelatedCodeCandidateView {
  readonly id: string;
  readonly label: string;
  readonly relativePath: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly reason: string;
  readonly pinned: boolean;
}

export interface RelatedCodeStateView {
  readonly status: RelatedCodeStatus;
  readonly message?: string | undefined;
  readonly candidates: readonly RelatedCodeCandidateView[];
}

export interface ContextBudgetView {
  readonly usedInputTokens: number;
  readonly inputBudget: number;
  readonly reservedOutput: number;
  readonly totalWindow: number;
  readonly exact: boolean;
  readonly overflow: boolean;
}

export interface ConversationSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly turnCount: number;
  readonly temporary?: boolean | undefined;
}

export const MAX_WEBVIEW_PAYLOAD_BYTES = 1_048_576;
const MAX_WEBVIEW_ID_BYTES = 8_192;

export type PinTarget =
  | 'selection'
  | 'file'
  | 'diagnostics'
  | 'stagedDiff'
  | 'unstagedDiff'
  | 'terminal'
  | 'pick';

export type CodeActionOperation = 'insert' | 'applyDiff' | 'openUntitled';

export type WebviewToHostMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'draft'; readonly conversationId: string; readonly text: string }
  | { readonly type: 'send'; readonly conversationId: string; readonly text: string }
  | { readonly type: 'action'; readonly conversationId: string; readonly action: string }
  | { readonly type: 'stop'; readonly conversationId: string }
  | {
      readonly type: 'toggleContext';
      readonly conversationId: string;
      readonly itemId: string;
      readonly enabled: boolean;
    }
  | { readonly type: 'removeContext'; readonly conversationId: string; readonly itemId: string }
  | {
      readonly type: 'pinContext';
      readonly conversationId: string;
      readonly target?: PinTarget | undefined;
    }
  | { readonly type: 'regenerate'; readonly conversationId: string }
  | {
      readonly type: 'codeAction';
      readonly conversationId: string;
      readonly operation: CodeActionOperation;
      readonly code: string;
      readonly languageId?: string | undefined;
    }
  | { readonly type: 'switchConversation'; readonly id: string }
  | { readonly type: 'newConversation'; readonly temporary?: boolean | undefined }
  | { readonly type: 'deleteConversation'; readonly id: string }
  | { readonly type: 'findRelatedCode'; readonly conversationId: string }
  | {
      readonly type: 'pinRelatedCode';
      readonly conversationId: string;
      readonly candidateId: string;
    }
  | { readonly type: 'dismissRelatedCode'; readonly conversationId: string }
  | {
      readonly type: 'followUp';
      readonly conversationId: string;
      readonly actionId: string;
      readonly workflowId?: WorkflowId | undefined;
      readonly prompt?: string | undefined;
    };

const VALID_PIN_TARGETS: Readonly<Record<PinTarget, true>> = {
  selection: true,
  file: true,
  diagnostics: true,
  stagedDiff: true,
  unstagedDiff: true,
  terminal: true,
  pick: true,
};

const VALID_CODE_OPERATIONS: Readonly<Record<CodeActionOperation, true>> = {
  insert: true,
  applyDiff: true,
  openUntitled: true,
};

const VALID_WORKFLOW_IDS: Readonly<Record<WorkflowId, true>> = {
  explain: true,
  doc: true,
  commit: true,
  fix: true,
  review: true,
  tests: true,
  name: true,
  'explain-error': true,
  summarize: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoundedString(
  value: unknown,
  maxBytes: number,
  allowEmpty = false,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!allowEmpty && value.length === 0) return undefined;
  return Buffer.byteLength(value, 'utf8') <= maxBytes ? value : undefined;
}

function readOptionalBoundedString(
  value: unknown,
  maxBytes: number,
  allowEmpty = false,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  const parsed = readBoundedString(value, maxBytes, allowEmpty);
  return parsed !== undefined ? { ok: true, value: parsed } : { ok: false };
}

function isKnownKey<T extends string>(
  value: unknown,
  table: Readonly<Record<T, true>>,
): value is T {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

/** Validate and normalize an untrusted message received from the chat webview. */
export function parseWebviewToHostMessage(raw: unknown): WebviewToHostMessage | undefined {
  if (!isPlainRecord(raw) || typeof raw['type'] !== 'string') return undefined;
  const type = raw['type'];

  switch (type) {
    case 'ready':
      return { type: 'ready' };
    case 'newConversation': {
      const temporary = raw['temporary'];
      if (temporary !== undefined && typeof temporary !== 'boolean') return undefined;
      return temporary !== undefined
        ? { type: 'newConversation', temporary }
        : { type: 'newConversation' };
    }
    case 'switchConversation':
    case 'deleteConversation': {
      const id = readBoundedString(raw['id'], MAX_WEBVIEW_ID_BYTES);
      return id ? { type, id } : undefined;
    }
    default:
      break;
  }

  const conversationId = readBoundedString(raw['conversationId'], MAX_WEBVIEW_ID_BYTES);
  if (!conversationId) return undefined;

  switch (type) {
    case 'draft':
    case 'send': {
      const text = readBoundedString(raw['text'], MAX_WEBVIEW_PAYLOAD_BYTES, true);
      return text !== undefined ? { type, conversationId, text } : undefined;
    }
    case 'action': {
      const action = readBoundedString(raw['action'], MAX_WEBVIEW_ID_BYTES);
      return action ? { type, conversationId, action } : undefined;
    }
    case 'stop':
    case 'regenerate':
    case 'findRelatedCode':
    case 'dismissRelatedCode':
      return { type, conversationId };
    case 'pinRelatedCode': {
      const candidateId = readBoundedString(raw['candidateId'], MAX_WEBVIEW_ID_BYTES);
      return candidateId ? { type, conversationId, candidateId } : undefined;
    }
    case 'toggleContext': {
      const itemId = readBoundedString(raw['itemId'], MAX_WEBVIEW_ID_BYTES);
      const enabled = raw['enabled'];
      return itemId && typeof enabled === 'boolean'
        ? { type, conversationId, itemId, enabled }
        : undefined;
    }
    case 'removeContext': {
      const itemId = readBoundedString(raw['itemId'], MAX_WEBVIEW_ID_BYTES);
      return itemId ? { type, conversationId, itemId } : undefined;
    }
    case 'pinContext': {
      const rawTarget = raw['target'];
      if (rawTarget === undefined) return { type, conversationId };
      return isKnownKey(rawTarget, VALID_PIN_TARGETS)
        ? { type, conversationId, target: rawTarget }
        : undefined;
    }
    case 'codeAction': {
      const operation = raw['operation'];
      if (!isKnownKey(operation, VALID_CODE_OPERATIONS)) return undefined;
      const code = readBoundedString(raw['code'], MAX_WEBVIEW_PAYLOAD_BYTES, true);
      if (code === undefined) return undefined;
      const language = readOptionalBoundedString(raw['languageId'], MAX_WEBVIEW_ID_BYTES, true);
      if (!language.ok) return undefined;
      return language.value !== undefined && language.value.length > 0
        ? { type, conversationId, operation, code, languageId: language.value }
        : { type, conversationId, operation, code };
    }
    case 'followUp': {
      const actionId = readBoundedString(raw['actionId'], MAX_WEBVIEW_ID_BYTES);
      if (!actionId) return undefined;
      const rawWorkflowId = raw['workflowId'];
      if (rawWorkflowId !== undefined && !isKnownKey(rawWorkflowId, VALID_WORKFLOW_IDS)) {
        return undefined;
      }
      const prompt = readOptionalBoundedString(raw['prompt'], MAX_WEBVIEW_PAYLOAD_BYTES, true);
      if (!prompt.ok) return undefined;
      return {
        type,
        conversationId,
        actionId,
        ...(rawWorkflowId !== undefined ? { workflowId: rawWorkflowId } : {}),
        ...(prompt.value !== undefined ? { prompt: prompt.value } : {}),
      };
    }
    default:
      return undefined;
  }
}

export type HostToWebviewMessage =
  | { readonly type: 'focus' }
  | { readonly type: 'readiness'; readonly text: string }
  | { readonly type: 'selection'; readonly file: string | undefined }
  | { readonly type: 'restoreDraft'; readonly conversationId: string; readonly text: string }
  | { readonly type: 'delta'; readonly text: string }
  | {
      readonly type: 'state';
      readonly conversationId: string;
      readonly draft: string;
      readonly selectedFile: string | undefined;
      readonly turns: readonly ExchangeView[];
      readonly busy: boolean;
      readonly readiness: string;
      readonly contextChips: readonly ContextChipView[];
      readonly budget: ContextBudgetView | undefined;
      readonly slashCommands: readonly SlashCommandInfo[];
      readonly conversations: readonly ConversationSummary[];
      readonly temporary: boolean;
      readonly relatedCode?: RelatedCodeStateView | undefined;
      readonly canInsertOrApply: boolean;
      readonly hasCursorDiagnostic?: boolean | undefined;
      readonly hasStagedChanges?: boolean | undefined;
    };
