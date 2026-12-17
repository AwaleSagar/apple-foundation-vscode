import { describe, expect, it, vi } from 'vitest';
import { type ChunkProgress, DEFAULT_MAX_CHUNKS, mapReduce, splitIntoChunks } from './chunking';

describe('splitIntoChunks', () => {
  it('returns empty array for blank or whitespace-only text', () => {
    expect(splitIntoChunks('', { kind: 'text', maxChunkTokens: 100 })).toEqual([]);
    expect(splitIntoChunks('   \n\n  ', { kind: 'diff', maxChunkTokens: 100 })).toEqual([]);
  });

  it('splits diffs by file section and merges small adjacent files within budget', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      '-const a = 1;',
      '+const a = 2;',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,2 @@',
      '-const b = 1;',
      '+const b = 2;',
      'diff --git a/src/c.ts b/src/c.ts',
      '--- a/src/c.ts',
      '+++ b/src/c.ts',
      '@@ -1,2 +1,2 @@',
      '-const c = 1;',
      '+const c = 2;',
    ].join('\n');

    // Budget fits 2 small file diffs together (213 bytes), pushes the 3rd into chunk 2.
    const chunks = splitIntoChunks(diff, { kind: 'diff', maxChunkTokens: 220 });
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.content).toContain('src/a.ts');
    expect(chunks[0]?.content).toContain('src/b.ts');
    expect(chunks[0]?.label).toContain('src/a.ts');
    expect(chunks[1]?.content).toContain('src/c.ts');
    expect(chunks[1]?.index).toBe(1);
    expect(chunks[1]?.total).toBe(2);
  });

  it('splits an oversized single-file diff by @@ hunk keeping the file header on every chunk', () => {
    const diff = [
      'diff --git a/src/big.ts b/src/big.ts',
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1,3 +1,4 @@',
      ' const x = 1;',
      '+const y = 2;',
      ' export { x };',
      '@@ -40,3 +41,4 @@',
      ' function alpha() {',
      '+  return 42;',
      ' }',
    ].join('\n');

    const chunks = splitIntoChunks(diff, { kind: 'diff', maxChunkTokens: 165 });
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.content).toContain('diff --git a/src/big.ts b/src/big.ts');
      expect(chunk.content).toContain('+++ b/src/big.ts');
      expect(chunk.label).toBe('src/big.ts');
    }
    expect(chunks[0]?.content).toContain('@@ -1,3 +1,4 @@');
    expect(chunks[1]?.content).toContain('@@ -40,3 +41,4 @@');
  });

  it('splits a single oversized hunk while adjusting @@ header offsets accurately', () => {
    const diff = [
      'diff --git a/src/huge.ts b/src/huge.ts',
      '--- a/src/huge.ts',
      '+++ b/src/huge.ts',
      '@@ -10,6 +10,7 @@',
      ' line10',
      ' line11',
      '+added12',
      ' line12',
      '-removed13',
      ' line14',
    ].join('\n');

    const chunks = splitIntoChunks(diff, { kind: 'diff', maxChunkTokens: 115 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.content).toContain('@@ -10,');
    // Subsequent chunk header shifts past the lines consumed in chunk 0.
    expect(chunks[1]?.content).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/);
    expect(chunks[1]?.content).not.toContain('@@ -10,6 +10,7 @@');
  });

  it('partitions source by DocumentSymbolRange preserving preamble and merging adjacent blocks', () => {
    const source = [
      'import { a } from "a";',
      'import { b } from "b";',
      '',
      'export function first() {',
      '  return 1;',
      '}',
      '',
      'export function second() {',
      '  return 2;',
      '}',
    ].join('\n');

    const chunks = splitIntoChunks(source, {
      kind: 'source',
      maxChunkTokens: 90,
      symbols: [
        { name: 'first', startLine: 4, endLine: 6 },
        { name: 'second', startLine: 8, endLine: 10 },
      ],
    });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.content).toContain('import { a }');
    expect(chunks.some((c) => c.content.includes('function first'))).toBe(true);
    expect(chunks.some((c) => c.content.includes('function second'))).toBe(true);
  });

  it('falls back to blank lines and line overlap for symbol-less source and splits minified single lines safely', () => {
    const lines = Array.from({ length: 12 }, (_, idx) => `const v${idx} = ${idx};`).join('\n');
    const chunks = splitIntoChunks(lines, {
      kind: 'source',
      maxChunkTokens: 90,
      overlapLines: 2,
    });
    expect(chunks.length).toBeGreaterThan(1);
    // Adjacent chunks share overlapping lines.
    const firstEnd = chunks[0]?.content.split('\n').at(-1);
    expect(firstEnd).toBeDefined();
    if (firstEnd) {
      expect(chunks[1]?.content).toContain(firstEnd);
    }

    // Minified single line with multi-byte emoji should never split surrogate pairs.
    const minified = `${'const s="🌲'.repeat(20)}";`;
    const hardChunks = splitIntoChunks(minified, {
      kind: 'source',
      maxChunkTokens: 40,
      overlapLines: 0,
    });
    expect(hardChunks.length).toBeGreaterThan(1);
    expect(hardChunks.map((c) => c.content).join('')).toBe(minified);
    for (const c of hardChunks) {
      expect(c.estimatedTokens).toBeLessThanOrEqual(40);
    }
  });
});

describe('mapReduce', () => {
  it('runs sequentially, emits "Summarizing chunk k of n" progress, and bounds reduce input', async () => {
    const chunks = splitIntoChunks('a\n\nb\n\nc\n\nd', {
      kind: 'text',
      maxChunkTokens: 2,
    });
    expect(chunks).toHaveLength(4);

    const progressEvents: ChunkProgress[] = [];
    const seenOrder: number[] = [];
    let reducedInput = '';

    const result = await mapReduce<string>({
      chunks,
      maxChunks: 3,
      reduceBudgetTokens: 25,
      token: { isCancellationRequested: false },
      onProgress: (p) => progressEvents.push(p),
      mapChunk: async (chunk) => {
        seenOrder.push(chunk.index);
        return `summary-${chunk.index}-${'x'.repeat(30)}`;
      },
      formatMapResult: (chunk, summary) => `[${chunk.index}] ${summary}`,
      reduce: async (combined) => {
        reducedInput = combined;
        return 'final reduced output';
      },
    });

    expect(seenOrder).toEqual([0, 1, 2]);
    expect(result.chunkCount).toBe(3);
    expect(result.totalChunks).toBe(4);
    expect(result.truncatedChunks).toBe(1);
    expect(result.omittedChunks).toEqual([
      {
        index: 3,
        label: chunks[3]?.label,
        startLine: chunks[3]?.startLine,
        endLine: chunks[3]?.endLine,
      },
    ]);
    expect(result.output).toBe('final reduced output');
    expect(result.notice).toBe('Analyzed first 3 of 4 chunks to fit on-device limits.');
    expect(Buffer.byteLength(reducedInput, 'utf8')).toBeLessThanOrEqual(25);
    expect(progressEvents.map((p) => p.label)).toEqual([
      'Summarizing chunk 1 of 3',
      'Summarizing chunk 2 of 3',
      'Summarizing chunk 3 of 3',
      'Combining chunk summaries',
    ]);
  });

  it('aborts immediately when cancellation is requested before or during map', async () => {
    const chunks = splitIntoChunks('one\n\ntwo\n\nthree', {
      kind: 'text',
      maxChunkTokens: 5,
    });
    const token = { isCancellationRequested: false };
    const mapSpy = vi.fn(async (chunk: { index: number }) => {
      if (chunk.index === 0) token.isCancellationRequested = true;
      return 'ok';
    });
    const reduceSpy = vi.fn(async () => 'should not run');

    await expect(
      mapReduce({
        chunks,
        reduceBudgetTokens: 500,
        token,
        mapChunk: mapSpy,
        formatMapResult: (_c, r) => r,
        reduce: reduceSpy,
      }),
    ).rejects.toThrow(/Cancelled/);

    expect(mapSpy).toHaveBeenCalledTimes(1);
    expect(reduceSpy).not.toHaveBeenCalled();

    // Already cancelled before start:
    await expect(
      mapReduce({
        chunks,
        reduceBudgetTokens: 500,
        token: { isCancellationRequested: true },
        mapChunk: mapSpy,
        formatMapResult: (_c, r) => r,
        reduce: reduceSpy,
      }),
    ).rejects.toThrow(/Cancelled/);
    expect(mapSpy).toHaveBeenCalledTimes(1);
  });

  it('exposes expected default max chunk caps per workflow', () => {
    expect(DEFAULT_MAX_CHUNKS.commit).toBe(8);
    expect(DEFAULT_MAX_CHUNKS.review).toBe(8);
    expect(DEFAULT_MAX_CHUNKS.summarize).toBe(12);
  });
});
