import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryTurn } from '../core/history';

const infoMessages: string[] = [];
const warningMessages: { message: string; options: unknown; items: string[] }[] = [];
const activeEditorListeners: ((editor: unknown) => void)[] = [];
const selectionListeners: ((event: unknown) => void)[] = [];
const openTextDocuments: { options: unknown; doc: unknown }[] = [];
let mockActiveTextEditor: unknown;
let mockQuickPickChoice: unknown;
let mockWarningChoice: string | undefined;

vi.mock('vscode', async () => {
  const base = await vi.importActual<typeof import('../test/mocks/vscode')>('../test/mocks/vscode');
  return {
    ...base,
    workspace: {
      ...base.workspace,
      openTextDocument: (options: unknown) => {
        const doc = { options };
        openTextDocuments.push({ options, doc });
        return Promise.resolve(doc);
      },
    },
    window: {
      ...base.window,
      get activeTextEditor() {
        return mockActiveTextEditor;
      },
      showInformationMessage: (message: string) => {
        infoMessages.push(message);
        return Promise.resolve(undefined);
      },
      showWarningMessage: (message: string, optionsOrItem?: unknown, ...items: string[]) => {
        const allItems = typeof optionsOrItem === 'string' ? [optionsOrItem, ...items] : items;
        const options = typeof optionsOrItem === 'string' ? undefined : optionsOrItem;
        warningMessages.push({ message, options, items: allItems });
        return Promise.resolve(mockWarningChoice);
      },
      showQuickPick: () => Promise.resolve(mockQuickPickChoice),
      onDidChangeActiveTextEditor: (listener: (editor: unknown) => void) => {
        activeEditorListeners.push(listener);
        return new base.Disposable(() => {
          const idx = activeEditorListeners.indexOf(listener);
          if (idx >= 0) activeEditorListeners.splice(idx, 1);
        });
      },
      onDidChangeTextEditorSelection: (listener: (event: unknown) => void) => {
        selectionListeners.push(listener);
        return new base.Disposable(() => {
          const idx = selectionListeners.indexOf(listener);
          if (idx >= 0) selectionListeners.splice(idx, 1);
        });
      },
    },
  };
});

import * as vscode from 'vscode';
import { type ContextCollector, countCache } from '../context';
import type { ChatMessage, NativeClient } from '../native/client';
import type { WorkflowRegistry } from '../workflows';
import { boundHistory, LocalChat, MAX_HISTORY_CHARS, MAX_HISTORY_TURNS } from './localChat';
import { loadConversationStore } from './storage';

function makeExchanges(count: number, contentSize = 10): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  for (let i = 0; i < count; i++) {
    turns.push(
      { role: 'user', content: `u${i}:${'x'.repeat(contentSize)}` },
      { role: 'assistant', content: `a${i}:${'y'.repeat(contentSize)}` },
    );
  }
  return turns;
}

describe('boundHistory', () => {
  it('caps retained turns to MAX_HISTORY_TURNS keeping the newest exchanges', () => {
    const turns = makeExchanges(30);
    const bounded = boundHistory(turns);
    expect(bounded).toHaveLength(MAX_HISTORY_TURNS);
    expect(bounded[0]?.role).toBe('user');
    expect(bounded[0]?.content.startsWith('u10:')).toBe(true);
    expect(bounded.at(-1)?.content.startsWith('a29:')).toBe(true);
  });

  it('drops an orphan leading assistant turn when maxTurns is odd', () => {
    const turns = makeExchanges(3);
    const bounded = boundHistory(turns, 3, 10_000);
    expect(bounded).toHaveLength(2);
    expect(bounded[0]?.role).toBe('user');
    expect(bounded[0]?.content.startsWith('u2:')).toBe(true);
  });

  it('drops oldest user+assistant exchanges to stay within maxChars', () => {
    const turns = makeExchanges(5, 100);
    // Each exchange is ~206 chars; 450 chars fits 2 newest exchanges (4 turns).
    const bounded = boundHistory(turns, MAX_HISTORY_TURNS, 450);
    expect(bounded).toHaveLength(4);
    expect(bounded[0]?.role).toBe('user');
    expect(bounded[0]?.content.startsWith('u3:')).toBe(true);
    expect(bounded.at(-1)?.content.startsWith('a4:')).toBe(true);
    const totalChars = bounded.reduce((sum, turn) => sum + turn.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(450);
  });

  it('returns empty history when even the latest exchange exceeds MAX_HISTORY_CHARS', () => {
    const turns: HistoryTurn[] = [
      { role: 'user', content: 'u'.repeat(MAX_HISTORY_CHARS) },
      { role: 'assistant', content: 'a'.repeat(100) },
    ];
    expect(boundHistory(turns)).toEqual([]);
  });
});

describe('LocalChat send-race and bounded history', () => {
  beforeEach(() => {
    infoMessages.length = 0;
    mockActiveTextEditor = undefined;
    mockQuickPickChoice = undefined;
    openTextDocuments.length = 0;
    activeEditorListeners.length = 0;
    selectionListeners.length = 0;
    countCache.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores draft via restoreDraft and keeps host draft when send races an active turn', async () => {
    let releaseFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sentMessages: Record<string, unknown>[] = [];
    let receiveMessage!: (message: Record<string, unknown>) => Promise<void>;

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (_messages, _limits, _token, onDelta) => {
        onDelta('first answer');
        await firstTurn;
      }),
    } as unknown as NativeClient;

    const view = {
      visible: true,
      webview: {
        cspSource: 'vscode-webview://test',
        options: {},
        html: '',
        asWebviewUri: (uri: { path: string }) => uri,
        postMessage: (message: Record<string, unknown>) => {
          sentMessages.push(message);
          return Promise.resolve(true);
        },
        onDidReceiveMessage: (handler: (message: Record<string, unknown>) => Promise<void>) => {
          receiveMessage = handler;
          return { dispose: () => undefined };
        },
      },
      onDidChangeVisibility: () => ({ dispose: () => undefined }),
      onDidDispose: () => ({ dispose: () => undefined }),
    } as unknown as vscode.WebviewView;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'));
    chat.resolveWebviewView(view);

    await receiveMessage({ type: 'ready' });
    const initialState = sentMessages.find((m) => m['type'] === 'state');
    const conversationId = initialState?.['conversationId'] as string;
    expect(conversationId).toBeTruthy();

    // Start first turn (stays active until releaseFirst is called).
    const firstRun = receiveMessage({ type: 'send', conversationId, text: 'first prompt' });
    await Promise.resolve();
    await Promise.resolve();

    // Simulate a racing send arriving while the first turn is still active.
    sentMessages.length = 0;
    await receiveMessage({ type: 'send', conversationId, text: 'second draft text' });

    const stateAfterReject = sentMessages.find((m) => m['type'] === 'state');
    const restore = sentMessages.find((m) => m['type'] === 'restoreDraft');
    expect(stateAfterReject?.['draft']).toBe('second draft text');
    expect(stateAfterReject?.['busy']).toBe(true);
    expect(restore).toEqual({
      type: 'restoreDraft',
      conversationId,
      text: 'second draft text',
    });
    expect(infoMessages).toContain('Stop the current reply before starting another.');

    // If webview reloads via 'ready', draft is still preserved on the host.
    sentMessages.length = 0;
    await receiveMessage({ type: 'ready' });
    expect(sentMessages.find((m) => m['type'] === 'state')?.['draft']).toBe('second draft text');

    // Racing action while busy also syncs state back so starter buttons unlock.
    sentMessages.length = 0;
    await receiveMessage({ type: 'action', conversationId, action: 'commit' });
    expect(sentMessages.some((m) => m['type'] === 'state')).toBe(true);

    releaseFirst();
    await firstRun;
    chat.dispose();
  });

  it('bounds history sent to client.generate across many turns', async () => {
    const observedLengths: number[] = [];
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi
        .fn()
        .mockImplementation(async (messages: ChatMessage[], _limits, _token, onDelta) => {
          observedLengths.push(messages.length);
          onDelta('ok');
        }),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'));
    for (let i = 0; i < 25; i++) {
      await chat.run(undefined, `prompt ${i}`);
    }
    // Each call gets 1 system message + up to MAX_HISTORY_TURNS history messages + 1 current user message.
    const maxObserved = Math.max(...observedLengths);
    expect(maxObserved).toBeLessThanOrEqual(MAX_HISTORY_TURNS + 2);
    expect(observedLengths.at(-1)).toBe(MAX_HISTORY_TURNS + 2);
    chat.dispose();
  });
});

function createFakeView() {
  const sentMessages: Record<string, unknown>[] = [];
  let receiveMessage!: (message: Record<string, unknown>) => Promise<void>;
  const view = {
    visible: true,
    webview: {
      cspSource: 'vscode-webview://test',
      options: {},
      html: '',
      asWebviewUri: (uri: { path: string }) => uri,
      postMessage: (message: Record<string, unknown>) => {
        sentMessages.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (handler: (message: Record<string, unknown>) => Promise<void>) => {
        receiveMessage = handler;
        return { dispose: () => undefined };
      },
    },
    onDidChangeVisibility: () => ({ dispose: () => undefined }),
    onDidDispose: () => ({ dispose: () => undefined }),
  } as unknown as vscode.WebviewView;
  return {
    view,
    sentMessages,
    receiveMessage: (msg: Record<string, unknown>) => receiveMessage(msg),
    latestState: () =>
      [...sentMessages].reverse().find((m) => m['type'] === 'state') as
        | Record<string, unknown>
        | undefined,
  };
}

function createMemoryMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    keys: () => Array.from(store.keys()),
    get: <T>(key: string, defaultValue?: T) =>
      store.has(key) ? (store.get(key) as T) : (defaultValue as T),
    update: async (key: string, value: unknown) => {
      if (value === undefined) store.delete(key);
      else store.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

function createFakeEditor(
  selectedText = 'const a = 1;',
  fullText = 'function f() {\n  const a = 1;\n}\n',
) {
  const inserts: { pos: unknown; text: string }[] = [];
  const replaces: { range: unknown; text: string }[] = [];
  const document = {
    fileName: '/ws/app.ts',
    languageId: 'typescript',
    version: 3,
    isClosed: false,
    uri: vscode.Uri.file('/ws/app.ts'),
    getText: (range?: unknown) => (range ? selectedText : fullText),
  };
  const selection =
    selectedText.length === 0
      ? new vscode.Selection(1, 2, 1, 2)
      : new vscode.Selection(1, 2, 1, 14);
  const editor = {
    document,
    selection,
    edit: vi.fn(
      async (
        cb: (builder: {
          insert: (p: unknown, t: string) => void;
          replace: (r: unknown, t: string) => void;
        }) => void,
      ) => {
        cb({
          insert: (pos, text) => inserts.push({ pos, text }),
          replace: (range, text) => replaces.push({ range, text }),
        });
        return true;
      },
    ),
  };
  return { editor, inserts, replaces };
}

describe('LocalChat 0.5 context chips, debouncing, persistence, regenerate, and code actions', () => {
  beforeEach(() => {
    infoMessages.length = 0;
    mockActiveTextEditor = undefined;
    mockQuickPickChoice = undefined;
    openTextDocuments.length = 0;
    activeEditorListeners.length = 0;
    selectionListeners.length = 0;
    countCache.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes free-form context chips, toggles lazy items on, and pins/removes items', async () => {
    const { editor } = createFakeEditor();
    mockActiveTextEditor = editor;

    let seenPrompt = '';
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096, exact: false }),
      generate: vi
        .fn()
        .mockImplementation(async (messages: ChatMessage[], _limits, _token, onDelta) => {
          seenPrompt = messages.map((m) => m.content).join('\n');
          onDelta('Done');
        }),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'));
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });

    const state1 = fake.latestState();
    const conversationId = state1?.['conversationId'] as string;
    const chips1 = state1?.['contextChips'] as { id: string; enabled: boolean; pinned: boolean }[];
    expect(chips1.find((c) => c.id === 'auto:selection')?.enabled).toBe(true);
    expect(chips1.find((c) => c.id === 'auto:excerpt')?.enabled).toBe(false);
    expect(chips1.find((c) => c.id === 'auto:outline')?.enabled).toBe(false);

    // Toggle excerpt chip on -> becomes enabled in state and materializes into prompt.
    await fake.receiveMessage({
      type: 'toggleContext',
      conversationId,
      itemId: 'auto:excerpt',
      enabled: true,
    });
    const chips2 = fake.latestState()?.['contextChips'] as {
      id: string;
      enabled: boolean;
      tokens: number;
    }[];
    const excerptChip = chips2.find((c) => c.id === 'auto:excerpt');
    expect(excerptChip?.enabled).toBe(true);
    expect((excerptChip?.tokens ?? 0) > 0).toBe(true);

    // Pin selection explicitly and verify pinned chip appears, then remove it.
    await fake.receiveMessage({ type: 'pinContext', conversationId, target: 'selection' });
    const chips3 = fake.latestState()?.['contextChips'] as { id: string; pinned: boolean }[];
    const pinnedChip = chips3.find((c) => c.pinned);
    expect(pinnedChip).toBeDefined();

    await fake.receiveMessage({ type: 'send', conversationId, text: 'check excerpt' });
    expect(seenPrompt).toContain('function f()');

    if (pinnedChip) {
      await fake.receiveMessage({
        type: 'removeContext',
        conversationId,
        itemId: pinnedChip.id,
      });
      const chips4 = fake.latestState()?.['contextChips'] as { id: string; pinned: boolean }[];
      expect(chips4.some((c) => c.id === pinnedChip.id)).toBe(false);
    }

    chat.dispose();
  });

  it('debounces passive refresh (>=300ms) and runs at most one idle count (>=750ms, never while generating)', async () => {
    vi.useFakeTimers();
    const collectSpy = vi.fn().mockResolvedValue({
      capturedAt: Date.now(),
      hasStagedDiff: false,
      hasUnstagedDiff: false,
      diagnosticCount: 0,
      items: [],
      warnings: [],
    });
    const collector = {
      collect: collectSpy,
      materializeChip: vi.fn(),
      pinnedStore: undefined,
    } as unknown as ContextCollector;

    let isGenerating = false;
    const countSpy = vi.fn().mockResolvedValue(144);
    const client = {
      get generating() {
        return isGenerating;
      },
      status: vi.fn().mockResolvedValue({ context: 4096, exact: true }),
      count: countSpy,
      generate: vi.fn().mockResolvedValue(undefined),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), {
      contextCollector: collector,
    });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const conversationId = fake.latestState()?.['conversationId'] as string;

    collectSpy.mockClear();
    countSpy.mockClear();

    // Rapid selection events coalesce into a single passive refresh after >= 300ms.
    for (const listener of selectionListeners) listener({});
    for (const listener of selectionListeners) listener({});
    for (const listener of selectionListeners) listener({});
    expect(collectSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(299);
    expect(collectSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(collectSpy).toHaveBeenCalledTimes(1);

    // Rapid typing uses synchronous estimates; count() fires once >= 750ms after settling.
    countSpy.mockClear();
    await fake.receiveMessage({ type: 'draft', conversationId, text: 'one' });
    await vi.advanceTimersByTimeAsync(200);
    await fake.receiveMessage({ type: 'draft', conversationId, text: 'one two' });
    await vi.advanceTimersByTimeAsync(200);
    await fake.receiveMessage({ type: 'draft', conversationId, text: 'one two three unique' });
    expect(countSpy).not.toHaveBeenCalled();
    expect((fake.latestState()?.['budget'] as { exact: boolean })?.exact).toBe(false);

    await vi.advanceTimersByTimeAsync(749);
    expect(countSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(countSpy).toHaveBeenCalledTimes(1);
    const refinedBudget = fake.latestState()?.['budget'] as {
      usedInputTokens: number;
      exact: boolean;
    };
    expect(refinedBudget.exact).toBe(true);
    expect(refinedBudget.usedInputTokens).toBe(144);

    // Never invokes count() while client.generating is true.
    countSpy.mockClear();
    isGenerating = true;
    await fake.receiveMessage({ type: 'draft', conversationId, text: 'while busy text' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(countSpy).not.toHaveBeenCalled();

    chat.dispose();
  });

  it('persists conversations to workspaceState, supports switching/deleting, and wipes via clearAllHistory', async () => {
    const memento = createMemoryMemento();
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (_m, _l, _t, onDelta) => {
        onDelta('reply text');
      }),
    } as unknown as NativeClient;

    const chat1 = new LocalChat(client, vscode.Uri.file('/ext'), {
      storage: memento,
    });
    const fake1 = createFakeView();
    chat1.resolveWebviewView(fake1.view);
    await fake1.receiveMessage({ type: 'ready' });
    const firstId = fake1.latestState()?.['conversationId'] as string;

    await fake1.receiveMessage({
      type: 'send',
      conversationId: firstId,
      text: 'first chat question',
    });
    await fake1.receiveMessage({ type: 'newConversation' });
    const secondId = fake1.latestState()?.['conversationId'] as string;
    expect(secondId).not.toBe(firstId);
    await fake1.receiveMessage({
      type: 'send',
      conversationId: secondId,
      text: 'second chat question',
    });
    chat1.dispose();

    // Hydrate into a fresh LocalChat instance.
    const chat2 = new LocalChat(client, vscode.Uri.file('/ext'), {
      storage: memento,
    });
    const fake2 = createFakeView();
    chat2.resolveWebviewView(fake2.view);
    await fake2.receiveMessage({ type: 'ready' });
    const hydrated = fake2.latestState();
    expect(hydrated?.['conversationId']).toBe(secondId);
    expect((hydrated?.['conversations'] as unknown[] | undefined)?.length).toBe(2);

    await fake2.receiveMessage({ type: 'switchConversation', id: firstId });
    expect(fake2.latestState()?.['conversationId']).toBe(firstId);
    expect((fake2.latestState()?.['turns'] as { user: string }[] | undefined)?.[0]?.user).toBe(
      'first chat question',
    );

    mockWarningChoice = 'Delete';
    try {
      await fake2.receiveMessage({ type: 'deleteConversation', id: secondId });
    } finally {
      mockWarningChoice = undefined;
    }
    expect((fake2.latestState()?.['conversations'] as unknown[] | undefined)?.length).toBe(1);

    await chat2.clearAllHistory();
    expect(loadConversationStore(memento).conversations).toEqual([]);
    expect(fake2.latestState()?.['turns']).toEqual([]);
    chat2.dispose();
  });

  it('regenerates the last reply cleanly without duplicating turns or corrupting history', async () => {
    let callCount = 0;
    const seenMessages: ChatMessage[][] = [];
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (messages: ChatMessage[], _l, _t, onDelta) => {
        callCount += 1;
        seenMessages.push(messages);
        onDelta(`answer-${callCount}`);
      }),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'));
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const conversationId = fake.latestState()?.['conversationId'] as string;

    await fake.receiveMessage({ type: 'send', conversationId, text: 'remember alpha' });
    await fake.receiveMessage({ type: 'send', conversationId, text: 'explain beta' });

    await fake.receiveMessage({ type: 'regenerate', conversationId });
    const turnsAfterRegen = fake.latestState()?.['turns'] as {
      user: string;
      assistant: string;
      stats?: { onDevice: boolean; totalMs: number };
    }[];
    expect(turnsAfterRegen).toHaveLength(2);
    expect(turnsAfterRegen[1]?.user).toBe('explain beta');
    expect(turnsAfterRegen[1]?.assistant).toBe('answer-3');
    expect(turnsAfterRegen[1]?.stats?.onDevice).toBe(true);

    // Regenerated second turn still includes turn 1 in history, without old answer-2.
    const regenContents = seenMessages[2]?.map((m) => m.content) ?? [];
    expect(regenContents).toContain('remember alpha');
    expect(regenContents).toContain('answer-1');
    expect(regenContents).not.toContain('answer-2');
    chat.dispose();
  });

  it('inserts at cursor and calls ProposalReview.preview using last valid writable editor', async () => {
    const { editor, replaces } = createFakeEditor('oldCode()');
    mockActiveTextEditor = editor;
    const previewSpy = vi.fn().mockResolvedValue(undefined);

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn(),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), {
      proposalReview: { preview: previewSpy, generate: vi.fn() },
    });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const conversationId = fake.latestState()?.['conversationId'] as string;
    expect(fake.latestState()?.['canInsertOrApply']).toBe(true);

    // Simulate focus shifting into sidebar webview where activeTextEditor becomes undefined.
    mockActiveTextEditor = undefined;
    for (const listener of activeEditorListeners) listener(undefined);

    await fake.receiveMessage({
      type: 'codeAction',
      conversationId,
      operation: 'insert',
      code: 'newCode()',
      languageId: 'typescript',
    });
    expect(replaces).toHaveLength(1);
    expect(replaces[0]?.text).toBe('newCode()');

    await fake.receiveMessage({
      type: 'codeAction',
      conversationId,
      operation: 'applyDiff',
      code: 'betterCode()',
      languageId: 'typescript',
    });
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledWith(
      { document: editor.document, version: 3, range: editor.selection },
      'betterCode()',
      'Apply from Local Chat',
    );
    chat.dispose();
  });

  it('routes slash commands through WorkflowRegistry and surfaces chunked progress notices', async () => {
    const progressSnapshots: string[] = [];
    const fakeWorkflows = {
      listSlashCommands: () => [
        {
          id: 'review',
          command: 'review',
          title: 'Review staged changes',
          description: 'Review staged diff',
          source: 'builtin' as const,
        },
      ],
      get: (id: string) =>
        id === 'review'
          ? {
              id: 'review' as const,
              title: 'Review staged changes',
              slashCommand: 'review',
              description: 'Review staged diff',
              exposeInParticipant: true,
              outputFormat: 'markdown' as const,
              defaultDelivery: 'chat' as const,
              saveToHistory: false,
              supportsMapReduce: true,
              requiredContextKinds: ['stagedDiff' as const],
              buildPrompt: () => ({ system: '', user: '' }),
              postProcess: (raw: string) => ({ ok: true as const, text: raw, normalized: false }),
              followUps: [],
            }
          : undefined,
      resolveCustomPrompt: () => undefined,
      run: vi.fn().mockImplementation(async (opts) => {
        opts.onProgress?.('Summarizing chunk 1 of 2');
        progressSnapshots.push('Summarizing chunk 1 of 2');
        return {
          workflowId: 'review',
          label: 'Review staged changes',
          text: 'src/app.ts:4 [risk] Check null.',
          rawText: 'src/app.ts:4 [risk] Check null.',
          outputFormat: 'markdown',
          delivery: 'chat',
          chunked: true,
          chunkCount: 2,
          retried: false,
          trimmed: false,
          firstTokenMs: 85,
          totalMs: 420,
          tokensPerSec: 19.5,
          packed: {
            included: [],
            dropped: [],
            history: [],
            historyTrimmed: false,
            formattedContext: '',
            budget: {
              totalWindow: 4096,
              inputBudget: 3000,
              reservedOutput: 1024,
              systemTokens: 100,
              promptTokens: 50,
              historyTokens: 0,
              contextTokens: 200,
              usedInputTokens: 350,
              remainingInputTokens: 2650,
              exact: false,
              overflow: false,
            },
          },
          followUps: [],
        };
      }),
    } as unknown as WorkflowRegistry;

    const collector = {
      collect: vi.fn().mockResolvedValue({
        capturedAt: Date.now(),
        hasStagedDiff: true,
        hasUnstagedDiff: false,
        diagnosticCount: 0,
        items: [],
        warnings: [],
      }),
      materializeChip: vi.fn(),
      pinnedStore: undefined,
    } as unknown as ContextCollector;

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn(),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), {
      workflows: fakeWorkflows,
      contextCollector: collector,
    });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const conversationId = fake.latestState()?.['conversationId'] as string;

    await fake.receiveMessage({ type: 'send', conversationId, text: '/review' });
    expect(progressSnapshots).toContain('Summarizing chunk 1 of 2');
    expect(
      fake.sentMessages.some(
        (m) =>
          m['type'] === 'state' &&
          (m['turns'] as { notice: string }[])[0]?.notice === 'Summarizing chunk 1 of 2',
      ),
    ).toBe(true);
    const finalTurn = (
      fake.latestState()?.['turns'] as
        | {
            assistant: string;
            notice: string;
            stats?: { chunkCount?: number };
          }[]
        | undefined
    )?.[0];
    expect(finalTurn?.assistant).toBe('src/app.ts:4 [risk] Check null.');
    expect(finalTurn?.notice).toBe('Summarized across 2 chunks.');
    expect(finalTurn?.stats?.chunkCount).toBe(2);
    chat.dispose();
  });

  it('preserves slash command arguments on regenerate after workspaceState reload', async () => {
    const memento = createMemoryMemento();
    const { editor } = createFakeEditor('const x = 1;');
    mockActiveTextEditor = editor;

    const seenUserPrompts: string[] = [];
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (messages: ChatMessage[], _l, _t, onDelta) => {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        seenUserPrompts.push(lastUser);
        onDelta('Explanation');
      }),
    } as unknown as NativeClient;

    const chat1 = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake1 = createFakeView();
    chat1.resolveWebviewView(fake1.view);
    await fake1.receiveMessage({ type: 'ready' });
    const convId = fake1.latestState()?.['conversationId'] as string;

    await fake1.receiveMessage({
      type: 'send',
      conversationId: convId,
      text: '/explain why is this slow',
    });
    chat1.dispose();

    // Reload into a fresh LocalChat where in-memory session.lastRun is absent.
    const chat2 = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake2 = createFakeView();
    chat2.resolveWebviewView(fake2.view);
    await fake2.receiveMessage({ type: 'ready' });

    await fake2.receiveMessage({ type: 'regenerate', conversationId: convId });
    expect(seenUserPrompts).toHaveLength(2);
    expect(seenUserPrompts[1]).toContain('why is this slow');
    chat2.dispose();
  });

  it('skips passive refreshContextSnapshot while active and resets title on failed single-turn validation', async () => {
    let releaseGen!: () => void;
    const genPromise = new Promise<void>((resolve) => {
      releaseGen = resolve;
    });
    const collectSpy = vi.fn().mockResolvedValue({
      capturedAt: Date.now(),
      hasStagedDiff: false,
      hasUnstagedDiff: false,
      diagnosticCount: 0,
      items: [
        {
          id: 'auto:stagedDiff',
          kind: 'stagedDiff',
          source: 'auto',
          label: 'Staged diff',
          detail: '1 file',
          content: '',
          priority: 340,
          pinned: false,
          enabled: false,
          truncatable: true,
          lazy: true,
          estimatedTokens: 0,
        },
      ],
      warnings: [],
    });
    const collector = {
      collect: collectSpy,
      materializeChip: vi.fn(),
      pinnedStore: undefined,
    } as unknown as ContextCollector;

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (_m, _l, _t, onDelta) => {
        onDelta('working');
        await genPromise;
      }),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), { contextCollector: collector });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const convId = fake.latestState()?.['conversationId'] as string;

    // Lazy chip forwards lazy: true cleanly.
    const chips = fake.latestState()?.['contextChips'] as { id: string; lazy?: boolean }[];
    expect(chips.find((c) => c.id === 'auto:stagedDiff')?.lazy).toBe(true);

    // Failed commit on empty conversation resets title back to 'New chat'.
    await chat.run('commit');
    const convList = fake.latestState()?.['conversations'] as { title: string }[];
    expect(convList[0]?.title).toBe('New chat');

    // Pinning diagnostics when none exist informs the user clearly.
    const { editor } = createFakeEditor('const a = 1;');
    mockActiveTextEditor = editor;
    await chat.pinContext('diagnostics', convId);
    expect(infoMessages).toContain('No diagnostics found in the active file.');

    // During active generation, refreshContextSnapshot returns early without calling collect().
    const runPromise = chat.run(undefined, 'hello');
    await Promise.resolve();
    collectSpy.mockClear();
    await chat.refreshContextSnapshot();
    expect(collectSpy).not.toHaveBeenCalled();

    releaseGen();
    await runPromise;
    chat.dispose();
  });

  it('requires modal confirmation before deleting a conversation (cancel vs confirm)', async () => {
    const memento = createMemoryMemento();
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (_m, _l, _t, onDelta) => {
        onDelta('ok');
      }),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const firstId = fake.latestState()?.['conversationId'] as string;

    await fake.receiveMessage({ type: 'send', conversationId: firstId, text: 'first turn' });
    await fake.receiveMessage({ type: 'newConversation' });
    const secondId = fake.latestState()?.['conversationId'] as string;
    await fake.receiveMessage({ type: 'send', conversationId: secondId, text: 'second turn' });

    warningMessages.length = 0;
    mockWarningChoice = undefined;
    await fake.receiveMessage({ type: 'deleteConversation', id: secondId });

    expect(warningMessages).toContainEqual({
      message: 'Delete this conversation?',
      options: { modal: true },
      items: ['Delete'],
    });
    expect(fake.latestState()?.['conversationId']).toBe(secondId);
    expect((fake.latestState()?.['conversations'] as unknown[] | undefined)?.length).toBe(2);

    warningMessages.length = 0;
    mockWarningChoice = 'Delete';
    try {
      await fake.receiveMessage({ type: 'deleteConversation', id: secondId });
    } finally {
      mockWarningChoice = undefined;
    }

    expect(warningMessages).toContainEqual({
      message: 'Delete this conversation?',
      options: { modal: true },
      items: ['Delete'],
    });
    expect(fake.latestState()?.['conversationId']).toBe(firstId);
    expect((fake.latestState()?.['conversations'] as unknown[] | undefined)?.length).toBe(1);
    chat.dispose();
  });

  it('drops malformed webview messages, invalid enums, unknown IDs, and >1 MiB payloads', async () => {
    const generate = vi.fn().mockImplementation(async (_m, _l, _t, onDelta) => {
      onDelta('valid reply');
    });
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate,
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'));
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const conversationId = fake.latestState()?.['conversationId'] as string;
    const sentBefore = fake.sentMessages.length;
    const docsBefore = openTextDocuments.length;
    const infoBefore = infoMessages.length;
    warningMessages.length = 0;

    // Malformed / non-object payloads
    const sendUntrusted = fake.receiveMessage as (msg: unknown) => Promise<void>;
    await sendUntrusted(null);
    await sendUntrusted('ready');
    await sendUntrusted(['send']);
    await sendUntrusted({ type: 42 });
    await sendUntrusted({ type: 'notARealMessage' });

    // Non-boolean / non-string field types and invalid enums
    await fake.receiveMessage({
      type: 'toggleContext',
      conversationId,
      itemId: 'file:/a.ts',
      enabled: 'true',
    });
    await fake.receiveMessage({
      type: 'codeAction',
      conversationId,
      operation: 'shellExec',
      code: 'rm -rf /',
    });
    await fake.receiveMessage({
      type: 'codeAction',
      conversationId,
      operation: 'openUntitled',
      code: 'console.log(1)',
      languageId: 123,
    });
    await fake.receiveMessage({
      type: 'pinContext',
      conversationId,
      target: 'envVars',
    });
    await fake.receiveMessage({
      type: 'followUp',
      conversationId,
      actionId: 'next',
      workflowId: 'arbitrary-workflow',
    });
    await fake.receiveMessage({
      type: 'followUp',
      conversationId,
      actionId: 'next',
      prompt: { nested: true },
    });

    // Unknown conversation / session IDs
    await fake.receiveMessage({
      type: 'send',
      conversationId: 'unknown-session-id',
      text: 'should not run',
    });
    await fake.receiveMessage({ type: 'switchConversation', id: 'unknown-session-id' });
    await fake.receiveMessage({ type: 'deleteConversation', id: 'unknown-session-id' });

    // > 1 MiB (1_048_576 UTF-8 bytes) text / code / prompt payloads
    const overOneMiBAscii = 'a'.repeat(1_048_577);
    const overOneMiBUtf8 = 'é'.repeat(524_289); // 1_048_578 UTF-8 bytes
    await fake.receiveMessage({ type: 'send', conversationId, text: overOneMiBAscii });
    await fake.receiveMessage({ type: 'send', conversationId, text: overOneMiBUtf8 });
    await fake.receiveMessage({
      type: 'codeAction',
      conversationId,
      operation: 'openUntitled',
      code: overOneMiBAscii,
    });
    await fake.receiveMessage({
      type: 'followUp',
      conversationId,
      actionId: 'next',
      prompt: overOneMiBUtf8,
    });

    expect(generate).not.toHaveBeenCalled();
    expect(openTextDocuments.length).toBe(docsBefore);
    expect(infoMessages.length).toBe(infoBefore);
    expect(warningMessages).toEqual([]);
    expect(fake.sentMessages.length).toBe(sentBefore);
    expect(fake.latestState()?.['conversationId']).toBe(conversationId);

    // Valid message immediately afterward still succeeds normally.
    await fake.receiveMessage({ type: 'send', conversationId, text: 'hello' });
    expect(generate).toHaveBeenCalledTimes(1);
    chat.dispose();
  });

  it('temporary chat never persists turns, draft, pins, or metadata to workspaceState and cannot evict saved chats', async () => {
    const memento = createMemoryMemento();
    const savedConversations = Array.from({ length: 20 }, (_, i) => ({
      id: `saved-${i}`,
      title: `Saved chat ${i}`,
      updatedAt: 1000 + i * 10,
      draft: `saved draft ${i}`,
      turns: [
        {
          id: `t-${i}`,
          format: 'markdown' as const,
          user: `Saved question ${i}`,
          assistant: `Saved answer ${i}`,
          notice: '',
        },
      ],
      history: [
        { role: 'user' as const, content: `Saved question ${i}` },
        { role: 'assistant' as const, content: `Saved answer ${i}` },
      ],
      pins: [],
    }));
    await memento.update('appleFoundation.localChat.conversations.v1', {
      version: 1,
      activeId: 'saved-19',
      conversations: savedConversations,
    });
    await memento.update('appleFoundation.localChat.activeId.v1', 'saved-19');

    const updateSpy = vi.spyOn(memento, 'update');
    const { editor } = createFakeEditor('secretClientCode()');
    mockActiveTextEditor = editor;

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn().mockImplementation(async (_m, _l, _t, onDelta) => {
        onDelta('temporary reply secret');
      }),
    } as unknown as NativeClient;

    const chat1 = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake1 = createFakeView();
    chat1.resolveWebviewView(fake1.view);
    await fake1.receiveMessage({ type: 'ready' });
    expect(fake1.latestState()?.['temporary']).toBe(false);
    expect((fake1.latestState()?.['conversations'] as unknown[])?.length).toBe(20);

    // Start a temporary conversation.
    await fake1.receiveMessage({ type: 'newConversation', temporary: true });
    const tempId = fake1.latestState()?.['conversationId'] as string;
    expect(fake1.latestState()?.['temporary']).toBe(true);
    expect(
      (fake1.latestState()?.['conversations'] as { id: string }[])?.some((c) => c.id === tempId),
    ).toBe(false);

    // Draft, pin selection, and send a turn in temporary mode.
    await fake1.receiveMessage({
      type: 'draft',
      conversationId: tempId,
      text: 'temporary secret draft',
    });
    await chat1.pinContext('selection', tempId);
    await fake1.receiveMessage({
      type: 'send',
      conversationId: tempId,
      text: 'temporary secret question',
    });

    expect((fake1.latestState()?.['turns'] as { assistant: string }[])?.[0]?.assistant).toBe(
      'temporary reply secret',
    );
    expect(updateSpy).not.toHaveBeenCalled();

    // Reload into a fresh LocalChat instance and verify zero temporary data persisted and all 20 saved chats remain intact.
    chat1.dispose();
    const persisted = loadConversationStore(memento);
    expect(persisted.conversations).toHaveLength(20);
    expect(persisted.activeId).toBe('saved-19');
    expect(JSON.stringify(persisted)).not.toContain('temporary secret');
    expect(JSON.stringify(persisted)).not.toContain(tempId);

    const chat2 = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake2 = createFakeView();
    chat2.resolveWebviewView(fake2.view);
    await fake2.receiveMessage({ type: 'ready' });
    expect(fake2.latestState()?.['conversationId']).toBe('saved-19');
    expect(fake2.latestState()?.['temporary']).toBe(false);
    expect((fake2.latestState()?.['conversations'] as unknown[])?.length).toBe(20);
    chat2.dispose();
  });

  it('preserves pending saved draft when entering temporary chat and never leaks temporary draft across sessions', async () => {
    vi.useFakeTimers();
    const memento = createMemoryMemento();
    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn(),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), { storage: memento });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const savedId = fake.latestState()?.['conversationId'] as string;

    // Type a draft in the saved chat (debounce timer is still pending, <500ms).
    await fake.receiveMessage({
      type: 'draft',
      conversationId: savedId,
      text: 'important saved draft',
    });

    // Switch into temporary chat before the 500ms debounce fires.
    await fake.receiveMessage({ type: 'newConversation', temporary: true });
    const tempId = fake.latestState()?.['conversationId'] as string;
    expect(fake.latestState()?.['temporary']).toBe(true);
    expect(fake.latestState()?.['draft']).toBe('');

    // Verify the pending saved draft was flushed before entering temporary mode.
    const storedAfterEnter = loadConversationStore(memento);
    expect(storedAfterEnter.conversations.find((c) => c.id === savedId)?.draft).toBe(
      'important saved draft',
    );

    // Type a draft in temporary chat, advance past debounce, then switch back to saved chat.
    await fake.receiveMessage({
      type: 'draft',
      conversationId: tempId,
      text: 'ephemeral secret draft',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await fake.receiveMessage({ type: 'switchConversation', id: savedId });

    expect(fake.latestState()?.['temporary']).toBe(false);
    expect(fake.latestState()?.['draft']).toBe('important saved draft');
    const storedAfterReturn = loadConversationStore(memento);
    expect(JSON.stringify(storedAfterReturn)).not.toContain('ephemeral secret draft');
    chat.dispose();
  });

  it('surfaces distinct chunk coverage (8 of 10), 33 KiB file truncation, and history trimming notices separately', async () => {
    const fakeWorkflows = {
      listSlashCommands: () => [],
      get: (id: string) =>
        id === 'review'
          ? {
              id: 'review' as const,
              title: 'Review staged changes',
              slashCommand: 'review',
              description: 'Review staged diff',
              exposeInParticipant: true,
              outputFormat: 'markdown' as const,
              defaultDelivery: 'chat' as const,
              saveToHistory: false,
              supportsMapReduce: true,
              requiredContextKinds: ['stagedDiff' as const],
              buildPrompt: () => ({ system: '', user: '' }),
              postProcess: (raw: string) => ({ ok: true as const, text: raw, normalized: false }),
              followUps: [],
            }
          : undefined,
      resolveCustomPrompt: () => undefined,
      run: vi.fn().mockResolvedValue({
        workflowId: 'review',
        label: 'Review staged changes',
        text: 'No issues found in the first 8 of 10 reviewed chunks.',
        rawText: 'No issues found in the first 8 of 10 reviewed chunks.',
        outputFormat: 'markdown',
        delivery: 'chat',
        chunked: true,
        chunkCount: 8,
        availableChunkCount: 10,
        omittedChunkCount: 2,
        retried: false,
        trimmed: false,
        totalMs: 500,
        coverage: {
          chunks: {
            processed: 8,
            available: 10,
            omitted: 2,
            complete: false,
            omittedChunks: [
              { index: 9, label: 'src/lateA.ts (lines 1-40)', startLine: 1, endLine: 40 },
              { index: 10, label: 'src/lateB.ts (lines 1-30)', startLine: 1, endLine: 30 },
            ],
            omittedLabels: ['src/lateA.ts (lines 1-40)', 'src/lateB.ts (lines 1-30)'],
          },
          truncatedFiles: [
            {
              fileName: 'large.ts',
              filePath: 'src/large.ts',
              originalBytes: 33_792,
              includedBytes: 32_768,
              limitBytes: 32_768,
            },
          ],
          historyTrimmed: false,
          partial: true,
        },
        notices: [
          {
            kind: 'chunks-omitted' as const,
            severity: 'warning' as const,
            message:
              'Reviewed 8 of 10 chunks (2 omitted: src/lateA.ts (lines 1-40), src/lateB.ts (lines 1-30)).',
          },
          {
            kind: 'file-truncated' as const,
            severity: 'warning' as const,
            message: 'large.ts was truncated to 32 KiB (33 KiB original) before analysis.',
          },
        ],
        packed: {
          included: [],
          dropped: [],
          history: [],
          historyTrimmed: false,
          formattedContext: '',
          budget: {
            totalWindow: 4096,
            inputBudget: 3000,
            reservedOutput: 1024,
            systemTokens: 100,
            promptTokens: 50,
            historyTokens: 0,
            contextTokens: 200,
            usedInputTokens: 350,
            remainingInputTokens: 2650,
            exact: false,
            overflow: false,
          },
        },
        followUps: [],
      }),
    } as unknown as WorkflowRegistry;

    const collector = {
      collect: vi.fn().mockResolvedValue({
        capturedAt: Date.now(),
        hasStagedDiff: true,
        hasUnstagedDiff: false,
        diagnosticCount: 0,
        items: [],
        warnings: [],
      }),
      materializeChip: vi.fn(),
      pinnedStore: undefined,
    } as unknown as ContextCollector;

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn(),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), {
      workflows: fakeWorkflows,
      contextCollector: collector,
    });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const convId = fake.latestState()?.['conversationId'] as string;

    await fake.receiveMessage({ type: 'send', conversationId: convId, text: '/review' });
    const turn = (
      fake.latestState()?.['turns'] as {
        notice: string;
        notices?: {
          kind: string;
          text: string;
          processedChunks?: number;
          availableChunks?: number;
          omittedChunks?: number;
          fileName?: string;
        }[];
      }[]
    )?.[0];

    expect(turn?.notices).toHaveLength(2);
    expect(turn?.notices?.[0]?.kind).toBe('chunkCoverage');
    expect(turn?.notices?.[0]?.processedChunks).toBe(8);
    expect(turn?.notices?.[0]?.availableChunks).toBe(10);
    expect(turn?.notices?.[0]?.omittedChunks).toBe(2);
    expect(turn?.notices?.[1]?.kind).toBe('fileTruncated');
    expect(turn?.notices?.[1]?.fileName).toBe('large.ts');
    expect(turn?.notices?.some((n) => n.kind === 'historyTrimmed')).toBe(false);
    expect(turn?.notice).not.toContain('Earlier turns were trimmed');
    chat.dispose();
  });

  it('runs user-initiated Find related code discovery, pins chosen candidate, and respects dismiss/unavailable states', async () => {
    const memento = createMemoryMemento();
    const candidate = {
      id: 'rel-1',
      kind: 'symbol' as const,
      category: 'test' as const,
      label: 'auth.test.ts:12-28',
      uri: 'file:///workspace/src/auth.test.ts',
      relativePath: 'src/auth.test.ts',
      line: 12,
      endLine: 28,
      range: { startLine: 12, endLine: 28 },
      reason: 'Test file for auth.ts',
      score: 90,
    };
    const findRelatedSpy = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'ready' as const,
        candidates: [candidate],
        excludedCount: 1,
        truncated: false,
        warnings: [],
      })
      .mockResolvedValueOnce({
        status: 'unavailable' as const,
        unavailableReason: 'untrusted' as const,
        message: 'Trust this workspace to find related code.',
        candidates: [],
        excludedCount: 0,
        truncated: false,
        warnings: [],
      });
    const pinRelatedSpy = vi.fn().mockImplementation(async (pins, convId, cand) => {
      return pins.pinSymbol(convId, {
        name: cand.label,
        uri: vscode.Uri.parse(cand.uri),
        filePath: cand.relativePath,
        range: cand.range,
      });
    });

    const client = {
      status: vi.fn().mockResolvedValue({ context: 4096 }),
      generate: vi.fn(),
    } as unknown as NativeClient;

    const chat = new LocalChat(client, vscode.Uri.file('/ext'), {
      storage: memento,
      findRelatedCode: findRelatedSpy,
      pinRelatedCandidate: pinRelatedSpy,
    });
    const fake = createFakeView();
    chat.resolveWebviewView(fake.view);
    await fake.receiveMessage({ type: 'ready' });
    const convId = fake.latestState()?.['conversationId'] as string;

    // Never runs passively before user trigger.
    await fake.receiveMessage({
      type: 'draft',
      conversationId: convId,
      text: 'Private unsent question',
    });
    expect(findRelatedSpy).not.toHaveBeenCalled();

    // User triggers Find related code.
    await fake.receiveMessage({ type: 'findRelatedCode', conversationId: convId });
    expect(findRelatedSpy).toHaveBeenCalledTimes(1);
    expect(findRelatedSpy.mock.calls[0]?.[0]).not.toHaveProperty('query');
    const readyState = fake.latestState()?.['relatedCode'] as {
      status: string;
      candidates: { id: string; relativePath: string; reason: string; pinned: boolean }[];
    };
    expect(readyState.status).toBe('ready');
    expect(readyState.candidates).toEqual([
      expect.objectContaining({
        id: 'rel-1',
        relativePath: 'src/auth.test.ts',
        reason: 'Test file for auth.ts',
        pinned: false,
      }),
    ]);

    // User chooses to pin the candidate.
    await fake.receiveMessage({
      type: 'pinRelatedCode',
      conversationId: convId,
      candidateId: 'rel-1',
    });
    expect(pinRelatedSpy).toHaveBeenCalledTimes(1);
    const pinnedState = fake.latestState()?.['relatedCode'] as {
      candidates: { id: string; pinned: boolean }[];
    };
    expect(pinnedState.candidates[0]?.pinned).toBe(true);
    const pins = loadConversationStore(memento).conversations[0]?.pins;
    expect(pins).toHaveLength(1);
    await fake.receiveMessage({
      type: 'removeContext',
      conversationId: convId,
      itemId: pins?.[0]?.id,
    });
    expect(fake.latestState()?.['relatedCode']).toMatchObject({ candidates: [{ pinned: false }] });

    // Dismissing resets state to idle.
    await fake.receiveMessage({ type: 'dismissRelatedCode', conversationId: convId });
    expect(fake.latestState()?.['relatedCode']).toEqual({ status: 'idle', candidates: [] });

    // Unavailable state surfaces clear message.
    await fake.receiveMessage({ type: 'findRelatedCode', conversationId: convId });
    expect(fake.latestState()?.['relatedCode']).toEqual({
      status: 'unavailable',
      message: 'Trust this workspace to find related code.',
      candidates: [],
    });
    chat.dispose();
  });
});
