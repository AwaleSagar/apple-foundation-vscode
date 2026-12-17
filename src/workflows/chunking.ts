// Leaf module imported directly under Node 24 type-stripping by scripts/evaluate.mjs.
// Keep zero extensionless runtime relative imports, zero enums, and zero TS parameter properties.

export type ChunkKind = 'diff' | 'source' | 'text';

export interface DocumentSymbolRange {
  readonly name: string;
  /** 1-based inclusive start line (0-based inputs are normalized automatically). */
  readonly startLine: number;
  /** 1-based inclusive end line. */
  readonly endLine: number;
}

export interface TextChunk {
  readonly index: number;
  readonly total: number;
  readonly label: string;
  readonly content: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly estimatedTokens: number;
}

export interface SplitOptions {
  readonly kind: ChunkKind;
  readonly maxChunkTokens: number;
  readonly overlapLines?: number | undefined;
  readonly symbols?: readonly DocumentSymbolRange[] | undefined;
  readonly estimateTokens?: ((text: string) => number) | undefined;
}

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
}

export interface ChunkProgress {
  readonly stage: 'map' | 'reduce';
  readonly completed: number;
  readonly total: number;
  readonly label: string;
}

export interface MapReduceOptions<TChunkResult> {
  readonly chunks: readonly TextChunk[];
  readonly maxChunks?: number | undefined;
  readonly reduceBudgetTokens: number;
  readonly token: CancellationTokenLike;
  readonly onProgress?: ((progress: ChunkProgress) => void) | undefined;
  readonly mapChunk: (chunk: TextChunk, token: CancellationTokenLike) => Promise<TChunkResult>;
  readonly formatMapResult: (chunk: TextChunk, result: TChunkResult) => string;
  readonly reduce: (
    combinedSummaries: string,
    results: readonly TChunkResult[],
    token: CancellationTokenLike,
  ) => Promise<string>;
}

export interface OmittedChunkInfo {
  readonly index: number;
  readonly label: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface MapReduceResult<TChunkResult> {
  readonly output: string;
  readonly chunkCount: number;
  readonly totalChunks: number;
  readonly truncatedChunks: number;
  readonly omittedChunks: readonly OmittedChunkInfo[];
  readonly mapResults: readonly TChunkResult[];
  readonly notice: string;
}

export const DEFAULT_MAX_CHUNKS = {
  commit: 8,
  review: 8,
  summarize: 12,
  default: 16,
} as const;

interface RawChunk {
  readonly label: string;
  readonly content: string;
  readonly startLine: number;
  readonly endLine: number;
}

interface LineBlock {
  readonly label: string;
  readonly startLine: number;
  readonly lines: readonly string[];
}

function defaultEstimateTokens(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function splitLongLine(
  line: string,
  maxTokens: number,
  estimate: (text: string) => number,
): string[] {
  if (line.length === 0) return [''];
  if (estimate(line) <= maxTokens) return [line];

  const parts: string[] = [];
  let start = 0;
  while (start < line.length) {
    let low = start + 1;
    let high = line.length;
    let best = start + 1;
    if (best < line.length && isHighSurrogate(line.charCodeAt(best - 1))) {
      best = Math.min(line.length, best + 1);
    }

    while (low <= high) {
      let mid = Math.floor((low + high) / 2);
      if (mid < line.length && isHighSurrogate(line.charCodeAt(mid - 1))) {
        mid += 1;
      }
      if (mid > high) mid = high;
      const candidate = line.slice(start, mid);
      if (estimate(candidate) <= maxTokens) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (best <= start) {
      best = Math.min(line.length, start + (isHighSurrogate(line.charCodeAt(start)) ? 2 : 1));
    }
    parts.push(line.slice(start, best));
    start = best;
  }
  return parts;
}

function splitLinesWithBudget(
  lines: readonly string[],
  baseStartLine: number,
  label: string,
  maxTokens: number,
  overlapLines: number,
  estimate: (text: string) => number,
  prefix = '',
): RawChunk[] {
  if (lines.length === 0) return [];
  const prefixText = prefix ? `${prefix}\n` : '';
  const prefixFits = prefix === '' || estimate(prefixText) < maxTokens;
  const effectivePrefix = prefixFits ? prefixText : '';

  const chunks: RawChunk[] = [];
  let idx = 0;
  let part = 1;

  while (idx < lines.length) {
    const startIdx = idx;
    const collected: string[] = [];

    while (idx < lines.length) {
      const nextLine = lines[idx] ?? '';
      const candidateLines = [...collected, nextLine];
      const candidate = effectivePrefix + candidateLines.join('\n');
      if (collected.length > 0 && estimate(candidate) > maxTokens) {
        break;
      }
      if (collected.length === 0 && estimate(candidate) > maxTokens) {
        // Single oversized line: split at character/UTF-8 boundary.
        const available = effectivePrefix
          ? Math.max(1, maxTokens - estimate(effectivePrefix))
          : maxTokens;
        const pieces = splitLongLine(nextLine, available, estimate);
        for (let p = 0; p < pieces.length; p++) {
          const piece = pieces[p] ?? '';
          const lineNumber = baseStartLine + idx;
          chunks.push({
            label: pieces.length > 1 ? `${label} (part ${part++})` : label,
            content: effectivePrefix + piece,
            startLine: lineNumber,
            endLine: lineNumber,
          });
        }
        idx += 1;
        collected.length = 0;
        break;
      }
      collected.push(nextLine);
      idx += 1;
    }

    if (collected.length > 0) {
      chunks.push({
        label,
        content: effectivePrefix + collected.join('\n'),
        startLine: baseStartLine + startIdx,
        endLine: baseStartLine + idx - 1,
      });
      if (idx < lines.length && overlapLines > 0) {
        const clampedOverlap = Math.min(overlapLines, collected.length - 1);
        if (clampedOverlap > 0) {
          idx -= clampedOverlap;
        }
      }
    }
  }

  return chunks;
}

function splitBlockByBlankLinesAndLines(
  block: LineBlock,
  maxTokens: number,
  overlapLines: number,
  estimate: (text: string) => number,
): RawChunk[] {
  const fullText = block.lines.join('\n');
  if (estimate(fullText) <= maxTokens) {
    return [
      {
        label: block.label,
        content: fullText,
        startLine: block.startLine,
        endLine: block.startLine + block.lines.length - 1,
      },
    ];
  }

  // Group into paragraphs separated by blank lines.
  const paragraphs: { startLine: number; lines: string[] }[] = [];
  let current: string[] = [];
  let currentStart = block.startLine;

  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i] ?? '';
    if (line.trim() === '' && current.length > 0) {
      current.push(line);
      paragraphs.push({ startLine: currentStart, lines: current });
      current = [];
      currentStart = block.startLine + i + 1;
    } else {
      if (current.length === 0) {
        currentStart = block.startLine + i;
      }
      current.push(line);
    }
  }
  if (current.length > 0) {
    paragraphs.push({ startLine: currentStart, lines: current });
  }

  const chunks: RawChunk[] = [];
  let accLines: string[] = [];
  let accStartLine = block.startLine;

  const flushAcc = () => {
    if (accLines.length === 0) return;
    chunks.push({
      label: block.label,
      content: accLines.join('\n'),
      startLine: accStartLine,
      endLine: accStartLine + accLines.length - 1,
    });
    accLines = [];
  };

  for (const para of paragraphs) {
    const paraText = para.lines.join('\n');
    if (estimate(paraText) > maxTokens) {
      flushAcc();
      chunks.push(
        ...splitLinesWithBudget(
          para.lines,
          para.startLine,
          block.label,
          maxTokens,
          overlapLines,
          estimate,
        ),
      );
      continue;
    }

    if (accLines.length === 0) {
      accLines = [...para.lines];
      accStartLine = para.startLine;
      continue;
    }

    const candidate = [...accLines, ...para.lines].join('\n');
    if (estimate(candidate) <= maxTokens) {
      accLines.push(...para.lines);
    } else {
      flushAcc();
      accLines = [...para.lines];
      accStartLine = para.startLine;
    }
  }
  flushAcc();
  return chunks;
}

function mergeLineBlocks(
  blocks: readonly LineBlock[],
  maxTokens: number,
  overlapLines: number,
  estimate: (text: string) => number,
): RawChunk[] {
  const chunks: RawChunk[] = [];
  let accBlocks: LineBlock[] = [];

  const flushAcc = () => {
    if (accBlocks.length === 0) return;
    const first = accBlocks[0];
    const last = accBlocks[accBlocks.length - 1];
    if (!first || !last) return;
    const content = accBlocks.flatMap((b) => b.lines).join('\n');
    const label = accBlocks.length === 1 ? first.label : `${first.label} – ${last.label}`;
    chunks.push({
      label,
      content,
      startLine: first.startLine,
      endLine: last.startLine + last.lines.length - 1,
    });
    accBlocks = [];
  };

  for (const block of blocks) {
    const blockText = block.lines.join('\n');
    if (estimate(blockText) > maxTokens) {
      flushAcc();
      chunks.push(...splitBlockByBlankLinesAndLines(block, maxTokens, overlapLines, estimate));
      continue;
    }
    if (accBlocks.length === 0) {
      accBlocks = [block];
      continue;
    }
    const candidate = [...accBlocks, block].flatMap((b) => b.lines).join('\n');
    if (estimate(candidate) <= maxTokens) {
      accBlocks.push(block);
    } else {
      flushAcc();
      accBlocks = [block];
    }
  }
  flushAcc();
  return chunks;
}

function buildSourceBlocks(
  lines: readonly string[],
  symbols: readonly DocumentSymbolRange[],
): LineBlock[] {
  const isZeroBased = symbols.some((sym) => sym.startLine === 0);
  const offset = isZeroBased ? 1 : 0;
  const totalLines = lines.length;

  const normalizedSymbols = symbols
    .map((sym) => ({
      name: sym.name,
      startLine: Math.max(1, Math.min(totalLines, sym.startLine + offset)),
      endLine: Math.max(1, Math.min(totalLines, sym.endLine + offset)),
    }))
    .filter((sym) => sym.endLine >= sym.startLine)
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);

  const topLevel: Array<{ name: string; startLine: number; endLine: number }> = [];
  for (const sym of normalizedSymbols) {
    const prev = topLevel[topLevel.length - 1];
    if (!prev) {
      topLevel.push({ ...sym });
      continue;
    }
    if (sym.endLine <= prev.endLine) {
      continue;
    }
    const adjustedStart = Math.max(sym.startLine, prev.endLine + 1);
    if (adjustedStart <= sym.endLine) {
      topLevel.push({ name: sym.name, startLine: adjustedStart, endLine: sym.endLine });
    }
  }

  const blocks: LineBlock[] = [];
  let cursor = 1;
  for (const sym of topLevel) {
    if (cursor < sym.startLine) {
      blocks.push({
        label: cursor === 1 ? 'preamble' : `lines ${cursor}-${sym.startLine - 1}`,
        startLine: cursor,
        lines: lines.slice(cursor - 1, sym.startLine - 1),
      });
    }
    blocks.push({
      label: sym.name,
      startLine: sym.startLine,
      lines: lines.slice(sym.startLine - 1, sym.endLine),
    });
    cursor = sym.endLine + 1;
  }
  if (cursor <= totalLines) {
    blocks.push({
      label: `lines ${cursor}-${totalLines}`,
      startLine: cursor,
      lines: lines.slice(cursor - 1, totalLines),
    });
  }
  return blocks;
}

function extractDiffFileLabel(lines: readonly string[]): string {
  for (const line of lines) {
    const gitMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitMatch?.[2]) return gitMatch[2];
    const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (plusMatch?.[1] && plusMatch[1] !== '/dev/null') return plusMatch[1];
    const minusMatch = /^--- (?:a\/)?(.+)$/.exec(line);
    if (minusMatch?.[1] && minusMatch[1] !== '/dev/null') return minusMatch[1];
  }
  return 'diff';
}

function splitOversizedDiffSection(
  section: LineBlock,
  maxTokens: number,
  estimate: (text: string) => number,
): RawChunk[] {
  const firstHunkIdx = section.lines.findIndex((line) => line.startsWith('@@ '));
  if (firstHunkIdx === -1) {
    return splitLinesWithBudget(
      section.lines,
      section.startLine,
      section.label,
      maxTokens,
      0,
      estimate,
    );
  }

  const headerLines = section.lines.slice(0, firstHunkIdx);
  const headerText = headerLines.join('\n');
  const hunks: { startLine: number; lines: string[] }[] = [];
  let currentHunk: string[] = [];
  let currentStart = section.startLine + firstHunkIdx;

  for (let i = firstHunkIdx; i < section.lines.length; i++) {
    const line = section.lines[i] ?? '';
    if (line.startsWith('@@ ') && currentHunk.length > 0) {
      hunks.push({ startLine: currentStart, lines: currentHunk });
      currentHunk = [line];
      currentStart = section.startLine + i;
    } else {
      if (currentHunk.length === 0) currentStart = section.startLine + i;
      currentHunk.push(line);
    }
  }
  if (currentHunk.length > 0) {
    hunks.push({ startLine: currentStart, lines: currentHunk });
  }

  const chunks: RawChunk[] = [];
  let accHunks: { startLine: number; lines: string[] }[] = [];

  const flushHunks = () => {
    if (accHunks.length === 0) return;
    const first = accHunks[0];
    const last = accHunks[accHunks.length - 1];
    if (!first || !last) return;
    const body = accHunks.flatMap((h) => h.lines).join('\n');
    const content = headerText ? `${headerText}\n${body}` : body;
    chunks.push({
      label: section.label,
      content,
      startLine: section.startLine,
      endLine: last.startLine + last.lines.length - 1,
    });
    accHunks = [];
  };

  for (const hunk of hunks) {
    const hunkBody = hunk.lines.join('\n');
    const withHeader = headerText ? `${headerText}\n${hunkBody}` : hunkBody;
    if (estimate(withHeader) > maxTokens) {
      flushHunks();
      const hunkHeaderLine = hunk.lines[0] ?? '';
      const hunkPrefix = headerText
        ? hunkHeaderLine.startsWith('@@ ')
          ? `${headerText}\n${hunkHeaderLine}`
          : headerText
        : hunkHeaderLine.startsWith('@@ ')
          ? hunkHeaderLine
          : '';
      const bodyLines = hunkHeaderLine.startsWith('@@ ') ? hunk.lines.slice(1) : hunk.lines;
      const bodyStartLine = hunkHeaderLine.startsWith('@@ ') ? hunk.startLine + 1 : hunk.startLine;
      if (bodyLines.length === 0) {
        chunks.push(
          ...splitLinesWithBudget(
            hunk.lines,
            hunk.startLine,
            section.label,
            maxTokens,
            0,
            estimate,
          ),
        );
      } else {
        const subChunks = splitLinesWithBudget(
          bodyLines,
          bodyStartLine,
          section.label,
          maxTokens,
          0,
          estimate,
          hunkPrefix,
        );
        const hunkHeaderMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(hunkHeaderLine);
        if (hunkHeaderMatch?.[1] && hunkHeaderMatch[2] && subChunks.length > 1) {
          let runningOld = Number.parseInt(hunkHeaderMatch[1], 10);
          let runningNew = Number.parseInt(hunkHeaderMatch[2], 10);
          const hunkSuffix = hunkHeaderMatch[3] ?? '';
          const prefixWithHunk = hunkPrefix ? `${hunkPrefix}\n` : '';
          for (const sub of subChunks) {
            const subBody =
              prefixWithHunk && sub.content.startsWith(prefixWithHunk)
                ? sub.content.slice(prefixWithHunk.length)
                : sub.content;
            const subBodyLines = subBody.split('\n');
            let oldCount = 0;
            let newCount = 0;
            for (const bodyLine of subBodyLines) {
              if (bodyLine.startsWith('\\')) continue;
              if (bodyLine.startsWith('+')) newCount += 1;
              else if (bodyLine.startsWith('-')) oldCount += 1;
              else {
                oldCount += 1;
                newCount += 1;
              }
            }
            const updatedHunkHeader = `@@ -${runningOld},${oldCount} +${runningNew},${newCount} @@${hunkSuffix}`;
            const updatedContent = headerText
              ? `${headerText}\n${updatedHunkHeader}\n${subBody}`
              : `${updatedHunkHeader}\n${subBody}`;
            chunks.push({
              label: sub.label,
              content: updatedContent,
              startLine: sub.startLine,
              endLine: sub.endLine,
            });
            runningOld += oldCount;
            runningNew += newCount;
          }
        } else {
          chunks.push(...subChunks);
        }
      }
      continue;
    }

    if (accHunks.length === 0) {
      accHunks = [hunk];
      continue;
    }
    const combinedBody = [...accHunks, hunk].flatMap((h) => h.lines).join('\n');
    const candidate = headerText ? `${headerText}\n${combinedBody}` : combinedBody;
    if (estimate(candidate) <= maxTokens) {
      accHunks.push(hunk);
    } else {
      flushHunks();
      accHunks = [hunk];
    }
  }
  flushHunks();
  return chunks;
}

function splitDiff(
  lines: readonly string[],
  maxTokens: number,
  estimate: (text: string) => number,
): RawChunk[] {
  const fileSections: LineBlock[] = [];
  let current: string[] = [];
  let currentStart = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.startsWith('diff --git ') && current.length > 0) {
      fileSections.push({
        label: extractDiffFileLabel(current),
        startLine: currentStart,
        lines: current,
      });
      current = [line];
      currentStart = i + 1;
    } else {
      if (current.length === 0) currentStart = i + 1;
      current.push(line);
    }
  }
  if (current.length > 0) {
    fileSections.push({
      label: extractDiffFileLabel(current),
      startLine: currentStart,
      lines: current,
    });
  }

  const chunks: RawChunk[] = [];
  let accSections: LineBlock[] = [];

  const flushSections = () => {
    if (accSections.length === 0) return;
    const first = accSections[0];
    const last = accSections[accSections.length - 1];
    if (!first || !last) return;
    const label =
      accSections.length === 1 ? first.label : `${first.label} (+${accSections.length - 1} more)`;
    chunks.push({
      label,
      content: accSections.flatMap((s) => s.lines).join('\n'),
      startLine: first.startLine,
      endLine: last.startLine + last.lines.length - 1,
    });
    accSections = [];
  };

  for (const section of fileSections) {
    const text = section.lines.join('\n');
    if (estimate(text) > maxTokens) {
      flushSections();
      chunks.push(...splitOversizedDiffSection(section, maxTokens, estimate));
      continue;
    }
    if (accSections.length === 0) {
      accSections = [section];
      continue;
    }
    const candidate = [...accSections, section].flatMap((s) => s.lines).join('\n');
    if (estimate(candidate) <= maxTokens) {
      accSections.push(section);
    } else {
      flushSections();
      accSections = [section];
    }
  }
  flushSections();
  return chunks;
}

export function splitIntoChunks(text: string, options: SplitOptions): TextChunk[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];

  const maxChunkTokens = Math.max(1, Math.floor(options.maxChunkTokens));
  const estimate = options.estimateTokens ?? defaultEstimateTokens;
  const lines = normalized.split('\n');
  const overlapLines = Math.max(
    0,
    Math.floor(options.overlapLines ?? (options.kind === 'source' ? 4 : 0)),
  );

  let rawChunks: RawChunk[];
  if (options.kind === 'diff') {
    rawChunks = splitDiff(lines, maxChunkTokens, estimate);
  } else if (options.kind === 'source' && options.symbols && options.symbols.length > 0) {
    const blocks = buildSourceBlocks(lines, options.symbols);
    rawChunks = mergeLineBlocks(blocks, maxChunkTokens, overlapLines, estimate);
  } else {
    rawChunks = splitBlockByBlankLinesAndLines(
      { label: options.kind === 'source' ? 'source' : 'text', startLine: 1, lines },
      maxChunkTokens,
      overlapLines,
      estimate,
    );
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, index) => ({
    index,
    total,
    label: chunk.label,
    content: chunk.content,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    estimatedTokens: estimate(chunk.content),
  }));
}

function truncateTextToTokenBudget(
  text: string,
  budgetTokens: number,
  estimate: (value: string) => number,
): string {
  if (budgetTokens <= 0) return '';
  if (estimate(text) <= budgetTokens) return text;
  const pieces = splitLongLine(text, budgetTokens, estimate);
  return pieces[0] ?? '';
}

function boundCombinedSummaries(
  parts: readonly string[],
  budgetTokens: number,
  estimate: (value: string) => number,
): string {
  if (parts.length === 0 || budgetTokens <= 0) return '';
  const joined = parts.join('\n\n');
  if (estimate(joined) <= budgetTokens) return joined;

  const separatorCost = (parts.length - 1) * 2;
  const available = Math.max(0, budgetTokens - separatorCost);
  if (available === 0) {
    return truncateTextToTokenBudget(parts[0] ?? '', budgetTokens, estimate);
  }

  const totalCost = parts.reduce((sum, part) => sum + Math.max(1, estimate(part)), 0);
  const trimmed = parts.map((part) => {
    const share = Math.max(16, Math.floor((available * Math.max(1, estimate(part))) / totalCost));
    return truncateTextToTokenBudget(part, share, estimate);
  });

  const result: string[] = [];
  for (const item of trimmed) {
    if (!item) continue;
    const candidate = result.length === 0 ? item : `${result.join('\n\n')}\n\n${item}`;
    if (estimate(candidate) <= budgetTokens) {
      result.push(item);
    } else if (result.length === 0) {
      result.push(truncateTextToTokenBudget(item, budgetTokens, estimate));
      break;
    } else {
      break;
    }
  }
  return result.join('\n\n');
}

export async function mapReduce<TChunkResult>(
  options: MapReduceOptions<TChunkResult>,
): Promise<MapReduceResult<TChunkResult>> {
  if (options.token.isCancellationRequested) {
    throw new Error('Cancelled.');
  }

  const maxChunks = Math.max(1, Math.floor(options.maxChunks ?? DEFAULT_MAX_CHUNKS.default));
  const totalAvailable = options.chunks.length;
  const selected = options.chunks.slice(0, maxChunks);
  const omitted = options.chunks.slice(maxChunks);
  const truncatedChunks = omitted.length;
  const omittedChunks: OmittedChunkInfo[] = omitted.map((chunk) => ({
    index: chunk.index,
    label: chunk.label,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
  }));

  if (selected.length === 0) {
    options.onProgress?.({
      stage: 'reduce',
      completed: 0,
      total: 0,
      label: 'Combining chunk summaries',
    });
    const output = await options.reduce('', [], options.token);
    if (options.token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }
    return {
      output,
      chunkCount: 0,
      totalChunks: 0,
      truncatedChunks: 0,
      omittedChunks: [],
      mapResults: [],
      notice: '',
    };
  }

  const mapResults: TChunkResult[] = [];
  const formattedParts: string[] = [];

  for (let i = 0; i < selected.length; i++) {
    if (options.token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }
    const chunk = selected[i];
    if (!chunk) continue;
    options.onProgress?.({
      stage: 'map',
      completed: i,
      total: selected.length,
      label: `Summarizing chunk ${i + 1} of ${selected.length}`,
    });
    const result = await options.mapChunk(chunk, options.token);
    if (options.token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }
    mapResults.push(result);
    formattedParts.push(options.formatMapResult(chunk, result));
  }

  if (options.token.isCancellationRequested) {
    throw new Error('Cancelled.');
  }

  const combined = boundCombinedSummaries(
    formattedParts,
    options.reduceBudgetTokens,
    defaultEstimateTokens,
  );

  options.onProgress?.({
    stage: 'reduce',
    completed: selected.length,
    total: selected.length,
    label: 'Combining chunk summaries',
  });

  const output = await options.reduce(combined, mapResults, options.token);
  if (options.token.isCancellationRequested) {
    throw new Error('Cancelled.');
  }

  const notice =
    truncatedChunks > 0
      ? `Analyzed first ${selected.length} of ${totalAvailable} chunks to fit on-device limits.`
      : `Summarized across ${selected.length} ${selected.length === 1 ? 'chunk' : 'chunks'}.`;

  return {
    output,
    chunkCount: selected.length,
    totalChunks: totalAvailable,
    truncatedChunks,
    omittedChunks,
    mapResults,
    notice,
  };
}
