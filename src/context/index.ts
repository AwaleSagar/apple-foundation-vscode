export {
  type CollectContextOptions,
  ContextCollector,
  type ContextCollectorDependencies,
} from './collectors';
export { formatDiffSummary, parseUnifiedDiffStats, type UnifiedDiffStats } from './diff';
export {
  type GitDiffResult,
  type GitQueryOptions,
  type GitSourceRef,
  getRepoChangeSummary,
  getStagedDiff,
  getUnstagedDiff,
  onDidChangeGitState,
  type RepoChangeSummary,
  tryGetGitDiff,
} from './git';
export {
  computeBudgetWindow,
  contentCacheKey,
  countCache,
  estimateBudget,
  estimateTokens,
  FIXED_PROMPT_FRAMING_TOKENS,
  formatContextItem,
  formatContextItems,
  hashContent,
  MAX_TOKEN_CACHE_ENTRIES,
  MESSAGE_FRAMING_TOKENS,
  MIN_TRUNCATED_TOKENS,
  packContext,
  packContextSync,
  TokenCountCache,
  TRUNCATION_MARKER,
  utf8ByteLength,
} from './packer';
export {
  MAX_PINNED_FILE_BYTES,
  MAX_PINS_BYTES_PER_CONVERSATION,
  type PinDescriptor,
  PinnedContextStore,
} from './pins';
export {
  type DocumentSymbolLike,
  type FormattedSymbolOutline,
  findEnclosingSymbolIndex,
  formatSymbolOutline,
  type LocationLike,
  MAX_OUTLINE_LINES,
  type NormalizedSymbol,
  normalizeSymbols,
  type PositionLike,
  type RangeLike,
  type SymbolInformationLike,
  type SymbolInput,
} from './symbols';
export { TerminalObserver } from './terminal';
export {
  MAX_TERMINAL_BYTES,
  MAX_TERMINAL_LINES,
  MAX_TRACKED_TERMINALS,
  stripAnsiSequences,
  type TerminalExecutionSnapshot,
  type TerminalExecutionStartInfo,
  TerminalRingBuffer,
} from './terminalBuffer';
export {
  type BudgetBreakdown,
  CONTEXT_PRIORITIES,
  type ContextItem,
  type ContextItemMeta,
  type ContextKind,
  type ContextSnapshot,
  type ContextSource,
  type DeviceContextInfo,
  type DiffFileStat,
  type DroppedContextItem,
  type LineRange,
  type ModelLimits,
  type PackedContext,
  type PackedItem,
  type PackerInput,
} from './types';
