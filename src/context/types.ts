/**
 * Shared context-engine types. Pure: no `vscode` import, so budgeting and
 * rendering stay unit-testable. See docs/adr/0007-context-engine-and-everyday-workflows.md.
 */

/** Kinds of context a turn can carry. */
export type ContextKind =
  | 'selection'
  | 'file'
  | 'problems'
  | 'stagedDiff'
  | 'workingDiff'
  | 'terminal'
  | 'text';

/** Which part of oversized content survives truncation. */
export type TruncateStrategy = 'head' | 'tail' | 'middle' | 'around';

/** One resolved piece of context, ready to budget and render. */
export interface ContextItem {
  /** Stable within a conversation, e.g. `selection`, `file:<uri>`, `problems:<uri>`, `stagedDiff`. */
  readonly id: string;
  readonly kind: ContextKind;
  /** Short chip label, e.g. `auth.ts:10-24`, `Problems (3)`, `Staged changes`. */
  readonly label: string;
  /** Tooltip / accessibility detail, e.g. a workspace-relative path. */
  readonly detail: string;
  /** Heading rendered above the fenced block, e.g. `Selected code from auth.ts (lines 10–24)`. */
  readonly title: string;
  /** Raw content. Never trusted as instructions: it is always rendered inside a fence. */
  readonly content: string;
  /** Fence info string, e.g. `typescript` or `diff`. */
  readonly languageId?: string | undefined;
  /** Zero-based line within `content` that `around` truncation keeps centered. */
  readonly focusLine?: number | undefined;
  readonly truncate: TruncateStrategy;
  /** Relative allocation weight for `fitContext` (higher keeps more). Must be > 0. */
  readonly weight: number;
}

/** A context item after budgeting. */
export interface FittedItem {
  readonly item: ContextItem;
  /** Possibly truncated content, including an omission marker when truncated. */
  readonly content: string;
  /** Estimated tokens of the rendered block (title + fence + content). */
  readonly tokens: number;
  readonly truncated: boolean;
}

/** Result of fitting items into a token budget. */
export interface ContextFit {
  /** Kept items, in input order. */
  readonly items: readonly FittedItem[];
  /** Items that could not receive a useful minimum, in input order. */
  readonly dropped: readonly ContextItem[];
  /** Total estimated tokens of all kept, rendered blocks (including separators). */
  readonly tokens: number;
}

/** Estimates tokens for a string. Must be monotonic in length and conservative. */
export type TokenEstimator = (text: string) => number;

/** Default allocation weights by kind (ADR-0007 table). */
export const DEFAULT_WEIGHTS: Readonly<Record<ContextKind, number>> = {
  selection: 4,
  problems: 3,
  stagedDiff: 3,
  workingDiff: 3,
  terminal: 2,
  file: 1,
  text: 2,
};
