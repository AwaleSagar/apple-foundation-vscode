import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { ExchangeView } from './protocol';
import {
  ACTIVE_ID_STORAGE_KEY,
  CONVERSATIONS_STORAGE_KEY,
  clearConversationStore,
  enforceConversationBounds,
  loadConversationStore,
  MAX_PERSISTED_CHARS_PER_CONVERSATION,
  MAX_PERSISTED_DRAFT_CHARS,
  MAX_PERSISTED_PINS_CHARS,
  MAX_PERSISTED_TITLE_CHARS,
  MAX_PERSISTED_TURNS,
  MAX_SAVED_CONVERSATIONS,
  MAX_TOTAL_PERSISTED_CHARS,
  type PersistedConversation,
  type PersistedPinDescriptor,
  saveConversationStore,
} from './storage';

class MemoryMemento implements vscode.Memento {
  readonly store = new Map<string, unknown>();

  keys(): readonly string[] {
    return Array.from(this.store.keys());
  }

  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.store.has(key) ? (this.store.get(key) as T) : defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, JSON.parse(JSON.stringify(value)));
    }
  }
}

function makeTurn(index: number, assistantSize = 20): ExchangeView {
  return {
    id: `turn-${index}`,
    format: 'markdown',
    user: `Prompt ${index}`,
    assistant: `Answer ${index}: ${'x'.repeat(assistantSize)}`,
    notice: '',
  };
}

function makeConversation(
  id: string,
  updatedAt: number,
  overrides: Partial<PersistedConversation> = {},
): PersistedConversation {
  return {
    id,
    title: `Conversation ${id}`,
    updatedAt,
    draft: '',
    turns: [makeTurn(1)],
    history: [
      { role: 'user', content: 'Prompt 1' },
      { role: 'assistant', content: 'Answer 1' },
    ],
    pins: [],
    ...overrides,
  };
}

describe('conversation storage', () => {
  it('returns empty store when memento is undefined or empty', () => {
    expect(loadConversationStore(undefined)).toEqual({
      version: 1,
      activeId: '',
      conversations: [],
    });
    const memento = new MemoryMemento();
    expect(loadConversationStore(memento)).toEqual({
      version: 1,
      activeId: '',
      conversations: [],
    });
  });

  it('saves and restores conversations, stats, follow-ups, pins, and activeId', async () => {
    const memento = new MemoryMemento();
    const conv = makeConversation('conv-1', 1000, {
      title: '',
      draft: 'draft text',
      turns: [
        {
          id: 't1',
          format: 'markdown',
          workflowId: 'review',
          user: 'Review staged changes',
          assistant: 'No issues found in staged changes.',
          notice: 'Summarized across 2 chunks.',
          stats: {
            onDevice: true,
            firstTokenMs: 120,
            totalMs: 480,
            tokensPerSec: 32.5,
            chunkCount: 2,
          },
          followUps: [{ id: 'commit', label: 'Draft commit message', workflowId: 'commit' }],
        },
      ],
      pins: [
        { id: 'pin-1', kind: 'selection', label: 'app.ts (lines 1-10)', content: 'const a = 1;' },
      ],
    });

    await saveConversationStore(memento, {
      version: 1,
      activeId: 'conv-1',
      conversations: [conv],
    });

    const loaded = loadConversationStore(memento);
    expect(loaded.activeId).toBe('conv-1');
    expect(loaded.conversations).toHaveLength(1);
    expect(loaded.conversations[0]?.title).toBe('Review staged changes');
    expect(loaded.conversations[0]?.draft).toBe('draft text');
    expect(loaded.conversations[0]?.turns[0]?.stats?.tokensPerSec).toBe(32.5);
    expect(loaded.conversations[0]?.turns[0]?.followUps?.[0]?.workflowId).toBe('commit');
    expect(loaded.conversations[0]?.pins).toHaveLength(1);
    expect(memento.get(ACTIVE_ID_STORAGE_KEY)).toBe('conv-1');
  });

  it('caps saved conversations to MAX_SAVED_CONVERSATIONS keeping newest updatedAt', async () => {
    const memento = new MemoryMemento();
    const conversations: PersistedConversation[] = [];
    for (let i = 0; i < MAX_SAVED_CONVERSATIONS + 5; i++) {
      conversations.push(makeConversation(`conv-${i}`, i * 100));
    }

    const saved = await saveConversationStore(memento, {
      version: 1,
      activeId: 'conv-24',
      conversations,
    });

    expect(saved.conversations).toHaveLength(MAX_SAVED_CONVERSATIONS);
    expect(saved.conversations[0]?.id).toBe('conv-24');
    expect(saved.conversations.at(-1)?.id).toBe('conv-5');
    expect(saved.conversations.some((c) => c.id === 'conv-0')).toBe(false);
  });

  it('caps turns, history, title, draft, and pins per conversation', () => {
    const turns: ExchangeView[] = [];
    const history: { role: 'user' | 'assistant'; content: string }[] = [];
    for (let i = 0; i < MAX_PERSISTED_TURNS + 10; i++) {
      turns.push(makeTurn(i));
      history.push({ role: 'user', content: `u-${i}` }, { role: 'assistant', content: `a-${i}` });
    }
    const pins: PersistedPinDescriptor[] = Array.from({ length: 20 }, (_, i) => ({
      id: `pin-${i}`,
      kind: 'selection',
      label: `file-${i}.ts`,
      content: 'x'.repeat(1000),
    }));

    const bounded = enforceConversationBounds({
      id: 'big',
      title: 'A'.repeat(200),
      updatedAt: 500,
      draft: 'D'.repeat(10_000),
      turns,
      history,
      pins,
    });

    expect(bounded.title.length).toBeLessThanOrEqual(MAX_PERSISTED_TITLE_CHARS);
    expect(bounded.draft.length).toBeLessThanOrEqual(MAX_PERSISTED_DRAFT_CHARS);
    expect(bounded.turns).toHaveLength(MAX_PERSISTED_TURNS);
    expect(bounded.turns[0]?.id).toBe('turn-10');
    expect(bounded.history).toHaveLength(MAX_PERSISTED_TURNS);
    expect(bounded.history[0]?.role).toBe('user');
    expect(JSON.stringify(bounded.pins).length).toBeLessThanOrEqual(MAX_PERSISTED_PINS_CHARS);
  });

  it('enforces MAX_PERSISTED_CHARS_PER_CONVERSATION even for massive turns', () => {
    const hugeSingle = enforceConversationBounds(
      makeConversation('huge-1', 100, {
        turns: [makeTurn(1, 150_000)],
        history: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a'.repeat(100_000) },
        ],
      }),
    );
    expect(JSON.stringify(hugeSingle).length).toBeLessThanOrEqual(
      MAX_PERSISTED_CHARS_PER_CONVERSATION,
    );

    const manyLarge = enforceConversationBounds(
      makeConversation('huge-many', 200, {
        turns: Array.from({ length: 20 }, (_, i) => makeTurn(i, 6_000)),
        history: [],
      }),
    );
    expect(JSON.stringify(manyLarge).length).toBeLessThanOrEqual(
      MAX_PERSISTED_CHARS_PER_CONVERSATION,
    );
    expect(manyLarge.turns.length).toBeGreaterThan(0);
    expect(manyLarge.turns.length).toBeLessThan(20);
  });

  it('enforces MAX_TOTAL_PERSISTED_CHARS across conversations while preserving activeId', async () => {
    const memento = new MemoryMemento();
    const conversations: PersistedConversation[] = [];
    for (let i = 0; i < 12; i++) {
      conversations.push(
        makeConversation(`conv-${i}`, i === 0 ? 1 : (i + 1) * 1000, {
          turns: Array.from({ length: 10 }, (_, j) => makeTurn(j, 5_500)),
          history: [],
        }),
      );
    }

    const saved = await saveConversationStore(memento, {
      version: 1,
      activeId: 'conv-0',
      conversations,
    });

    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(MAX_TOTAL_PERSISTED_CHARS);
    expect(saved.conversations.some((c) => c.id === 'conv-0')).toBe(true);
    expect(saved.activeId).toBe('conv-0');
    expect(saved.conversations.length).toBeLessThan(12);
  });

  it('recovers gracefully from corrupt payloads without throwing', async () => {
    const memento = new MemoryMemento();

    await memento.update(CONVERSATIONS_STORAGE_KEY, 'not-an-object');
    expect(loadConversationStore(memento)).toEqual({ version: 1, activeId: '', conversations: [] });

    await memento.update(CONVERSATIONS_STORAGE_KEY, { version: 99, conversations: [] });
    expect(loadConversationStore(memento)).toEqual({ version: 1, activeId: '', conversations: [] });

    await memento.update(CONVERSATIONS_STORAGE_KEY, {
      version: 1,
      activeId: 'missing-id',
      conversations: [
        null,
        { id: '', updatedAt: 10 },
        { id: 'bad-time', updatedAt: 'yesterday' },
        {
          id: 'good-1',
          title: 'Valid chat',
          updatedAt: 500,
          draft: 123,
          turns: [
            { id: '', format: 'markdown', user: 'bad', assistant: 'bad', notice: '' },
            { id: 't1', format: 'bad-format', user: 'bad', assistant: 'bad', notice: '' },
            {
              id: 't2',
              format: 'markdown',
              user: 'Valid turn',
              assistant: 'Valid answer',
              notice: '',
              stats: { onDevice: false, totalMs: -1 },
            },
          ],
          history: [
            { role: 'assistant', content: 'orphan' },
            { role: 'system', content: 'bad role' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
          ],
          pins: [
            { id: 'bad-pin', kind: 'unknown', label: 'x' },
            { id: 'bad-file', kind: 'file', label: 'missing-uri.ts' },
            { id: 'p1', kind: 'file', label: 'a.ts', uri: 'file:///a.ts' },
            {
              id: 'p2',
              kind: 'symbol',
              label: 'myFn',
              uri: 'file:///a.ts',
              range: { startLine: 10, endLine: 20 },
            },
          ],
        },
      ],
    });
    await memento.update(ACTIVE_ID_STORAGE_KEY, 'good-1');

    const loaded = loadConversationStore(memento);
    expect(loaded.activeId).toBe('good-1');
    expect(loaded.conversations).toHaveLength(1);
    const conv = loaded.conversations[0];
    expect(conv?.draft).toBe('');
    expect(conv?.turns).toHaveLength(1);
    expect(conv?.turns[0]?.id).toBe('t2');
    expect(conv?.turns[0]?.stats).toBeUndefined();
    expect(conv?.history).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
    ]);
    expect(conv?.pins).toEqual([
      { id: 'p1', kind: 'file', label: 'a.ts', uri: 'file:///a.ts' },
      {
        id: 'p2',
        kind: 'symbol',
        label: 'myFn',
        uri: 'file:///a.ts',
        range: { startLine: 10, endLine: 20 },
      },
    ]);
  });

  it('persists and sanitizes structured turn notices', async () => {
    const memento = new MemoryMemento();
    const conv = makeConversation('conv-notices', 2000, {
      turns: [
        {
          id: 't-cov',
          format: 'markdown',
          workflowId: 'review',
          user: 'Review staged changes',
          assistant: 'Checked 8 of 10 chunks.',
          notice: 'Reviewed 8 of 10 chunks (2 omitted).',
          notices: [
            {
              kind: 'chunkCoverage',
              text: 'Reviewed 8 of 10 chunks (2 omitted).',
              processedChunks: 8,
              availableChunks: 10,
              omittedChunks: 2,
              omittedLabels: ['src/late.ts:10-40'],
            },
            {
              kind: 'fileTruncated',
              text: 'big.ts truncated to 32 KiB.',
              fileName: 'big.ts',
              originalBytes: 33_792,
              includedBytes: 32_768,
            },
          ],
        },
      ],
    });

    await saveConversationStore(memento, {
      version: 1,
      activeId: 'conv-notices',
      conversations: [conv],
    });

    const loaded = loadConversationStore(memento);
    const notices = loaded.conversations[0]?.turns[0]?.notices;
    expect(notices).toHaveLength(2);
    expect(notices?.[0]).toEqual({
      kind: 'chunkCoverage',
      text: 'Reviewed 8 of 10 chunks (2 omitted).',
      processedChunks: 8,
      availableChunks: 10,
      omittedChunks: 2,
      omittedLabels: ['src/late.ts:10-40'],
    });
    expect(notices?.[1]).toEqual({
      kind: 'fileTruncated',
      text: 'big.ts truncated to 32 KiB.',
      fileName: 'big.ts',
      originalBytes: 33_792,
      includedBytes: 32_768,
    });
  });

  it('clears all stored keys on clearConversationStore', async () => {
    const memento = new MemoryMemento();
    await saveConversationStore(memento, {
      version: 1,
      activeId: 'conv-1',
      conversations: [makeConversation('conv-1', 100)],
    });
    expect(loadConversationStore(memento).conversations).toHaveLength(1);

    await clearConversationStore(memento);
    expect(memento.get(CONVERSATIONS_STORAGE_KEY)).toBeUndefined();
    expect(memento.get(ACTIVE_ID_STORAGE_KEY)).toBeUndefined();
    expect(loadConversationStore(memento)).toEqual({
      version: 1,
      activeId: '',
      conversations: [],
    });
  });
});
