import type { HistoryTurn } from '../core/history';

export type ContextKind =
  | 'selection'
  | 'excerpt'
  | 'outline'
  | 'diagnostics'
  | 'stagedDiff'
  | 'unstagedDiff'
  | 'terminal'
  | 'file'
  | 'reference';

export type ContextSource = 'auto' | 'pinned' | 'workflow';

export interface DiffFileStat {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly added: number;
  readonly deleted: number;
  readonly isBinary: boolean;
}

export type ContextItemMeta =
  | {
      readonly kind: 'diff';
      readonly repoRoot: string;
      readonly staged: boolean;
      readonly files: readonly DiffFileStat[];
      readonly totalAdded: number;
      readonly totalDeleted: number;
    }
  | {
      readonly kind: 'diagnostics';
      readonly scope: 'cursor' | 'file';
      readonly count: number;
      readonly errorCount: number;
      readonly warningCount: number;
    }
  | {
      readonly kind: 'terminal';
      readonly terminalName: string;
      readonly commandLine: string;
      readonly exitCode?: number | undefined;
      readonly cwd?: string | undefined;
      readonly truncated: boolean;
    }
  | {
      readonly kind: 'outline';
      readonly symbolCount: number;
      readonly enclosingSymbol?: string | undefined;
    }
  | {
      readonly kind: 'file';
      readonly truncated: boolean;
      readonly originalBytes: number;
      readonly includedBytes: number;
      readonly limitBytes: number;
      readonly fileName?: string | undefined;
    };

export interface LineRange {
  /** 1-based inclusive start line. */
  readonly startLine: number;
  /** 1-based inclusive end line. */
  readonly endLine: number;
}

export interface ContextItem {
  readonly id: string;
  readonly kind: ContextKind;
  readonly source: ContextSource;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly content: string;
  readonly languageId?: string | undefined;
  readonly filePath?: string | undefined;
  readonly uri?: string | undefined;
  readonly range?: LineRange | undefined;
  readonly priority: number;
  readonly pinned: boolean;
  readonly enabled: boolean;
  readonly truncatable: boolean;
  /** True when the item is a lightweight chip whose body is materialized on demand. */
  readonly lazy?: boolean | undefined;
  readonly estimatedTokens: number;
  readonly exactTokens?: number | undefined;
  readonly contentHash?: string | undefined;
  readonly meta?: ContextItemMeta | undefined;
}

export interface ContextSnapshot {
  readonly capturedAt: number;
  readonly activeUri?: string | undefined;
  readonly fileName?: string | undefined;
  readonly filePath?: string | undefined;
  readonly languageId?: string | undefined;
  readonly cursorLine?: number | undefined;
  readonly selectionText?: string | undefined;
  readonly selectionRange?: LineRange | undefined;
  readonly hasStagedDiff: boolean;
  readonly hasUnstagedDiff: boolean;
  readonly diagnosticCount: number;
  readonly items: readonly ContextItem[];
  readonly warnings: readonly string[];
}

export interface DeviceContextInfo {
  readonly context: number;
  readonly exact: boolean;
}

export interface ModelLimits {
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
}

export interface PackerInput {
  readonly items: readonly ContextItem[];
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly history: readonly HistoryTurn[];
  readonly deviceContext: DeviceContextInfo;
  readonly limits: ModelLimits;
  readonly tokenCounter?: ((text: string) => Promise<number>) | undefined;
  readonly reserveHeadroomTokens?: number | undefined;
  /** Minimum budget share kept for auto context when history is long (default 0.4). */
  readonly minAutoContextShare?: number | undefined;
}

export interface PackedItem {
  readonly item: ContextItem;
  readonly allocatedTokens: number;
  readonly truncated: boolean;
  readonly includedContent: string;
}

export interface DroppedContextItem {
  readonly item: ContextItem;
  readonly reason: 'disabled' | 'budget' | 'oversized';
}

export interface BudgetBreakdown {
  readonly totalWindow: number;
  readonly inputBudget: number;
  readonly reservedOutput: number;
  readonly systemTokens: number;
  readonly promptTokens: number;
  readonly historyTokens: number;
  readonly contextTokens: number;
  readonly usedInputTokens: number;
  readonly remainingInputTokens: number;
  readonly exact: boolean;
  readonly overflow: boolean;
}

export interface PackedContext {
  readonly included: readonly PackedItem[];
  readonly dropped: readonly DroppedContextItem[];
  readonly history: readonly HistoryTurn[];
  readonly historyTrimmed: boolean;
  readonly formattedContext: string;
  readonly budget: BudgetBreakdown;
}

export const CONTEXT_PRIORITIES = {
  pinned: 1000,
  selection: 900,
  workflow: 860,
  cursorDiagnostics: 820,
  excerpt: 650,
  outline: 520,
  fileDiagnostics: 480,
  terminal: 360,
  stagedDiff: 340,
  unstagedDiff: 300,
  file: 400,
  reference: 880,
} as const;
