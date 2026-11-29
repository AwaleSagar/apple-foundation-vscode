/**
 * Message contract between the Local Chat host (src/ui/localChat.ts) and the
 * sidebar webview (media/chat/chat.js). The webview is plain JavaScript, so
 * these types document the shapes it must produce and accept.
 *
 * Invariants:
 * - Every webview→host message except `ready` carries the `conversationId` from
 *   the latest `state`. The host ignores messages for other conversations.
 * - The webview renders replies as sanitized Markdown (no HTML, links, or
 *   images) or literal text. It never receives absolute paths except in `detail`
 *   tooltips.
 * - Code sent back with `insertCode`, `applyCode`, or `newFile` is plain text the
 *   developer chose to act on. `applyCode` always opens a diff review.
 */
import type { ContextKind } from '../context/types';

export type TurnFormat = 'markdown' | 'code' | 'text';

/** Icon keys the webview knows how to draw. */
export type IconName =
  | 'code'
  | 'note'
  | 'commit'
  | 'wrench'
  | 'beaker'
  | 'eye'
  | 'terminal'
  | 'sparkle';

export interface TurnView {
  /** What the developer sent, as displayed: the prompt, or a label such as `/fix`. */
  readonly user: string;
  /** Labels of the context attached to this turn, shown beneath the question. */
  readonly context: readonly string[];
  readonly assistant: string;
  /** Trimming notice, `Stopped.`, or an error message. Empty when none. */
  readonly notice: string;
  readonly format: TurnFormat;
  /** True when `notice` reports a failure rather than trimming or a stop. */
  readonly failed: boolean;
  /** Offer **Use as Commit Message** for this reply. */
  readonly commit: boolean;
}

export interface ChipView {
  readonly id: string;
  readonly kind: ContextKind;
  readonly label: string;
  readonly detail: string;
  /** Included in the next message. */
  readonly enabled: boolean;
  /** Follows the editor (selection or active file). Implicit chips toggle but cannot be removed. */
  readonly implicit: boolean;
  /** Estimated tokens at full size. */
  readonly tokens: number;
}

export interface CommandView {
  /** Command name without the leading slash. */
  readonly name: string;
  readonly description: string;
  /** Label for a welcome-screen starter button. Omitted when the command is not a starter. */
  readonly starter?: string | undefined;
  readonly icon?: IconName | undefined;
  /** False when required context is missing. Disabled commands stay visible with `hint`. */
  readonly enabled: boolean;
  /** Why the command is disabled, e.g. `Select code first`. */
  readonly hint?: string | undefined;
}

export interface BudgetView {
  /** Estimated input tokens the next turn uses before the draft: system prompt, enabled context, and history. */
  readonly used: number;
  /** Input tokens available to one turn on this Mac. */
  readonly total: number;
}

/** Editor-dependent state, sent on its own when the editor or attachments change. */
export interface ContextUpdate {
  readonly chips: readonly ChipView[];
  readonly commands: readonly CommandView[];
  readonly budget?: BudgetView | undefined;
  /** Display name of the file with a non-empty selection, if any. */
  readonly selectedFile?: string | undefined;
  /** A writable text editor is available for **Insert** and **Apply**. */
  readonly canInsert: boolean;
}

export type HostMessage =
  | ({
      type: 'state';
      conversationId: string;
      draft: string;
      turns: readonly TurnView[];
      busy: boolean;
      readiness: string;
      /** The latest turn can be regenerated. */
      canRetry: boolean;
    } & ContextUpdate)
  | ({ type: 'context' } & ContextUpdate)
  | { type: 'delta'; text: string }
  | { type: 'readiness'; text: string }
  | { type: 'focus' }
  | { type: 'restoreDraft'; conversationId: string; text: string };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'send'; conversationId: string; text: string }
  /** Run a slash command with no extra prompt (welcome starters). `action` is a command name. */
  | { type: 'action'; conversationId: string; action: string }
  | { type: 'stop'; conversationId: string }
  | { type: 'draft'; conversationId: string; text: string }
  | { type: 'toggleContext'; conversationId: string; id: string }
  | { type: 'removeContext'; conversationId: string; id: string }
  | { type: 'addContext'; conversationId: string }
  | { type: 'retry'; conversationId: string }
  | { type: 'insertCode'; conversationId: string; code: string }
  | { type: 'applyCode'; conversationId: string; code: string }
  | { type: 'newFile'; conversationId: string; code: string; language?: string }
  | { type: 'useCommit'; conversationId: string; text: string };

/** Conservative token estimate shared by host and webview: `ceil(utf8Bytes / 3)`. */
export const BYTES_PER_TOKEN = 3;
