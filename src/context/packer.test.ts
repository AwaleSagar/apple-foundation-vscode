import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryTurn } from '../core/history';
import {
  countCache,
  estimateBudget,
  estimateTokens,
  FIXED_PROMPT_FRAMING_TOKENS,
  formatContextItems,
  hashContent,
  packContext,
  packContextSync,
  TokenCountCache,
  TRUNCATION_MARKER,
} from './packer';
import type { ContextItem } from './types';

function makeItem(overrides: Partial<ContextItem> & Pick<ContextItem, 'id' | 'kind'>): ContextItem {
  const content = overrides.content ?? 'const value = 1;';
  return {
    source: 'auto',
    label: overrides.kind,
    content,
    priority: 500,
    pinned: false,
    enabled: true,
    truncatable: true,
    estimatedTokens: estimateTokens(content),
    ...overrides,
  };
}

function makeHistory(exchanges: number, size = 12): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  for (let i = 0; i < exchanges; i++) {
    turns.push(
      { role: 'user', content: `u${i}:${'a'.repeat(size)}` },
      { role: 'assistant', content: `a${i}:${'b'.repeat(size)}` },
    );
  }
  return turns;
}

describe('TokenCountCache', () => {
  it('caches by SHA-256 + byte length and evicts least-recently-used entries', () => {
    const cache = new TokenCountCache(2);
    cache.set('alpha', 10);
    cache.set('beta', 20);
    expect(cache.size).toBe(2);
    // Touch 'alpha' so 'beta' becomes LRU.
    expect(cache.get('alpha')).toBe(10);
    cache.set('gamma', 30);
    expect(cache.size).toBe(2);
    expect(cache.get('beta')).toBeUndefined();
    expect(cache.get('alpha')).toBe(10);
    expect(cache.get('gamma')).toBe(30);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('packContext', () => {
  beforeEach(() => {
    countCache.clear();
  });

  it('uses conservative UTF-8 byte mode with zero headroom when exact is false', async () => {
    const tokenCounter = vi.fn().mockResolvedValue(10);
    const result = await packContext({
      items: [makeItem({ id: 'sel', kind: 'selection', priority: 900, content: 'let x = 42;' })],
      systemPrompt: 'sys',
      userPrompt: 'explain',
      history: makeHistory(2, 10),
      deviceContext: { context: 1024, exact: false },
      limits: { maxContextTokens: 1024, maxOutputTokens: 256 },
      tokenCounter,
    });

    expect(tokenCounter).not.toHaveBeenCalled();
    expect(result.budget.totalWindow).toBe(1024);
    expect(result.budget.reservedOutput).toBe(256);
    expect(result.budget.inputBudget).toBe(768);
    expect(result.budget.exact).toBe(false);
    expect(result.budget.overflow).toBe(false);
    expect(result.included).toHaveLength(1);
    expect(result.history).toHaveLength(4);
    expect(result.budget.usedInputTokens).toBeGreaterThan(FIXED_PROMPT_FRAMING_TOKENS);
  });

  it('excludes disabled and unmaterialized lazy items with reason disabled', async () => {
    const result = packContextSync({
      items: [
        makeItem({ id: 'disabled', kind: 'excerpt', enabled: false, content: 'abc' }),
        makeItem({ id: 'lazy', kind: 'outline', enabled: true, lazy: true, content: '' }),
        makeItem({ id: 'active', kind: 'selection', enabled: true, content: 'const ok = true;' }),
      ],
      systemPrompt: 'sys',
      userPrompt: 'hi',
      history: [],
      deviceContext: { context: 4096, exact: false },
      limits: { maxContextTokens: 4096, maxOutputTokens: 1024 },
    });

    expect(result.included.map((p) => p.item.id)).toEqual(['active']);
    expect(result.dropped).toEqual([
      expect.objectContaining({ reason: 'disabled' }),
      expect.objectContaining({ reason: 'disabled' }),
    ]);
    expect(result.dropped.map((d) => d.item.id)).toEqual(['disabled', 'lazy']);
  });

  it('orders pinned items ahead of higher-numeric priority items and respects priority', () => {
    const result = packContextSync({
      items: [
        makeItem({ id: 'auto-high', kind: 'selection', priority: 900, pinned: false }),
        makeItem({ id: 'pin-low', kind: 'file', priority: 400, pinned: true }),
        makeItem({ id: 'auto-mid', kind: 'excerpt', priority: 650, pinned: false }),
      ],
      systemPrompt: 'sys',
      userPrompt: 'hi',
      history: [],
      deviceContext: { context: 4096, exact: false },
      limits: { maxContextTokens: 4096, maxOutputTokens: 1024 },
    });

    expect(result.included.map((p) => p.item.id)).toEqual(['pin-low', 'auto-high', 'auto-mid']);
  });

  it('truncates large truncatable items on line boundaries and preserves excerpt center', () => {
    const diffLines = Array.from(
      { length: 40 },
      (_, i) => `+added line number ${i} ${'x'.repeat(20)}`,
    );
    const diffItem = makeItem({
      id: 'diff',
      kind: 'stagedDiff',
      priority: 860,
      content: diffLines.join('\n'),
      truncatable: true,
    });

    const excerptLines = Array.from({ length: 41 }, (_, i) => `line ${i + 1}: ${'y'.repeat(18)}`);
    const excerptItem = makeItem({
      id: 'excerpt',
      kind: 'excerpt',
      priority: 860,
      content: excerptLines.join('\n'),
      truncatable: true,
    });

    const diffRes = packContextSync({
      items: [diffItem],
      systemPrompt: 'sys',
      userPrompt: 'review',
      history: [],
      deviceContext: { context: 600, exact: false },
      limits: { maxContextTokens: 600, maxOutputTokens: 128 },
    });

    expect(diffRes.included).toHaveLength(1);
    expect(diffRes.included[0]?.truncated).toBe(true);
    expect(diffRes.included[0]?.includedContent).toContain('added line number 0');
    expect(diffRes.included[0]?.includedContent.endsWith(TRUNCATION_MARKER)).toBe(true);

    const excerptRes = packContextSync({
      items: [excerptItem],
      systemPrompt: 'sys',
      userPrompt: 'explain',
      history: [],
      deviceContext: { context: 600, exact: false },
      limits: { maxContextTokens: 600, maxOutputTokens: 128 },
    });

    expect(excerptRes.included).toHaveLength(1);
    expect(excerptRes.included[0]?.truncated).toBe(true);
    // Middle cursor line (line 21) is preserved while outer lines are trimmed.
    expect(excerptRes.included[0]?.includedContent).toContain('line 21:');
    expect(excerptRes.included[0]?.includedContent).not.toContain('line 1:');
  });

  it('marks non-truncatable items exceeding max capacity as oversized', () => {
    const huge = makeItem({
      id: 'huge-diag',
      kind: 'diagnostics',
      priority: 820,
      truncatable: false,
      content: 'error '.repeat(200),
    });

    const result = packContextSync({
      items: [huge],
      systemPrompt: 'sys',
      userPrompt: 'fix',
      history: [],
      deviceContext: { context: 512, exact: false },
      limits: { maxContextTokens: 512, maxOutputTokens: 128 },
    });

    expect(result.included).toHaveLength(0);
    expect(result.dropped).toEqual([{ item: huge, reason: 'oversized' }]);
  });

  it('signals overflow when systemPrompt + userPrompt alone exceed inputBudget', async () => {
    const result = await packContext({
      items: [makeItem({ id: 'sel', kind: 'selection', priority: 900 })],
      systemPrompt: 's'.repeat(400),
      userPrompt: 'u'.repeat(400),
      history: makeHistory(2),
      deviceContext: { context: 512, exact: false },
      limits: { maxContextTokens: 512, maxOutputTokens: 128 },
    });

    expect(result.budget.overflow).toBe(true);
    expect(result.included).toHaveLength(0);
    expect(result.history).toHaveLength(0);
    expect(result.historyTrimmed).toBe(true);
  });

  it('recovers from conservative Tier 0 byte overflow when exact tokenCounter fits without a second count', async () => {
    const tokenCounter = vi.fn().mockResolvedValue(200);
    const result = await packContext(
      {
        items: [makeItem({ id: 'sel', kind: 'selection', priority: 900, content: 'const x = 1;' })],
        systemPrompt: 's'.repeat(400),
        userPrompt: 'u'.repeat(400),
        history: makeHistory(2, 10),
        deviceContext: { context: 700, exact: true },
        limits: { maxContextTokens: 700, maxOutputTokens: 128 },
        tokenCounter,
      },
      new TokenCountCache(16),
    );

    expect(tokenCounter).toHaveBeenCalledTimes(1);
    expect(result.budget.overflow).toBe(false);
    expect(result.included.map((p) => p.item.id)).toEqual(['sel']);
    expect(result.history.length).toBeGreaterThan(0);
  });

  it('does not duplicate truncation marker when Tier 3 shrinks an already-truncated item', async () => {
    const bigLines = Array.from({ length: 40 }, (_, i) => `row ${i}: ${'x'.repeat(20)}`).join('\n');
    const overshootCounter = vi.fn().mockResolvedValue(900);

    const result = await packContext(
      {
        items: [
          makeItem({
            id: 'already-truncated',
            kind: 'selection',
            priority: 900,
            truncatable: true,
            content: bigLines,
          }),
        ],
        systemPrompt: 'sys',
        userPrompt: 'go',
        history: [],
        deviceContext: { context: 600, exact: true },
        limits: { maxContextTokens: 600, maxOutputTokens: 128 },
        tokenCounter: overshootCounter,
      },
      new TokenCountCache(16),
    );

    expect(overshootCounter).toHaveBeenCalledTimes(1);
    const kept = result.included[0];
    if (kept) {
      const markerCount = kept.includedContent.split(TRUNCATION_MARKER).length - 1;
      expect(markerCount).toBeLessThanOrEqual(1);
    }
  });

  it('gives 100% of remaining budget to history when autoTail is empty and reclaims leftover budget', () => {
    // 25 exchanges (50 turns), small enough to fit in 4096 window -> all retained when autoTail is empty.
    const twentyFive = makeHistory(25, 10);
    const allFit = packContextSync({
      items: [makeItem({ id: 'disabled-chip', kind: 'excerpt', enabled: false, priority: 650 })],
      systemPrompt: 'You are concise.',
      userPrompt: 'Summarize our conversation.',
      history: twentyFive,
      deviceContext: { context: 4096, exact: false },
      limits: { maxContextTokens: 4096, maxOutputTokens: 1024 },
    });
    expect(allFit.history).toHaveLength(50);
    expect(allFit.historyTrimmed).toBe(false);

    // With a small autoTail item (priority < 800), reclaim still gives leftover space back to history.
    const smallAuto = makeItem({
      id: 'auto-tail',
      kind: 'terminal',
      priority: 360,
      content: 'ok',
    });
    const history = [
      { role: 'assistant' as const, content: 'orphan leading reply' },
      ...makeHistory(6, 30),
    ];
    const reclaimed = packContextSync({
      items: [smallAuto],
      systemPrompt: 'sys',
      userPrompt: 'question',
      history,
      deviceContext: { context: 768, exact: false },
      limits: { maxContextTokens: 768, maxOutputTokens: 128 },
    });

    expect(reclaimed.included.map((p) => p.item.id)).toEqual(['auto-tail']);
    // Leading orphan assistant is stripped so history always starts with a user turn.
    expect(reclaimed.history[0]?.role).toBe('user');
    expect(reclaimed.history.length).toBeGreaterThan(2);
    expect(reclaimed.historyTrimmed).toBe(true);
  });

  it('reuses item.exactTokens on contentHash match and skips stale hashes', async () => {
    const content = 'const longIdentifier = 12345;\n'.repeat(25); // > 700 bytes
    const validItem = makeItem({
      id: 'valid',
      kind: 'selection',
      priority: 900,
      content,
      exactTokens: 120,
      contentHash: hashContent(content),
    });
    const staleItem = makeItem({
      id: 'stale',
      kind: 'selection',
      priority: 900,
      content,
      exactTokens: 50,
      contentHash: 'deadbeef',
    });

    const validResult = await packContext({
      items: [validItem],
      systemPrompt: 'sys',
      userPrompt: 'go',
      history: [],
      deviceContext: { context: 700, exact: true },
      limits: { maxContextTokens: 700, maxOutputTokens: 128 },
    });
    expect(validResult.included).toHaveLength(1);
    expect(validResult.included[0]?.truncated).toBe(false);

    const staleResult = await packContext({
      items: [staleItem],
      systemPrompt: 'sys',
      userPrompt: 'go',
      history: [],
      deviceContext: { context: 700, exact: true },
      limits: { maxContextTokens: 700, maxOutputTokens: 128 },
    });
    expect(staleResult.included[0]?.truncated).toBe(true);
  });

  it('calls tokenCounter at most once per pack, caches hits, and shrinks in one pass on overshoot', async () => {
    const cache = new TokenCountCache(16);
    const tokenCounter = vi.fn().mockResolvedValue(220);

    const input = {
      items: [makeItem({ id: 'sel', kind: 'selection', priority: 900, content: 'x'.repeat(200) })],
      systemPrompt: 'sys',
      userPrompt: 'explain',
      history: makeHistory(2, 20),
      deviceContext: { context: 600, exact: true },
      limits: { maxContextTokens: 600, maxOutputTokens: 128 },
      tokenCounter,
    };

    const first = await packContext(input, cache);
    expect(tokenCounter).toHaveBeenCalledTimes(1);
    expect(first.budget.exact).toBe(true);
    expect(first.budget.usedInputTokens).toBe(220);

    // Second identical call reuses the content-hash cache without invoking tokenCounter again.
    const second = await packContext(input, cache);
    expect(tokenCounter).toHaveBeenCalledTimes(1);
    expect(second.budget.usedInputTokens).toBe(220);

    // Overshoot scenario: actualTokens > inputBudget triggers single-pass eviction (auto -> history -> pinned).
    const overshootCounter = vi.fn().mockResolvedValue(800);
    const overshoot = await packContext(
      {
        items: [
          makeItem({
            id: 'pinned-item',
            kind: 'file',
            priority: 1000,
            pinned: true,
            content: 'pinned '.repeat(12),
          }),
          makeItem({
            id: 'auto-low',
            kind: 'terminal',
            priority: 360,
            content: 'auto '.repeat(25),
          }),
        ],
        systemPrompt: 'sys',
        userPrompt: 'go',
        history: makeHistory(2, 20),
        deviceContext: { context: 640, exact: true },
        limits: { maxContextTokens: 640, maxOutputTokens: 128 },
        tokenCounter: overshootCounter,
      },
      new TokenCountCache(16),
    );

    expect(overshootCounter).toHaveBeenCalledTimes(1);
    expect(overshoot.budget.usedInputTokens).toBeLessThanOrEqual(overshoot.budget.inputBudget);
    expect(overshoot.dropped.some((d) => d.item.id === 'auto-low' && d.reason === 'budget')).toBe(
      true,
    );
    expect(overshoot.included.some((p) => p.item.id === 'pinned-item')).toBe(true);
  });

  it('formats dynamic backtick fences and descriptive headers', () => {
    const packed = packContextSync({
      items: [
        makeItem({
          id: 'sel',
          kind: 'selection',
          label: 'Selection',
          filePath: 'src/app.ts',
          languageId: 'typescript',
          range: { startLine: 12, endLine: 28 },
          content: 'const md = "```js\\ncode\\n```";',
          priority: 900,
        }),
        makeItem({
          id: 'diff',
          kind: 'stagedDiff',
          label: 'Staged diff',
          content: '+const a = 1;',
          priority: 860,
          meta: {
            kind: 'diff',
            repoRoot: '/repo',
            staged: true,
            files: [
              { path: 'a.ts', status: 'modified', added: 1, deleted: 0, isBinary: false },
              { path: 'b.ts', status: 'added', added: 41, deleted: 11, isBinary: false },
            ],
            totalAdded: 42,
            totalDeleted: 11,
          },
        }),
      ],
      systemPrompt: 'sys',
      userPrompt: 'go',
      history: [],
      deviceContext: { context: 4096, exact: false },
      limits: { maxContextTokens: 4096, maxOutputTokens: 1024 },
    });

    const formatted = formatContextItems(packed.included);
    expect(formatted).toContain('Selected code from src/app.ts (lines 12-28):');
    expect(formatted).toContain('````typescript');
    expect(formatted).toContain('Staged diff (2 files changed, +42, -11):');

    const termPacked = packContextSync({
      items: [
        makeItem({
          id: 'term',
          kind: 'terminal',
          priority: 860,
          content: Array.from({ length: 30 }, (_, i) => `log line ${i} ${'z'.repeat(16)}`).join(
            '\n',
          ),
          meta: {
            kind: 'terminal',
            terminalName: 'zsh',
            commandLine: 'pnpm test',
            exitCode: 1,
            truncated: false,
          },
        }),
      ],
      systemPrompt: 'sys',
      userPrompt: 'go',
      history: [],
      deviceContext: { context: 700, exact: false },
      limits: { maxContextTokens: 700, maxOutputTokens: 128 },
    });
    const termFormatted = formatContextItems(termPacked.included);
    expect(termFormatted).toContain('Terminal output (pnpm test, exit 1):');
    expect(termFormatted).toContain('log line 29');

    const outlineAndMinified = packContextSync({
      items: [
        makeItem({
          id: 'outline',
          kind: 'outline',
          filePath: 'src/app.ts',
          priority: 850,
          content: 'function main() (L1-L10)',
        }),
        makeItem({
          id: 'single-line',
          kind: 'file',
          filePath: 'min.js',
          priority: 840,
          content: 'a'.repeat(500),
        }),
      ],
      systemPrompt: 'sys',
      userPrompt: 'go',
      history: [],
      deviceContext: { context: 640, exact: false },
      limits: { maxContextTokens: 640, maxOutputTokens: 128 },
    });
    const outlineFormatted = formatContextItems(outlineAndMinified.included);
    expect(outlineFormatted).toContain('Symbol outline for src/app.ts:');
    expect(outlineFormatted).toContain('File min.js:');
    expect(outlineAndMinified.included[1]?.truncated).toBe(true);

    expect(
      estimateBudget({
        items: packed.included.map((p) => p.item),
        systemPrompt: 'sys',
        userPrompt: 'go',
        history: [],
        deviceContext: { context: 4096, exact: false },
        limits: { maxContextTokens: 4096, maxOutputTokens: 1024 },
      }).inputBudget,
    ).toBe(3072);
  });
});
