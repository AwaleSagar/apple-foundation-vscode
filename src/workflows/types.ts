import type { ContextItem, ContextKind, ContextSnapshot, PackedContext } from '../context/types';
import type { HistoryTurn } from '../core/history';
import type { OmittedChunkInfo } from './chunking';

export type WorkflowId =
  | 'explain'
  | 'doc'
  | 'commit'
  | 'fix'
  | 'review'
  | 'tests'
  | 'name'
  | 'explain-error'
  | 'summarize';

export type OutputFormat = 'markdown' | 'code' | 'text';
export type DeliveryTarget = 'chat' | 'proposal' | 'untitled';

export interface FollowUpAction {
  readonly id: string;
  readonly label: string;
  readonly workflowId?: WorkflowId | undefined;
  readonly command?: string | undefined;
  readonly prompt?: string | undefined;
  readonly when?: 'always' | 'has-selection' | 'has-diff' | 'has-diagnostics' | undefined;
}

export interface WorkflowPromptInput {
  readonly workflowId: WorkflowId;
  readonly prompt: string;
  readonly snapshot: ContextSnapshot;
  readonly formattedContext: string;
  readonly languageId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly selection?: string | undefined;
  readonly diff?: string | undefined;
  readonly includeCommitBody?: boolean | undefined;
  readonly editTags?: { readonly sel: string; readonly edit: string } | undefined;
}

export type PostProcessResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly normalized: boolean;
      readonly metadata?: Record<string, string> | undefined;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly retryHint: string;
      readonly fallbackText: string;
    };

export interface WorkflowSpec {
  readonly id: WorkflowId;
  readonly title: string;
  readonly slashCommand: string;
  readonly description: string;
  readonly exposeInParticipant: boolean;
  readonly outputFormat: OutputFormat;
  readonly defaultDelivery: DeliveryTarget;
  readonly saveToHistory: boolean;
  readonly supportsMapReduce: boolean;
  readonly requiredContextKinds: readonly ContextKind[];
  readonly maxOutputTokensCap?: number | undefined;
  readonly buildPrompt: (input: WorkflowPromptInput) => {
    readonly system: string;
    readonly user: string;
  };
  readonly postProcess: (raw: string, input: WorkflowPromptInput) => PostProcessResult;
  readonly followUps: readonly FollowUpAction[];
}

export interface WorkflowRunOptions {
  readonly workflowId?: WorkflowId | undefined;
  readonly prompt?: string | undefined;
  readonly customEntry?: PromptLibraryEntry | undefined;
  readonly snapshot: ContextSnapshot;
  readonly extraItems?: readonly ContextItem[] | undefined;
  readonly history?: readonly HistoryTurn[] | undefined;
  readonly includeCommitBody?: boolean | undefined;
  readonly deviceContext: { readonly context: number; readonly exact: boolean };
  readonly limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number };
  readonly onDelta?: ((text: string) => void) | undefined;
  readonly onProgress?: ((message: string) => void) | undefined;
  readonly onTrimmed?: (() => void) | undefined;
}

export type WorkflowNoticeKind =
  | 'chunks-omitted'
  | 'chunks-complete'
  | 'file-truncated'
  | 'history-trimmed';

export type WorkflowNoticeSeverity = 'info' | 'warning';

export interface WorkflowNotice {
  readonly kind: WorkflowNoticeKind;
  readonly severity: WorkflowNoticeSeverity;
  readonly message: string;
}

export interface ChunkCoverage {
  readonly processed: number;
  readonly available: number;
  readonly omitted: number;
  readonly complete: boolean;
  readonly omittedChunks: readonly OmittedChunkInfo[];
  readonly omittedLabels: readonly string[];
}

export interface TruncatedFileInfo {
  readonly fileName: string;
  readonly filePath: string;
  readonly originalBytes?: number | undefined;
  readonly includedBytes?: number | undefined;
  readonly limitBytes?: number | undefined;
}

export interface WorkflowCoverage {
  /** Present when map-reduce chunking ran. */
  readonly chunks?: ChunkCoverage | undefined;
  /** Input files truncated before splitting or packing (e.g. 32 KiB active-file cap). */
  readonly truncatedFiles: readonly TruncatedFileInfo[];
  /** True only when earlier conversation history turns were dropped. */
  readonly historyTrimmed: boolean;
  /** True when any input content was omitted or truncated (chunks omitted or files truncated). */
  readonly partial: boolean;
}

export interface WorkflowResult {
  readonly workflowId?: WorkflowId | undefined;
  readonly customPromptId?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly rawText: string;
  readonly outputFormat: OutputFormat;
  readonly delivery: DeliveryTarget;
  readonly chunked: boolean;
  readonly chunkCount: number;
  readonly availableChunkCount?: number | undefined;
  readonly omittedChunkCount?: number | undefined;
  readonly retried: boolean;
  /** True only when earlier conversation turns were trimmed (never for omitted chunks or truncated files). */
  readonly trimmed: boolean;
  readonly coverage?: WorkflowCoverage | undefined;
  readonly notices?: readonly WorkflowNotice[] | undefined;
  readonly firstTokenMs?: number | undefined;
  readonly totalMs: number;
  readonly tokensPerSec?: number | undefined;
  readonly packed: PackedContext;
  readonly followUps: readonly FollowUpAction[];
}

export interface PromptLibraryEntry {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly origin: 'user-setting' | 'workspace-file';
  readonly sourcePath?: string | undefined;
  readonly systemPrompt?: string | undefined;
  readonly template: string;
  readonly outputFormat: OutputFormat;
  readonly contextKinds?: readonly ContextKind[] | undefined;
}

export interface SlashCommandInfo {
  readonly id: string;
  readonly command: string;
  readonly title: string;
  readonly description: string;
  readonly source: 'builtin' | 'user-setting' | 'workspace-file';
}
