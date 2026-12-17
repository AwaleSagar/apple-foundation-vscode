import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import {
  ContextCollector,
  countCache,
  type DeviceContextInfo,
  type FindRelatedCodeOptions,
  findRelatedCode,
  onDidChangeGitState,
  type PinDescriptor,
  PinnedContextStore,
  packContextSync,
  pinRelatedCandidate,
  type RelatedCodeCandidate,
  type RelatedCodeResult,
  type TerminalObserver,
} from '../context';
import { readLimits } from '../core/config';
import { type HistoryTurn, takeRecentHistory } from '../core/history';
import type { EditTarget, ProposalReview } from '../inline/proposal';
import { proposalScheme } from '../inline/proposal';
import type { NativeClient } from '../native/client';
import {
  BASE_RULES,
  type PromptLibraryEntry,
  type PromptLibraryService,
  type SlashCommandInfo,
  WorkflowRegistry,
  type WorkflowSpec,
} from '../workflows';
import { chatView } from './chatView';
import {
  type ContextBudgetView,
  type ContextChipView,
  type ConversationSummary,
  type ExchangeView,
  type HostToWebviewMessage,
  type PinTarget,
  parseWebviewToHostMessage,
  type RelatedCodeStateView,
  type TurnNoticeView,
} from './protocol';
import {
  clearConversationStore,
  deriveConversationTitle,
  loadConversationStore,
  type PersistedConversation,
  saveConversationStore,
} from './storage';

export const MAX_HISTORY_TURNS = 40;
export const MAX_HISTORY_CHARS = 128_000;
export const PASSIVE_REFRESH_DEBOUNCE_MS = 300;
export const IDLE_COUNT_DEBOUNCE_MS = 750;
export const DRAFT_PERSIST_DEBOUNCE_MS = 500;

export function boundHistory(
  history: readonly HistoryTurn[],
  maxTurns = MAX_HISTORY_TURNS,
  maxChars = MAX_HISTORY_CHARS,
): HistoryTurn[] {
  let recent = takeRecentHistory(history, maxTurns);
  while (recent[0]?.role === 'assistant') {
    recent = recent.slice(1);
  }
  if (maxChars <= 0) return [];
  let totalChars = recent.reduce((sum, turn) => sum + turn.content.length, 0);
  let start = 0;
  while (start < recent.length && totalChars > maxChars) {
    const first = recent[start];
    const next = recent[start + 1];
    if (!first) break;
    if (first.role === 'user' && next?.role === 'assistant') {
      totalChars -= first.content.length + next.content.length;
      start += 2;
    } else {
      totalChars -= first.content.length;
      start += 1;
    }
  }
  return start === 0 ? recent : recent.slice(start);
}

export interface LocalChatDependencies {
  readonly storage?: vscode.Memento | undefined;
  readonly workflows?: WorkflowRegistry | undefined;
  readonly contextCollector?: ContextCollector | undefined;
  readonly pins?: PinnedContextStore | undefined;
  readonly proposalReview?: Pick<ProposalReview, 'preview' | 'generate'> | undefined;
  readonly promptLibrary?: PromptLibraryService | undefined;
  readonly terminalObserver?: TerminalObserver | undefined;
  readonly findRelatedCode?:
    | ((options?: FindRelatedCodeOptions) => Promise<RelatedCodeResult>)
    | undefined;
  readonly pinRelatedCandidate?: typeof pinRelatedCandidate | undefined;
}

interface LastRunSpec {
  readonly command?: string | undefined;
  readonly prompt: string;
  readonly source?: { readonly rootUri?: vscode.Uri | undefined } | undefined;
}

const MAX_CHIP_PREVIEW_CHARS = 240;

function buildChipPreview(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_CHIP_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_CHIP_PREVIEW_CHARS - 1)}…`;
}

interface ConversationSession {
  readonly id: string;
  readonly temporary: boolean;
  title: string;
  updatedAt: number;
  draft: string;
  readonly turns: ExchangeView[];
  history: HistoryTurn[];
  readonly enabledItemIds: Set<string>;
  readonly disabledItemIds: Set<string>;
  readonly turnHistoryCounts: WeakMap<ExchangeView, number>;
  relatedCode: RelatedCodeStateView;
  readonly relatedCandidates: Map<string, RelatedCodeCandidate>;
  lastRun?: LastRunSpec | undefined;
}

const VALIDATION_ERROR_MESSAGES = new Set([
  'No staged changes. Stage changes and try again.',
  'Repository selection cancelled.',
  'Select code in an editor first.',
  'Place the cursor on a diagnostic or select code to fix.',
  'No active error, failed terminal output, or prompt to explain.',
  'Open a file or select code to summarize.',
]);

function parseSlashInput(text: string): { commandName: string; rest: string } | undefined {
  const trimmed = text.trim();
  const match = /^\/([a-z0-9._-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match?.[1]) return undefined;
  return { commandName: match[1].toLowerCase(), rest: (match[2] ?? '').trim() };
}

function buildAssembledPayload(
  systemPrompt: string,
  history: readonly HistoryTurn[],
  formattedContext: string,
  userPrompt: string,
): string {
  const parts: string[] = [];
  if (systemPrompt) parts.push(systemPrompt);
  for (const turn of history) {
    if (turn.content) parts.push(turn.content);
  }
  if (formattedContext) parts.push(formattedContext);
  if (userPrompt) parts.push(userPrompt);
  return parts.join('\n\n');
}

export class LocalChat implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private active: vscode.CancellationTokenSource | undefined;
  private readiness = 'Checking Apple Intelligence…';
  private probe = 0;
  private focusOnReady = false;
  private disposed = false;

  private readonly storage: vscode.Memento | undefined;
  private readonly pins: PinnedContextStore;
  private readonly ownsCollectorPins: boolean;
  private readonly collector: ContextCollector;
  private readonly workflows: WorkflowRegistry;
  private readonly proposalReview: Pick<ProposalReview, 'preview' | 'generate'> | undefined;
  private readonly promptLibrary: PromptLibraryService | undefined;
  private readonly terminalObserver: TerminalObserver | undefined;
  private readonly relatedCodeFinder: (
    options?: FindRelatedCodeOptions,
  ) => Promise<RelatedCodeResult>;
  private readonly relatedCandidatePinner: typeof pinRelatedCandidate;

  private readonly sessions = new Map<string, ConversationSession>();
  private activeId: string;
  private deviceContext: DeviceContextInfo | undefined;
  private latestSnapshot: import('../context').ContextSnapshot | undefined;
  private lastValidEditor: vscode.TextEditor | undefined;

  private contextRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private contextRefreshCts: vscode.CancellationTokenSource | undefined;
  private idleCountTimer: ReturnType<typeof setTimeout> | undefined;
  private idleCountCts: vscode.CancellationTokenSource | undefined;
  private draftPersistTimer: ReturnType<typeof setTimeout> | undefined;
  private relatedCodeCts: vscode.CancellationTokenSource | undefined;

  private exactBudgetSignature: string | undefined;
  private exactBudgetView: ContextBudgetView | undefined;

  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly client: NativeClient,
    private readonly root: vscode.Uri,
    deps: LocalChatDependencies = {},
  ) {
    this.storage = deps.storage;
    this.proposalReview = deps.proposalReview;
    this.promptLibrary = deps.promptLibrary;
    this.terminalObserver = deps.terminalObserver;
    this.relatedCodeFinder = deps.findRelatedCode ?? ((options) => findRelatedCode(options));
    this.relatedCandidatePinner = deps.pinRelatedCandidate ?? pinRelatedCandidate;

    const sharedPins = deps.pins ?? deps.contextCollector?.pinnedStore ?? new PinnedContextStore();
    this.pins = sharedPins;
    this.collector =
      deps.contextCollector ??
      new ContextCollector({
        pins: sharedPins,
        terminalObserver: deps.terminalObserver,
      });
    this.ownsCollectorPins =
      !deps.contextCollector || deps.contextCollector.pinnedStore === sharedPins;

    this.workflows =
      deps.workflows ??
      new WorkflowRegistry(client, {
        contextCollector: this.collector,
        promptLibrary: deps.promptLibrary,
      });

    const loaded = loadConversationStore(this.storage);
    for (const saved of loaded.conversations) {
      this.pins.importPins(saved.id, saved.pins);
      this.sessions.set(saved.id, this.fromPersisted(saved));
    }

    if (loaded.activeId && this.sessions.has(loaded.activeId)) {
      this.activeId = loaded.activeId;
    } else if (loaded.conversations[0]) {
      this.activeId = loaded.conversations[0].id;
    } else {
      const fresh = this.createEmptySession();
      this.sessions.set(fresh.id, fresh);
      this.activeId = fresh.id;
    }

    this.captureValidEditor(vscode.window.activeTextEditor);

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('appleFoundation.model')) {
          this.invalidateExactBudget();
          void this.refresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (this.lastValidEditor?.document === doc) {
          this.lastValidEditor = undefined;
          this.sync();
        }
      }),
    );

    const promptSub = this.promptLibrary?.onDidChange(() => {
      this.sync();
    });
    if (promptSub) this.disposables.push(promptSub);
  }

  private get current(): ConversationSession {
    const existing = this.sessions.get(this.activeId);
    if (existing) return existing;
    const fresh = this.createEmptySession();
    this.sessions.set(fresh.id, fresh);
    this.activeId = fresh.id;
    return fresh;
  }

  private createEmptySession(temporary = false): ConversationSession {
    return {
      id: randomUUID(),
      temporary,
      title: temporary ? 'Temporary chat' : 'New chat',
      updatedAt: Date.now(),
      draft: '',
      turns: [],
      history: [],
      enabledItemIds: new Set<string>(),
      disabledItemIds: new Set<string>(),
      turnHistoryCounts: new WeakMap<ExchangeView, number>(),
      relatedCode: { status: 'idle', candidates: [] },
      relatedCandidates: new Map<string, RelatedCodeCandidate>(),
    };
  }

  private fromPersisted(saved: PersistedConversation): ConversationSession {
    return {
      id: saved.id,
      temporary: false,
      title: saved.title,
      updatedAt: saved.updatedAt,
      draft: saved.draft,
      turns: [...saved.turns],
      history: [...saved.history],
      enabledItemIds: new Set<string>(),
      disabledItemIds: new Set<string>(),
      turnHistoryCounts: new WeakMap<ExchangeView, number>(),
      relatedCode: { status: 'idle', candidates: [] },
      relatedCandidates: new Map<string, RelatedCodeCandidate>(),
    };
  }

  private toPersisted(session: ConversationSession): PersistedConversation {
    const pins: PinDescriptor[] = this.pins.exportPins(session.id);
    return {
      id: session.id,
      title: deriveConversationTitle(session.title, session.turns, session.draft),
      updatedAt: session.updatedAt,
      draft: session.draft,
      turns: [...session.turns],
      history: [...session.history],
      pins,
    };
  }

  private isValidWritableEditor(
    editor: vscode.TextEditor | undefined,
  ): editor is vscode.TextEditor {
    if (!editor || editor.document.isClosed) return false;
    const scheme = editor.document.uri.scheme;
    if (scheme === proposalScheme || scheme === 'output' || scheme === 'debug') return false;
    if (vscode.workspace.fs.isWritableFileSystem(scheme) === false) {
      return false;
    }
    return true;
  }

  private captureValidEditor(editor: vscode.TextEditor | undefined): void {
    if (this.isValidWritableEditor(editor)) {
      this.lastValidEditor = editor;
    }
  }

  private getTargetEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (this.isValidWritableEditor(active)) {
      this.lastValidEditor = active;
      return active;
    }
    if (this.isValidWritableEditor(this.lastValidEditor)) {
      return this.lastValidEditor;
    }
    this.lastValidEditor = undefined;
    const visible = vscode.window.visibleTextEditors.find((ed) => this.isValidWritableEditor(ed));
    if (visible) {
      this.lastValidEditor = visible;
      return visible;
    }
    return undefined;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.html = chatView(view.webview, this.root);
    this.captureValidEditor(vscode.window.activeTextEditor);

    const messageListener = view.webview.onDidReceiveMessage(async (rawMessage: unknown) => {
      await this.handleWebviewMessage(rawMessage);
    });

    let selection = this.selectedFile();
    const updateSelection = (force = false) => {
      this.captureValidEditor(vscode.window.activeTextEditor);
      const file = this.selectedFile();
      if (force || file !== selection) {
        selection = file;
        if (view.visible && !this.current.turns.length) {
          this.post({ type: 'selection', file });
        }
      }
      this.scheduleContextRefresh(force);
    };

    const listeners: vscode.Disposable[] = [
      messageListener,
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.captureValidEditor(editor);
        updateSelection(false);
      }),
      vscode.window.onDidChangeTextEditorSelection(() => {
        updateSelection(false);
      }),
      vscode.languages.onDidChangeDiagnostics(() => {
        this.scheduleContextRefresh(false);
      }),
      onDidChangeGitState(() => {
        this.scheduleContextRefresh(false);
      }),
      this.pins.onDidChange((convId) => {
        if (convId === this.activeId) {
          this.invalidateExactBudget();
          this.scheduleContextRefresh(true);
        }
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible) updateSelection(true);
      }),
    ];
    if (this.terminalObserver) {
      listeners.push(
        this.terminalObserver.onDidChange(() => {
          this.scheduleContextRefresh(false);
        }),
      );
    }

    const viewSubscription = vscode.Disposable.from(...listeners);
    view.onDidDispose(() => {
      viewSubscription.dispose();
      this.clearContextRefresh();
      this.clearIdleCount();
      if (this.view === view) this.view = undefined;
    });
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    const msg = parseWebviewToHostMessage(raw);
    if (!msg) return;
    if ('conversationId' in msg) {
      if (!this.sessions.has(msg.conversationId) || msg.conversationId !== this.activeId) {
        return;
      }
    }
    if (
      (msg.type === 'switchConversation' || msg.type === 'deleteConversation') &&
      !this.sessions.has(msg.id)
    ) {
      return;
    }

    switch (msg.type) {
      case 'ready':
        this.sync();
        if (this.focusOnReady) {
          this.focusOnReady = false;
          this.post({ type: 'focus' });
        }
        await this.refresh();
        await this.refreshContextSnapshot();
        break;

      case 'draft':
        if (typeof msg.text === 'string') {
          this.current.draft = msg.text;
          this.invalidateExactBudget();
          this.sync();
          this.scheduleDraftPersist();
          this.scheduleIdleCountRefinement();
        }
        break;

      case 'action':
        if (this.active) {
          this.sync();
        } else if (typeof msg.action === 'string' && msg.action) {
          await this.run(msg.action);
        }
        break;

      case 'stop':
        this.stop();
        break;

      case 'send':
        if (typeof msg.text === 'string' && msg.text.trim()) {
          if (this.active) {
            this.current.draft = msg.text;
            this.sync();
            this.post({
              type: 'restoreDraft',
              conversationId: this.activeId,
              text: msg.text,
            });
            void vscode.window.showInformationMessage(
              'Stop the current reply before starting another.',
            );
          } else {
            this.current.draft = '';
            this.invalidateExactBudget();
            await this.run(undefined, msg.text.trim());
          }
        } else {
          this.sync();
        }
        break;

      case 'toggleContext':
        if (this.active) {
          this.sync();
          return;
        }
        if (msg.enabled) {
          this.current.enabledItemIds.add(msg.itemId);
          this.current.disabledItemIds.delete(msg.itemId);
        } else {
          this.current.enabledItemIds.delete(msg.itemId);
          this.current.disabledItemIds.add(msg.itemId);
        }
        this.invalidateExactBudget();
        await this.refreshContextSnapshot();
        break;

      case 'removeContext':
        if (this.active) {
          this.sync();
          return;
        }
        this.pins.unpin(this.activeId, msg.itemId);
        this.current.enabledItemIds.delete(msg.itemId);
        this.current.disabledItemIds.delete(msg.itemId);
        this.invalidateExactBudget();
        await this.refreshContextSnapshot();
        if (!this.current.temporary) {
          await this.flushPersist();
        }
        break;

      case 'pinContext':
        await this.pinContext(msg.target, this.activeId);
        break;

      case 'regenerate':
        await this.regenerate();
        break;

      case 'codeAction':
        await this.handleCodeAction(msg.operation, msg.code, msg.languageId);
        break;

      case 'switchConversation':
        await this.switchConversation(msg.id);
        break;

      case 'newConversation':
        await this.newConversation(Boolean(msg.temporary));
        break;

      case 'deleteConversation':
        await this.deleteConversation(msg.id);
        break;

      case 'dismissRelatedCode':
        this.clearRelatedCodeLookup();
        this.current.relatedCandidates.clear();
        this.current.relatedCode = { status: 'idle', candidates: [] };
        this.sync();
        break;

      case 'findRelatedCode':
        await this.findRelatedCodeForActiveSession();
        break;

      case 'pinRelatedCode':
        await this.pinRelatedCodeCandidate(msg.candidateId);
        break;

      case 'followUp':
        if (this.active) {
          this.sync();
          return;
        }
        if (msg.workflowId) {
          await this.run(msg.workflowId, msg.prompt ?? '');
        } else if (msg.prompt?.trim()) {
          await this.run(undefined, msg.prompt.trim());
        }
        break;
    }
  }

  private selectedFile(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return undefined;
    if (!editor.document.getText(editor.selection).trim()) return undefined;
    return basename(editor.document.fileName);
  }

  private post(message: HostToWebviewMessage): void {
    void this.view?.webview.postMessage(message);
  }

  private clearContextRefresh(): void {
    if (this.contextRefreshTimer !== undefined) {
      clearTimeout(this.contextRefreshTimer);
      this.contextRefreshTimer = undefined;
    }
    this.contextRefreshCts?.cancel();
    this.contextRefreshCts?.dispose();
    this.contextRefreshCts = undefined;
  }

  private scheduleContextRefresh(immediate = false): void {
    if (this.disposed || this.active) return;
    this.clearContextRefresh();
    if (immediate) {
      void this.refreshContextSnapshot();
      return;
    }
    this.contextRefreshTimer = setTimeout(() => {
      this.contextRefreshTimer = undefined;
      void this.refreshContextSnapshot();
    }, PASSIVE_REFRESH_DEBOUNCE_MS);
  }

  private async collectForSession(
    session: ConversationSession,
    requiredKinds: readonly import('../context').ContextKind[] = [],
    source?: { readonly rootUri?: vscode.Uri | undefined },
    token?: vscode.CancellationToken,
  ): Promise<import('../context').ContextSnapshot> {
    const extraItems = this.ownsCollectorPins
      ? undefined
      : await this.pins.resolveItems(session.id, token);
    return this.collector.collect({
      conversationId: session.id,
      enabledKinds: requiredKinds,
      enabledItemIds: session.enabledItemIds,
      disabledItemIds: session.disabledItemIds,
      ...(extraItems && extraItems.length > 0 ? { extraItems } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(token !== undefined ? { token } : {}),
    });
  }

  async refreshContextSnapshot(): Promise<void> {
    if (this.disposed || this.active) return;
    this.contextRefreshCts?.cancel();
    this.contextRefreshCts?.dispose();
    const cts = new vscode.CancellationTokenSource();
    this.contextRefreshCts = cts;
    const session = this.current;
    try {
      const snapshot = await this.collectForSession(session, [], undefined, cts.token);
      if (
        this.disposed ||
        this.active ||
        cts.token.isCancellationRequested ||
        this.contextRefreshCts !== cts
      ) {
        return;
      }
      this.latestSnapshot = snapshot;
      this.invalidateExactBudget();
      this.sync();
      this.scheduleIdleCountRefinement();
    } catch {
      // Passive context refresh never interrupts the user on transient editor/git failures.
    } finally {
      if (this.contextRefreshCts === cts) {
        this.contextRefreshCts = undefined;
      }
      cts.dispose();
    }
  }

  private clearIdleCount(): void {
    if (this.idleCountTimer !== undefined) {
      clearTimeout(this.idleCountTimer);
      this.idleCountTimer = undefined;
    }
    this.idleCountCts?.cancel();
    this.idleCountCts?.dispose();
    this.idleCountCts = undefined;
  }

  private invalidateExactBudget(): void {
    this.exactBudgetSignature = undefined;
    this.exactBudgetView = undefined;
  }

  private computeBudgetSignature(
    session: ConversationSession,
    items: readonly import('../context').ContextItem[],
    limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number },
    device: DeviceContextInfo,
  ): string {
    const itemKey = items
      .filter((i) => i.enabled)
      .map((i) => `${i.id}:${i.contentHash ?? i.estimatedTokens}`)
      .join(',');
    return `${session.id}|${device.context}|${device.exact}|${limits.maxContextTokens}|${limits.maxOutputTokens}|${session.history.length}|${session.draft.length}:${session.draft}|${itemKey}`;
  }

  private toBudgetView(
    budget: ContextBudgetView,
    usedInputTokens = budget.usedInputTokens,
    exact = budget.exact,
  ): ContextBudgetView {
    return {
      usedInputTokens,
      inputBudget: budget.inputBudget,
      reservedOutput: budget.reservedOutput,
      totalWindow: budget.totalWindow,
      exact,
      overflow: usedInputTokens > budget.inputBudget || (exact === budget.exact && budget.overflow),
    };
  }

  private computeCurrentBudget(): ContextBudgetView {
    const session = this.current;
    const device = this.deviceContext ?? { context: 4096, exact: false };
    const limits = readLimits();
    const items = this.latestSnapshot?.items ?? [];
    const signature = this.computeBudgetSignature(session, items, limits, device);
    if (this.exactBudgetView && this.exactBudgetSignature === signature) {
      return this.exactBudgetView;
    }
    const packed = packContextSync({
      items,
      systemPrompt: BASE_RULES,
      userPrompt: session.draft,
      history: session.history,
      deviceContext: device,
      limits,
    });
    return this.toBudgetView(packed.budget);
  }

  private scheduleIdleCountRefinement(): void {
    this.clearIdleCount();
    if (this.disposed || this.active || this.client.generating) return;
    if (!this.deviceContext?.exact || typeof this.client.count !== 'function') return;
    if (!this.view?.visible) return;
    this.idleCountTimer = setTimeout(() => {
      this.idleCountTimer = undefined;
      void this.runIdleCountRefinement();
    }, IDLE_COUNT_DEBOUNCE_MS);
  }

  private async runIdleCountRefinement(): Promise<void> {
    if (this.disposed || this.active || this.client.generating) return;
    if (!this.deviceContext?.exact || typeof this.client.count !== 'function') return;
    if (!this.view?.visible) return;

    const session = this.current;
    const sessionId = session.id;
    const device = this.deviceContext;
    const limits = readLimits();
    const items = this.latestSnapshot?.items ?? [];
    const signature = this.computeBudgetSignature(session, items, limits, device);
    const packed = packContextSync({
      items,
      systemPrompt: BASE_RULES,
      userPrompt: session.draft,
      history: session.history,
      deviceContext: device,
      limits,
    });
    const assembled = buildAssembledPayload(
      BASE_RULES,
      packed.history,
      packed.formattedContext,
      session.draft,
    );

    const cached = countCache.get(assembled);
    if (cached !== undefined) {
      this.exactBudgetSignature = signature;
      this.exactBudgetView = this.toBudgetView(packed.budget, cached, true);
      this.sync();
      return;
    }

    const cts = new vscode.CancellationTokenSource();
    this.idleCountCts = cts;
    try {
      const actual = await this.client.count(assembled, cts.token);
      if (
        this.disposed ||
        cts.token.isCancellationRequested ||
        this.idleCountCts !== cts ||
        this.active ||
        this.client.generating ||
        this.current.id !== sessionId
      ) {
        return;
      }
      countCache.set(assembled, actual);
      this.exactBudgetSignature = signature;
      this.exactBudgetView = this.toBudgetView(packed.budget, actual, true);
      this.sync();
    } catch {
      // Fall back silently to synchronous conservative budget estimate.
    } finally {
      if (this.idleCountCts === cts) {
        this.idleCountCts = undefined;
      }
      cts.dispose();
    }
  }

  private scheduleDraftPersist(): void {
    if (!this.storage || this.disposed || this.current.temporary) return;
    if (this.draftPersistTimer !== undefined) {
      clearTimeout(this.draftPersistTimer);
    }
    this.draftPersistTimer = setTimeout(() => {
      this.draftPersistTimer = undefined;
      void this.flushPersist();
    }, DRAFT_PERSIST_DEBOUNCE_MS);
  }

  private clearRelatedCodeLookup(): void {
    this.relatedCodeCts?.cancel();
    this.relatedCodeCts?.dispose();
    this.relatedCodeCts = undefined;
    const session = this.sessions.get(this.activeId);
    if (session?.relatedCode.status === 'loading') {
      session.relatedCode = { status: 'idle', candidates: [] };
    }
  }

  private isCandidatePinned(sessionId: string, candidate: RelatedCodeCandidate): boolean {
    const existing = this.pins.list(sessionId);
    return existing.some((pin) => {
      if (pin.kind === 'symbol' && candidate.kind === 'symbol' && candidate.range) {
        return (
          pin.uri === candidate.uri &&
          pin.range.startLine === candidate.range.startLine &&
          pin.range.endLine === candidate.range.endLine
        );
      }
      if (pin.kind === 'file') {
        return (
          pin.uri === candidate.uri &&
          (!pin.range ||
            (pin.range.startLine === candidate.line && pin.range.endLine === candidate.endLine))
        );
      }
      return false;
    });
  }

  async findRelatedCodeForActiveSession(): Promise<void> {
    if (this.disposed || this.active) {
      this.sync();
      return;
    }
    this.clearRelatedCodeLookup();
    const cts = new vscode.CancellationTokenSource();
    this.relatedCodeCts = cts;
    const session = this.current;
    const sessionId = session.id;

    session.relatedCandidates.clear();
    session.relatedCode = {
      status: 'loading',
      message: 'Finding related code…',
      candidates: [],
    };
    this.sync();

    try {
      // Symbol providers can belong to other extensions. Keep chat drafts private.
      const editor = vscode.window.activeTextEditor;
      const result = await this.relatedCodeFinder({
        ...(editor ? { uri: editor.document.uri, position: editor.selection.active } : {}),
        token: cts.token,
      });
      if (
        this.disposed ||
        cts.token.isCancellationRequested ||
        this.relatedCodeCts !== cts ||
        this.current.id !== sessionId
      ) {
        return;
      }

      session.relatedCandidates.clear();
      const candidates = result.candidates.map((candidate) => {
        session.relatedCandidates.set(candidate.id, candidate);
        return {
          id: candidate.id,
          label: candidate.label,
          relativePath: candidate.relativePath,
          ...(candidate.line !== undefined ? { line: candidate.line } : {}),
          ...(candidate.endLine !== undefined ? { endLine: candidate.endLine } : {}),
          reason: candidate.reason,
          pinned: this.isCandidatePinned(sessionId, candidate),
        };
      });

      session.relatedCode = {
        status: result.status,
        ...(result.message !== undefined ? { message: result.message } : {}),
        candidates,
      };
      this.sync();
    } catch (error) {
      if (
        this.disposed ||
        cts.token.isCancellationRequested ||
        this.relatedCodeCts !== cts ||
        this.current.id !== sessionId
      ) {
        return;
      }
      session.relatedCandidates.clear();
      session.relatedCode = {
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
        candidates: [],
      };
      this.sync();
    } finally {
      if (this.relatedCodeCts === cts) {
        this.relatedCodeCts = undefined;
      }
      cts.dispose();
    }
  }

  async pinRelatedCodeCandidate(candidateId: string): Promise<void> {
    if (this.disposed || this.active) {
      this.sync();
      return;
    }
    const session = this.current;
    const candidate = session.relatedCandidates.get(candidateId);
    if (!candidate) return;

    const pinned = await this.relatedCandidatePinner(this.pins, session.id, candidate);
    if (!pinned) {
      void vscode.window.showInformationMessage(
        'Could not pin related file. It may be excluded, too large, or outside the trusted workspace.',
      );
      return;
    }

    if (this.disposed || this.sessions.get(session.id) !== session) {
      this.pins.clear(session.id);
      return;
    }
    session.updatedAt = Date.now();
    this.invalidateExactBudget();
    await this.refreshContextSnapshot();
    if (!session.temporary) {
      await this.flushPersist();
    }
  }

  private clearDraftPersistTimer(): void {
    if (this.draftPersistTimer !== undefined) {
      clearTimeout(this.draftPersistTimer);
      this.draftPersistTimer = undefined;
    }
  }

  private async flushPersist(): Promise<void> {
    this.clearDraftPersistTimer();
    if (!this.storage) return;
    const savedSessions = Array.from(this.sessions.values()).filter((s) => !s.temporary);
    const conversations = savedSessions.map((s) => this.toPersisted(s));
    const activeSession = this.sessions.get(this.activeId);
    const persistedActiveId =
      activeSession && !activeSession.temporary
        ? activeSession.id
        : (savedSessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? '');
    const saved = await saveConversationStore(this.storage, {
      version: 1,
      activeId: persistedActiveId,
      conversations,
    });
    const retainedIds = new Set(saved.conversations.map((c) => c.id));
    for (const [existingId, session] of this.sessions.entries()) {
      if (!session.temporary && !retainedIds.has(existingId)) {
        this.sessions.delete(existingId);
        this.pins.clear(existingId);
      }
    }
  }

  private buildContextChipViews(): ContextChipView[] {
    const items = this.latestSnapshot?.items ?? [];
    const exact = Boolean(this.deviceContext?.exact);
    return items.map((item) => {
      const preview = buildChipPreview(item.content);
      const truncated =
        item.meta?.kind === 'terminal' || item.meta?.kind === 'file' ? item.meta.truncated : false;
      return {
        id: item.id,
        kind: item.kind,
        source: item.source,
        label: item.label,
        ...(item.detail !== undefined ? { detail: item.detail } : {}),
        ...(preview !== undefined ? { preview } : {}),
        tokens: item.exactTokens ?? item.estimatedTokens,
        exact: item.exactTokens !== undefined && exact,
        pinned: item.pinned,
        enabled: item.enabled,
        ...(item.lazy ? { lazy: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    });
  }

  private hasCursorDiagnosticNow(): boolean {
    if (
      this.latestSnapshot?.items.some(
        (item) =>
          item.kind === 'diagnostics' &&
          item.meta?.kind === 'diagnostics' &&
          item.meta.scope === 'cursor' &&
          item.meta.count > 0,
      )
    ) {
      return true;
    }
    const editor = this.getTargetEditor();
    if (!editor) return false;
    const diags = vscode.languages.getDiagnostics(editor.document.uri);
    if (diags.length === 0) return false;
    const minLine = Math.min(editor.selection.start.line, editor.selection.active.line) - 2;
    const maxLine = Math.max(editor.selection.end.line, editor.selection.active.line) + 2;
    return diags.some((d) => d.range.end.line >= minLine && d.range.start.line <= maxLine);
  }

  private buildConversationSummaries(): ConversationSummary[] {
    return Array.from(this.sessions.values())
      .filter((session) => !session.temporary)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((session) => ({
        id: session.id,
        title: deriveConversationTitle(session.title, session.turns, session.draft),
        updatedAt: session.updatedAt,
        turnCount: session.turns.length,
      }));
  }

  private getSlashCommands(): SlashCommandInfo[] {
    return this.workflows.listSlashCommands();
  }

  private sync(): void {
    const session = this.current;
    this.post({
      type: 'state',
      conversationId: session.id,
      draft: session.draft,
      selectedFile: this.selectedFile(),
      turns: session.turns.map((turn) => ({ ...turn })),
      busy: !!this.active,
      readiness: this.readiness,
      contextChips: this.buildContextChipViews(),
      budget: this.computeCurrentBudget(),
      slashCommands: this.getSlashCommands(),
      conversations: this.buildConversationSummaries(),
      temporary: session.temporary,
      relatedCode: {
        ...session.relatedCode,
        candidates: session.relatedCode.candidates.map((item) => {
          const candidate = session.relatedCandidates.get(item.id);
          return { ...item, pinned: !!candidate && this.isCandidatePinned(session.id, candidate) };
        }),
      },
      canInsertOrApply: this.getTargetEditor() !== undefined,
      hasCursorDiagnostic: this.hasCursorDiagnosticNow(),
      hasStagedChanges: Boolean(this.latestSnapshot?.hasStagedDiff),
    });
  }

  async refresh(): Promise<string> {
    const probe = ++this.probe;
    let readiness: string;
    try {
      const status = await this.client.status();
      if (status.context > 0) {
        this.deviceContext = { context: status.context, exact: Boolean(status.exact) };
      }
      const effective = Math.min(status.context, Math.max(512, readLimits().maxContextTokens));
      readiness =
        status.reason ??
        (effective < status.context
          ? `On device · ${effective.toLocaleString()} / ${status.context.toLocaleString()} tokens`
          : `On device · ${status.context.toLocaleString()} tokens`);
    } catch (error) {
      readiness = error instanceof Error ? error.message : String(error);
    }
    if (this.probe === probe) {
      this.readiness = readiness;
      this.post({ type: 'readiness', text: readiness });
      this.sync();
      this.scheduleIdleCountRefinement();
    }
    return readiness;
  }

  private async ensureDeviceContext(token: vscode.CancellationToken): Promise<DeviceContextInfo> {
    if (this.deviceContext) return this.deviceContext;
    try {
      const status = await this.client.status(token);
      if (status.reason && status.context <= 0) {
        throw new Error(status.reason);
      }
      this.deviceContext = {
        context: status.context > 0 ? status.context : 4096,
        exact: Boolean(status.exact),
      };
      return this.deviceContext;
    } catch (error) {
      if (token.isCancellationRequested) throw new Error('Cancelled.');
      if (error instanceof Error && error.message) throw error;
      return { context: 4096, exact: false };
    }
  }

  async focus(): Promise<void> {
    this.focusOnReady = !this.view?.visible;
    await vscode.commands.executeCommand('appleFoundation.localChat.focus');
    this.post({ type: 'focus' });
  }

  stop(): void {
    this.active?.cancel();
  }

  clear(): void {
    void this.newConversation();
  }

  private discardTemporarySessions(exceptId?: string): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.temporary && id !== exceptId) {
        this.sessions.delete(id);
        this.pins.clear(id);
      }
    }
  }

  async newConversation(temporary = false): Promise<void> {
    this.stop();
    this.active = undefined;
    this.clearRelatedCodeLookup();
    if (this.draftPersistTimer !== undefined && !this.current.temporary) {
      await this.flushPersist();
    } else {
      this.clearDraftPersistTimer();
    }
    this.discardTemporarySessions();
    const fresh = this.createEmptySession(temporary);
    this.sessions.set(fresh.id, fresh);
    this.activeId = fresh.id;
    this.invalidateExactBudget();
    await this.refreshContextSnapshot();
    this.sync();
    if (!temporary) {
      await this.flushPersist();
    }
  }

  async switchConversation(id: string): Promise<void> {
    if (!id || id === this.activeId || !this.sessions.has(id)) return;
    if (this.active) {
      this.stop();
      this.active = undefined;
    }
    this.clearRelatedCodeLookup();
    if (this.draftPersistTimer !== undefined && !this.current.temporary) {
      await this.flushPersist();
    } else {
      this.clearDraftPersistTimer();
    }
    const target = this.sessions.get(id);
    this.discardTemporarySessions(id);
    this.activeId = id;
    const session = this.current;
    session.updatedAt = Date.now();
    this.invalidateExactBudget();
    await this.refreshContextSnapshot();
    this.sync();
    if (!target?.temporary) {
      await this.flushPersist();
    }
  }

  async deleteConversation(id: string): Promise<void> {
    const target = this.sessions.get(id);
    if (!id || !target) return;
    if (!target.temporary) {
      const choice = await vscode.window.showWarningMessage(
        'Delete this conversation?',
        { modal: true },
        'Delete',
      );
      if (choice !== 'Delete' || !this.sessions.has(id)) return;
    }
    if (id === this.activeId && this.active) {
      this.stop();
      this.active = undefined;
    }
    this.sessions.delete(id);
    this.pins.clear(id);
    if (this.sessions.size === 0) {
      const fresh = this.createEmptySession();
      this.sessions.set(fresh.id, fresh);
      this.activeId = fresh.id;
    } else if (id === this.activeId) {
      const next = Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      this.activeId = next ? next.id : this.current.id;
    }
    this.invalidateExactBudget();
    await this.refreshContextSnapshot();
    this.sync();
    if (!target.temporary) {
      await this.flushPersist();
    }
  }

  async clearAllHistory(): Promise<void> {
    this.stop();
    this.active = undefined;
    this.clearDraftPersistTimer();
    this.clearIdleCount();
    this.clearRelatedCodeLookup();
    for (const id of this.sessions.keys()) {
      this.pins.clear(id);
    }
    this.sessions.clear();
    const fresh = this.createEmptySession();
    this.sessions.set(fresh.id, fresh);
    this.activeId = fresh.id;
    this.invalidateExactBudget();
    await clearConversationStore(this.storage);
    await this.refreshContextSnapshot();
    this.sync();
  }

  async pinContext(target?: PinTarget, conversationId = this.activeId): Promise<void> {
    if (!this.sessions.has(conversationId)) return;
    let resolvedTarget: PinTarget | undefined = target;

    if (!resolvedTarget || resolvedTarget === 'pick') {
      const editor = this.getTargetEditor();
      const hasSelection = Boolean(
        editor && !editor.selection.isEmpty && editor.document.getText(editor.selection).trim(),
      );
      const hasDiagnostics = Boolean(
        editor && vscode.languages.getDiagnostics(editor.document.uri).length > 0,
      );
      const hasTerminal = Boolean(
        this.terminalObserver?.getSnapshot() ?? this.terminalObserver?.getLatestSnapshot(),
      );
      const picks: ({ readonly target: PinTarget } & vscode.QuickPickItem)[] = [];
      if (hasSelection) {
        picks.push({ label: 'Pin active selection', target: 'selection' });
      }
      if (editor) {
        picks.push({
          label: `Pin file (${basename(editor.document.fileName)})`,
          target: 'file',
        });
      }
      if (hasDiagnostics) {
        picks.push({ label: 'Pin file diagnostics', target: 'diagnostics' });
      }
      picks.push(
        { label: 'Pin staged diff', target: 'stagedDiff' },
        { label: 'Pin unstaged diff', target: 'unstagedDiff' },
      );
      if (hasTerminal) {
        picks.push({ label: 'Pin latest terminal output', target: 'terminal' });
      }

      const choice = await vscode.window.showQuickPick(picks, {
        placeHolder: 'Choose context to pin to this conversation',
      });
      if (!choice) return;
      resolvedTarget = choice.target;
    }

    const editor = this.getTargetEditor();
    let pinnedSomething = false;

    switch (resolvedTarget) {
      case 'selection': {
        if (editor && !editor.selection.isEmpty) {
          const content = editor.document.getText(editor.selection);
          if (content.trim()) {
            const relPath = vscode.workspace.asRelativePath(editor.document.uri, false);
            this.pins.pinSelection(conversationId, {
              content,
              uri: editor.document.uri.toString(),
              filePath: relPath,
              languageId: editor.document.languageId,
              range: {
                startLine: editor.selection.start.line + 1,
                endLine: editor.selection.end.line + 1,
              },
            });
            pinnedSomething = true;
          }
        }
        if (!pinnedSomething) {
          void vscode.window.showInformationMessage('Select code in an editor to pin it.');
          return;
        }
        break;
      }
      case 'file': {
        if (!editor) {
          void vscode.window.showInformationMessage('Open a file in an editor to pin it.');
          return;
        }
        const pinned = await this.pins.pinFile(conversationId, editor.document.uri);
        pinnedSomething = pinned !== undefined;
        break;
      }
      case 'diagnostics': {
        if (!editor) {
          void vscode.window.showInformationMessage('Open a file with diagnostics to pin.');
          return;
        }
        if (vscode.languages.getDiagnostics(editor.document.uri).length === 0) {
          void vscode.window.showInformationMessage('No diagnostics found in the active file.');
          return;
        }
        const pinned = this.pins.pinDiagnostics(conversationId, editor.document.uri);
        if (!pinned) {
          void vscode.window.showInformationMessage('No diagnostics found in the active file.');
          return;
        }
        pinnedSomething = true;
        break;
      }
      case 'stagedDiff': {
        this.pins.pinDiff(conversationId, true);
        pinnedSomething = true;
        break;
      }
      case 'unstagedDiff': {
        this.pins.pinDiff(conversationId, false);
        pinnedSomething = true;
        break;
      }
      case 'terminal': {
        const snap =
          this.terminalObserver?.getSnapshot() ?? this.terminalObserver?.getLatestSnapshot();
        const pinned = this.pins.pinTerminal(conversationId, snap);
        if (!pinned) {
          void vscode.window.showInformationMessage(
            'No terminal command output has been captured yet.',
          );
          return;
        }
        pinnedSomething = true;
        break;
      }
    }

    if (pinnedSomething) {
      const targetSession = this.sessions.get(conversationId);
      if (targetSession) targetSession.updatedAt = Date.now();
      this.invalidateExactBudget();
      await this.refreshContextSnapshot();
      if (!targetSession?.temporary) {
        await this.flushPersist();
      }
    }
  }

  private async handleCodeAction(
    operation: 'insert' | 'applyDiff' | 'openUntitled',
    code: string,
    languageId?: string,
  ): Promise<void> {
    if (!code) return;
    if (operation === 'openUntitled') {
      const doc = await vscode.workspace.openTextDocument({
        content: code,
        ...(languageId ? { language: languageId } : {}),
      });
      await vscode.window.showTextDocument(doc);
      return;
    }

    const editor = this.getTargetEditor();
    if (!editor) {
      void vscode.window.showInformationMessage(
        operation === 'insert'
          ? 'Open a writable editor to insert code.'
          : 'Open a writable editor to apply this change.',
      );
      return;
    }

    if (operation === 'insert') {
      const ok = await editor.edit((builder) => {
        if (editor.selection.isEmpty) {
          builder.insert(editor.selection.active, code);
        } else {
          builder.replace(editor.selection, code);
        }
      });
      if (!ok) {
        void vscode.window.showWarningMessage('Could not insert code into the active editor.');
      }
      return;
    }

    if (operation === 'applyDiff') {
      if (!this.proposalReview?.preview) {
        void vscode.window.showInformationMessage('Diff preview is unavailable.');
        return;
      }
      const target: EditTarget = {
        document: editor.document,
        version: editor.document.version,
        range: editor.selection,
      };
      await this.proposalReview.preview(target, code, 'Apply from Local Chat');
    }
  }

  async regenerate(): Promise<string | undefined> {
    if (this.active) {
      void vscode.window.showInformationMessage('Stop the current reply before starting another.');
      return undefined;
    }
    const session = this.current;
    const lastTurn = session.turns.at(-1);
    if (!lastTurn) return undefined;

    const parsed = lastTurn.user.startsWith('/') ? parseSlashInput(lastTurn.user) : undefined;
    const lastRun: LastRunSpec =
      session.lastRun ??
      (parsed
        ? {
            command: lastTurn.workflowId ?? parsed.commandName,
            prompt: parsed.rest,
          }
        : {
            command: lastTurn.workflowId,
            prompt: lastTurn.workflowId ? '' : lastTurn.user,
          });

    session.turns.pop();
    const addedHistory = session.turnHistoryCounts.get(lastTurn);
    if (addedHistory !== undefined) {
      if (addedHistory > 0 && session.history.length >= addedHistory) {
        session.history.splice(session.history.length - addedHistory, addedHistory);
      }
    } else if (
      lastTurn.assistant.trim() &&
      session.history.length >= 2 &&
      session.history.at(-1)?.role === 'assistant' &&
      session.history.at(-1)?.content === lastTurn.assistant &&
      session.history.at(-2)?.role === 'user'
    ) {
      session.history.splice(session.history.length - 2, 2);
    }

    this.invalidateExactBudget();
    this.sync();
    return this.run(lastRun.command, lastRun.prompt, lastRun.source);
  }

  private resolveExecutionTarget(
    command: string | undefined,
    prompt: string,
  ): {
    readonly spec?: WorkflowSpec | undefined;
    readonly customEntry?: PromptLibraryEntry | undefined;
    readonly effectivePrompt: string;
    readonly displayUser: string;
    readonly invokedAsCommand: boolean;
  } {
    if (command !== undefined) {
      const spec = this.workflows.get(command);
      if (spec) {
        const cleanPrompt = prompt.trim();
        return {
          spec,
          effectivePrompt: cleanPrompt,
          displayUser: cleanPrompt ? `/${spec.slashCommand} ${cleanPrompt}` : spec.title,
          invokedAsCommand: true,
        };
      }
      const customEntry = this.workflows.resolveCustomPrompt(command);
      if (customEntry) {
        const cleanPrompt = prompt.trim();
        return {
          customEntry,
          effectivePrompt: cleanPrompt,
          displayUser: cleanPrompt ? `/${customEntry.name} ${cleanPrompt}` : customEntry.title,
          invokedAsCommand: true,
        };
      }
      throw new Error(`Unknown workflow: ${command}`);
    }

    const parsed = parseSlashInput(prompt);
    if (parsed) {
      const spec = this.workflows.get(parsed.commandName);
      if (spec) {
        return {
          spec,
          effectivePrompt: parsed.rest,
          displayUser: parsed.rest ? `/${spec.slashCommand} ${parsed.rest}` : spec.title,
          invokedAsCommand: true,
        };
      }
      const customEntry = this.workflows.resolveCustomPrompt(parsed.commandName);
      if (customEntry) {
        return {
          customEntry,
          effectivePrompt: parsed.rest,
          displayUser: parsed.rest ? `/${customEntry.name} ${parsed.rest}` : customEntry.title,
          invokedAsCommand: true,
        };
      }
    }

    return {
      effectivePrompt: prompt,
      displayUser: prompt,
      invokedAsCommand: false,
    };
  }

  async run(
    command: string | undefined,
    prompt = '',
    source?: { rootUri?: vscode.Uri | undefined },
  ): Promise<string | undefined> {
    if (this.active) {
      void vscode.window.showInformationMessage('Stop the current reply before starting another.');
      return undefined;
    }

    const session = this.current;
    const cancellation = new vscode.CancellationTokenSource();
    this.active = cancellation;
    this.clearIdleCount();
    this.clearContextRefresh();

    let turn: ExchangeView | undefined;
    let invokedAsCommand = command !== undefined;

    try {
      const resolved = this.resolveExecutionTarget(command, prompt);
      invokedAsCommand = resolved.invokedAsCommand;
      const requiredKinds = resolved.spec
        ? resolved.spec.requiredContextKinds
        : (resolved.customEntry?.contextKinds ?? []);

      const snapshot = await this.collectForSession(
        session,
        requiredKinds,
        source,
        cancellation.token,
      );
      if (cancellation.token.isCancellationRequested) return undefined;
      this.latestSnapshot = snapshot;

      const deviceContext = await this.ensureDeviceContext(cancellation.token);
      if (cancellation.token.isCancellationRequested) return undefined;

      // Validate workflow prerequisites before opening the sidebar or appending a turn.
      if (resolved.spec) {
        const hasDiff =
          snapshot.hasStagedDiff ||
          snapshot.items.some((i) => i.kind === 'stagedDiff' && i.content.trim() !== '');
        if ((resolved.spec.id === 'commit' || resolved.spec.id === 'review') && !hasDiff) {
          throw new Error('No staged changes. Stage changes and try again.');
        }
        if (
          (resolved.spec.id === 'explain' || resolved.spec.id === 'doc') &&
          !resolved.effectivePrompt.trim() &&
          !snapshot.selectionText?.trim() &&
          !snapshot.items.some(
            (i) =>
              (i.enabled || resolved.spec?.requiredContextKinds.includes(i.kind)) &&
              i.kind !== 'stagedDiff' &&
              i.kind !== 'unstagedDiff' &&
              (i.content.trim() !== '' || i.kind === 'excerpt'),
          )
        ) {
          throw new Error('Select code in an editor first.');
        }
      }

      session.lastRun = {
        command: resolved.spec?.id ?? resolved.customEntry?.id,
        prompt: resolved.effectivePrompt,
        source,
      };
      if (session.turns.length === 0) {
        session.title = deriveConversationTitle(undefined, [], resolved.displayUser);
      }
      session.updatedAt = Date.now();

      const mutableTurn: {
        id: string;
        format: ExchangeView['format'];
        workflowId?: ExchangeView['workflowId'];
        user: string;
        assistant: string;
        notice: string;
        notices?: ExchangeView['notices'];
        stats?: ExchangeView['stats'];
        followUps?: ExchangeView['followUps'];
      } = {
        id: randomUUID(),
        format: resolved.spec?.outputFormat ?? resolved.customEntry?.outputFormat ?? 'markdown',
        ...(resolved.spec ? { workflowId: resolved.spec.id } : {}),
        user: resolved.displayUser,
        assistant: '',
        notice: '',
      };
      turn = mutableTurn;
      session.turns.push(mutableTurn);
      this.sync();

      if (command && !cancellation.token.isCancellationRequested) {
        await this.focus();
      }

      const result = await this.workflows.run(
        {
          workflowId: resolved.spec?.id,
          customEntry: resolved.customEntry,
          prompt: resolved.effectivePrompt,
          snapshot,
          history: session.history,
          deviceContext,
          limits: readLimits(),
          onDelta: (text) => {
            if (this.active !== cancellation) return;
            mutableTurn.assistant += text;
            this.post({ type: 'delta', text });
          },
          onProgress: (message) => {
            if (this.active !== cancellation) return;
            mutableTurn.notice = message;
            this.sync();
          },
          onTrimmed: () => {
            if (this.active !== cancellation) return;
            mutableTurn.notice = 'Earlier turns were trimmed to fit the context window.';
            this.sync();
          },
        },
        cancellation.token,
      );

      if (this.active !== cancellation) return undefined;

      mutableTurn.format = result.outputFormat;
      mutableTurn.assistant = result.text;
      mutableTurn.stats = {
        onDevice: true,
        totalMs: result.totalMs,
        ...(result.firstTokenMs !== undefined ? { firstTokenMs: result.firstTokenMs } : {}),
        ...(result.tokensPerSec !== undefined ? { tokensPerSec: result.tokensPerSec } : {}),
        ...(result.chunkCount > 1 ? { chunkCount: result.chunkCount } : {}),
      };
      if (result.followUps.length > 0) {
        mutableTurn.followUps = result.followUps;
      }

      const turnNotices: TurnNoticeView[] = [];
      const coverage = result.coverage;
      if (coverage) {
        if (coverage.chunks) {
          const chunks = coverage.chunks;
          const chunkMsg =
            result.notices?.find(
              (n) => n.kind === (chunks.omitted > 0 ? 'chunks-omitted' : 'chunks-complete'),
            )?.message ??
            (chunks.omitted > 0
              ? `Processed ${chunks.processed} of ${chunks.available} chunks (${chunks.omitted} omitted).`
              : `Summarized across ${chunks.processed} chunks.`);
          turnNotices.push({
            kind: 'chunkCoverage',
            text: chunkMsg,
            processedChunks: chunks.processed,
            availableChunks: chunks.available,
            omittedChunks: chunks.omitted,
            ...(chunks.omittedLabels.length > 0 ? { omittedLabels: chunks.omittedLabels } : {}),
          });
        }
        const fileNotices = result.notices?.filter((n) => n.kind === 'file-truncated') ?? [];
        for (let i = 0; i < coverage.truncatedFiles.length; i++) {
          const tf = coverage.truncatedFiles[i];
          if (!tf) continue;
          const fileMsg =
            fileNotices[i]?.message ??
            `${tf.fileName} was truncated to fit the ${Math.round((tf.limitBytes ?? 32_768) / 1024)} KiB file limit before analysis.`;
          turnNotices.push({
            kind: 'fileTruncated',
            text: fileMsg,
            fileName: tf.fileName,
            ...(tf.originalBytes !== undefined ? { originalBytes: tf.originalBytes } : {}),
            ...(tf.includedBytes !== undefined ? { includedBytes: tf.includedBytes } : {}),
          });
        }
        if (coverage.historyTrimmed || result.trimmed) {
          const histMsg =
            result.notices?.find((n) => n.kind === 'history-trimmed')?.message ??
            'Earlier turns were trimmed to fit the context window.';
          turnNotices.push({
            kind: 'historyTrimmed',
            text: histMsg,
          });
        }
      } else {
        if (result.trimmed) {
          turnNotices.push({
            kind: 'historyTrimmed',
            text: 'Earlier turns were trimmed to fit the context window.',
          });
        } else if (result.chunked) {
          turnNotices.push({
            kind: 'chunkCoverage',
            text: `Summarized across ${result.chunkCount} chunks.`,
            processedChunks: result.chunkCount,
            availableChunks: result.chunkCount,
            omittedChunks: 0,
          });
        }
      }

      if (turnNotices.length > 0) {
        mutableTurn.notices = turnNotices;
        mutableTurn.notice = turnNotices.map((n) => n.text).join(' ');
      } else if (mutableTurn.notice.startsWith('Summarizing chunk')) {
        mutableTurn.notice = '';
      }

      const shouldSaveHistory = resolved.spec ? resolved.spec.saveToHistory : true;
      const historyUserContent = resolved.effectivePrompt.trim() || resolved.displayUser;
      if (shouldSaveHistory && historyUserContent && result.text.trim()) {
        session.history = boundHistory([
          ...session.history,
          { role: 'user', content: historyUserContent },
          { role: 'assistant', content: result.text },
        ]);
        session.turnHistoryCounts.set(mutableTurn, 2);
      } else {
        session.turnHistoryCounts.set(mutableTurn, 0);
      }

      session.updatedAt = Date.now();
      this.invalidateExactBudget();
      return result.text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        turn &&
        turn.assistant === '' &&
        !cancellation.token.isCancellationRequested &&
        VALIDATION_ERROR_MESSAGES.has(message)
      ) {
        const idx = session.turns.indexOf(turn);
        if (idx >= 0) session.turns.splice(idx, 1);
        if (session.turns.length === 0) {
          session.title = deriveConversationTitle(undefined, [], session.draft);
          session.lastRun = undefined;
        }
        turn = undefined;
      }
      if (turn) {
        const mutable = turn as { notice: string };
        mutable.notice = cancellation.token.isCancellationRequested ? 'Stopped.' : message;
        if (invokedAsCommand && !cancellation.token.isCancellationRequested) {
          await this.focus();
        }
      } else if (
        !cancellation.token.isCancellationRequested &&
        message !== 'Repository selection cancelled.'
      ) {
        void vscode.window.showInformationMessage(message);
      }
      return undefined;
    } finally {
      if (this.active === cancellation) {
        this.active = undefined;
        this.sync();
        if (!session.temporary) {
          void this.flushPersist();
        }
        this.scheduleIdleCountRefinement();
      }
      cancellation.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.active = undefined;
    this.clearContextRefresh();
    this.clearIdleCount();
    this.clearDraftPersistTimer();
    this.clearRelatedCodeLookup();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }
}
