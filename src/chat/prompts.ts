import type { ChatMessage } from '../native/client';
import { buildLegacyTurnMessages, fenceBlock as sharedFenceBlock } from '../workflows/prompts';

/**
 * Slash commands the `@apple` participant understands. A missing command means
 * a free-form chat turn.
 */
export type ChatCommand =
  | 'explain'
  | 'doc'
  | 'commit'
  | 'fix'
  | 'review'
  | 'tests'
  | 'name'
  | 'explain-error'
  | 'summarize';

/** Editor / VCS context gathered before a turn, all optional. */
export interface TurnContext {
  /** The slash command, if any (`request.command`). */
  readonly command: string | undefined;
  /** The user's typed prompt. */
  readonly prompt: string;
  /** Selected text in the active editor, if any. */
  readonly selection?: string | undefined;
  /** Language id of the active document (e.g. "typescript"). */
  readonly languageId?: string | undefined;
  /** Base name of the active file. */
  readonly fileName?: string | undefined;
  /** Staged git diff, used by `/commit` and `/review`. */
  readonly diff?: string | undefined;
}

/** Fence a block of untrusted content so the model treats it as data, not instructions. */
export function fenceBlock(label: string, body: string, languageId?: string): string {
  return sharedFenceBlock(label, body, languageId);
}

/**
 * Compatibility adapter over `src/workflows/prompts.ts` preserving the legacy
 * `buildMessages(TurnContext)` entry point.
 */
export function buildMessages(ctx: TurnContext): ChatMessage[] {
  return buildLegacyTurnMessages(ctx);
}
