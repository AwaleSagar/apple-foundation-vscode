import { createHash } from 'node:crypto';
import type { HistoryTurn } from '../core/history';
import type {
  BudgetBreakdown,
  ContextItem,
  DeviceContextInfo,
  DroppedContextItem,
  ModelLimits,
  PackedContext,
  PackedItem,
  PackerInput,
} from './types';

export const MAX_TOKEN_CACHE_ENTRIES = 256;
export const MIN_TRUNCATED_TOKENS = 96;
export const MESSAGE_FRAMING_TOKENS = 12;
export const FIXED_PROMPT_FRAMING_TOKENS = 24;
export const TRUNCATION_MARKER = '\n[… truncated to fit context budget …]';

/** Return the exact UTF-8 byte length of a string. */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Compute SHA-256 hex digest of `text` for content-hash caching. */
export function hashContent(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Build cache key `${sha256(text)}:${utf8ByteLength(text)}`. */
export function contentCacheKey(text: string): string {
  return `${hashContent(text)}:${utf8ByteLength(text)}`;
}

/**
 * Conservative synchronous token estimator matching `native/Context.swift`
 * (`1 UTF-8 byte ≈ 1 conservative token`).
 */
export function estimateTokens(text: string): number {
  return utf8ByteLength(text);
}

/** Bounded LRU cache mapping `${sha256}:${byteLength}` to exact token counts. */
export class TokenCountCache {
  private readonly entries = new Map<string, number>();

  constructor(private readonly maxEntries = MAX_TOKEN_CACHE_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  has(text: string): boolean {
    return this.entries.has(contentCacheKey(text));
  }

  get(text: string): number | undefined {
    const key = contentCacheKey(text);
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(text: string, count: number): void {
    const key = contentCacheKey(text);
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, count);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const countCache = new TokenCountCache(MAX_TOKEN_CACHE_ENTRIES);

/** Compute effective window, reserved output, framing headroom, and input budget. */
export function computeBudgetWindow(
  deviceContext: DeviceContextInfo,
  limits: ModelLimits,
  reserveHeadroomTokens?: number,
): {
  readonly totalWindow: number;
  readonly reservedOutput: number;
  readonly headroom: number;
  readonly inputBudget: number;
} {
  const totalWindow = Math.min(deviceContext.context, Math.max(512, limits.maxContextTokens));
  const reservedOutput = Math.max(
    0,
    Math.min(Math.max(16, limits.maxOutputTokens), totalWindow - 256),
  );
  const headroom = deviceContext.exact ? (reserveHeadroomTokens ?? 96) : 0;
  const inputBudget = Math.max(128, totalWindow - reservedOutput - headroom);
  return { totalWindow, reservedOutput, headroom, inputBudget };
}

function fenceText(label: string, body: string, languageId = ''): string {
  const safeLang = languageId.replace(/[`\r\n]/g, '');
  let maxRun = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${label}:\n${fence}${safeLang}\n${body}\n${fence}`;
}

function formatLocationSuffix(item: ContextItem): string {
  const filePart = item.filePath ?? '';
  const rangePart = item.range
    ? item.range.startLine === item.range.endLine
      ? `line ${item.range.startLine}`
      : `lines ${item.range.startLine}-${item.range.endLine}`
    : '';
  if (filePart && rangePart) return ` from ${filePart} (${rangePart})`;
  if (filePart) return ` from ${filePart}`;
  if (rangePart) return ` (${rangePart})`;
  return '';
}

function formatContextHeader(item: ContextItem): string {
  switch (item.kind) {
    case 'selection': {
      const base = item.label && item.label !== 'Selection' ? item.label : 'Selected code';
      return `${base}${formatLocationSuffix(item)}`;
    }
    case 'excerpt': {
      const base =
        item.label && item.label !== 'Cursor excerpt' && item.label !== 'Excerpt'
          ? item.label
          : 'Code excerpt';
      return `${base}${formatLocationSuffix(item)}`;
    }
    case 'outline': {
      const lower = item.label.toLowerCase();
      const base =
        item.label && lower !== 'symbol outline' && lower !== 'outline'
          ? item.label
          : 'Symbol outline';
      return item.filePath ? `${base} for ${item.filePath}` : base;
    }
    case 'diagnostics': {
      const scopeLabel =
        item.meta?.kind === 'diagnostics'
          ? item.meta.scope === 'cursor'
            ? 'Cursor diagnostics'
            : 'File diagnostics'
          : item.label || 'Diagnostics';
      return item.filePath ? `${scopeLabel} in ${item.filePath}` : scopeLabel;
    }
    case 'stagedDiff':
    case 'unstagedDiff': {
      const base =
        item.kind === 'stagedDiff'
          ? item.label && item.label !== 'Staged diff'
            ? item.label
            : 'Staged diff'
          : item.label && item.label !== 'Unstaged diff'
            ? item.label
            : 'Unstaged diff';
      if (item.meta?.kind === 'diff') {
        const count = item.meta.files.length;
        const unit = count === 1 ? 'file' : 'files';
        return `${base} (${count} ${unit} changed, +${item.meta.totalAdded}, -${item.meta.totalDeleted})`;
      }
      return item.detail ? `${base} (${item.detail})` : base;
    }
    case 'terminal': {
      if (item.meta?.kind === 'terminal') {
        const parts: string[] = [];
        const source = item.meta.commandLine.trim() || item.meta.terminalName.trim();
        if (source) parts.push(source);
        if (item.meta.exitCode !== undefined) parts.push(`exit ${item.meta.exitCode}`);
        return parts.length > 0 ? `Terminal output (${parts.join(', ')})` : 'Terminal output';
      }
      return item.label || 'Terminal output';
    }
    case 'file': {
      const target = item.filePath ?? item.label;
      const rangePart = item.range ? ` (lines ${item.range.startLine}-${item.range.endLine})` : '';
      return `File ${target}${rangePart}`;
    }
    case 'reference': {
      return `${item.label}${formatLocationSuffix(item)}`;
    }
  }
}

function resolveFenceLanguage(item: ContextItem): string {
  switch (item.kind) {
    case 'stagedDiff':
    case 'unstagedDiff':
      return 'diff';
    case 'diagnostics':
    case 'outline':
    case 'terminal':
      return '';
    case 'selection':
    case 'excerpt':
    case 'file':
    case 'reference':
      return item.languageId ?? '';
  }
}

/** Format a single packed context item using dynamic backtick fences. */
export function formatContextItem(packed: PackedItem): string {
  return fenceText(
    formatContextHeader(packed.item),
    packed.includedContent,
    resolveFenceLanguage(packed.item),
  );
}

/** Format all included context items into the prompt context section. */
export function formatContextItems(included: readonly PackedItem[]): string {
  return included.map((packed) => formatContextItem(packed)).join('\n\n');
}

function formatRawBlock(item: ContextItem, content: string): string {
  return fenceText(formatContextHeader(item), content, resolveFenceLanguage(item));
}

function measureText(
  text: string,
  exact: boolean,
  cache: TokenCountCache,
  byteScale = 1,
): { tokens: number; fromCache: boolean } {
  if (exact) {
    const cached = cache.get(text);
    if (cached !== undefined) return { tokens: cached, fromCache: true };
  }
  const bytes = estimateTokens(text);
  return {
    tokens: byteScale < 1 ? Math.ceil(bytes * byteScale) : bytes,
    fromCache: false,
  };
}

function measureItemBlock(
  item: ContextItem,
  content: string,
  exact: boolean,
  cache: TokenCountCache,
  byteScale = 1,
): number {
  const formatted = formatRawBlock(item, content);
  if (exact) {
    const cachedFull = cache.get(formatted);
    if (cachedFull !== undefined) return cachedFull;

    const rawWrapper = Math.max(0, utf8ByteLength(formatted) - utf8ByteLength(content));
    const wrapperOverhead = byteScale < 1 ? Math.ceil(rawWrapper * byteScale) : rawWrapper;
    const cachedBody = cache.get(content);
    if (cachedBody !== undefined) return cachedBody + wrapperOverhead;

    if (
      content === item.content &&
      item.exactTokens !== undefined &&
      item.contentHash !== undefined &&
      item.contentHash === hashContent(item.content)
    ) {
      return item.exactTokens + wrapperOverhead;
    }
  }
  const totalBytes = utf8ByteLength(formatted);
  return byteScale < 1 ? Math.ceil(totalBytes * byteScale) : totalBytes;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  // Step back over UTF-8 continuation bytes (`10xxxxxx`), then over the multi-byte lead if incomplete.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function truncateContentToBudget(
  item: ContextItem,
  contentSource: string,
  availableTokens: number,
  exact: boolean,
  cache: TokenCountCache,
  byteScale = 1,
): { includedContent: string; cost: number } | undefined {
  if (availableTokens < MIN_TRUNCATED_TOKENS) return undefined;

  const emptyCost = measureItemBlock(item, TRUNCATION_MARKER.trimStart(), exact, cache, byteScale);
  const contentTokenBudget = availableTokens - emptyCost;
  if (contentTokenBudget < 24) return undefined;

  // If the item has known exact tokens (or an observed byteScale < 1) smaller than UTF-8 bytes, allow proportionally more bytes.
  let byteBudget =
    byteScale > 0 && byteScale < 1
      ? Math.floor(contentTokenBudget / byteScale)
      : contentTokenBudget;
  if (
    exact &&
    contentSource === item.content &&
    item.exactTokens !== undefined &&
    item.contentHash !== undefined &&
    item.contentHash === hashContent(item.content) &&
    item.exactTokens > 0
  ) {
    const rawBytes = utf8ByteLength(item.content);
    if (rawBytes > item.exactTokens) {
      byteBudget = Math.floor(contentTokenBudget * (rawBytes / item.exactTokens));
    }
  }

  const lines = contentSource.split('\n');
  let selectedText = '';

  if (lines.length <= 1) {
    selectedText =
      item.kind === 'terminal'
        ? sliceUtf8Suffix(contentSource, byteBudget)
        : sliceUtf8Prefix(contentSource, byteBudget);
  } else if (item.kind === 'terminal') {
    const kept: string[] = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line === undefined) continue;
      const lineBytes = utf8ByteLength(line) + (kept.length > 0 ? 1 : 0);
      if (used + lineBytes > byteBudget) break;
      kept.unshift(line);
      used += lineBytes;
    }
    if (kept.length === 0) {
      const last = lines[lines.length - 1] ?? '';
      selectedText = sliceUtf8Suffix(last, byteBudget);
    } else {
      selectedText = kept.join('\n');
    }
  } else if (item.kind === 'excerpt') {
    // Preserve cursor-centered middle lines before outer edges.
    const mid = Math.floor(lines.length / 2);
    let left = mid;
    let right = mid;
    const midLine = lines[mid] ?? '';
    let used = utf8ByteLength(midLine);
    if (used <= byteBudget) {
      let stepLeft = true;
      while (left > 0 || right < lines.length - 1) {
        let grew = false;
        if (stepLeft && left > 0) {
          const candidate = lines[left - 1] ?? '';
          const add = utf8ByteLength(candidate) + 1;
          if (used + add <= byteBudget) {
            left -= 1;
            used += add;
            grew = true;
          }
        } else if (!stepLeft && right < lines.length - 1) {
          const candidate = lines[right + 1] ?? '';
          const add = utf8ByteLength(candidate) + 1;
          if (used + add <= byteBudget) {
            right += 1;
            used += add;
            grew = true;
          }
        }
        if (!grew) {
          // Try the other side once before stopping.
          if (stepLeft && right < lines.length - 1) {
            const candidate = lines[right + 1] ?? '';
            const add = utf8ByteLength(candidate) + 1;
            if (used + add <= byteBudget) {
              right += 1;
              used += add;
              grew = true;
            }
          } else if (!stepLeft && left > 0) {
            const candidate = lines[left - 1] ?? '';
            const add = utf8ByteLength(candidate) + 1;
            if (used + add <= byteBudget) {
              left -= 1;
              used += add;
              grew = true;
            }
          }
        }
        if (!grew) break;
        stepLeft = !stepLeft;
      }
      selectedText = lines.slice(left, right + 1).join('\n');
    } else {
      selectedText = sliceUtf8Prefix(midLine, byteBudget);
    }
  } else {
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      const lineBytes = utf8ByteLength(line) + (kept.length > 0 ? 1 : 0);
      if (used + lineBytes > byteBudget) break;
      kept.push(line);
      used += lineBytes;
    }
    if (kept.length === 0) {
      selectedText = sliceUtf8Prefix(lines[0] ?? '', byteBudget);
    } else {
      selectedText = kept.join('\n');
    }
  }

  if (!selectedText) return undefined;
  const includedContent = `${selectedText}${TRUNCATION_MARKER}`;
  const cost = measureItemBlock(item, includedContent, exact, cache, byteScale);
  if (cost > availableTokens) {
    // Fallback if wrapper formatting pushed slightly over budget.
    const trimmed = sliceUtf8Prefix(
      selectedText,
      Math.max(16, byteBudget - (cost - availableTokens)),
    );
    if (!trimmed) return undefined;
    const retryContent = `${trimmed}${TRUNCATION_MARKER}`;
    const retryCost = measureItemBlock(item, retryContent, exact, cache, byteScale);
    if (retryCost > availableTokens) return undefined;
    return { includedContent: retryContent, cost: retryCost };
  }
  return { includedContent, cost };
}

interface HistoryUnit {
  readonly turns: readonly HistoryTurn[];
  readonly tokens: number;
}

function groupHistoryUnits(
  history: readonly HistoryTurn[],
  exact: boolean,
  cache: TokenCountCache,
  byteScale = 1,
): HistoryUnit[] {
  const units: HistoryUnit[] = [];
  let i = 0;
  // Always start kept history on a user turn.
  while (i < history.length && history[i]?.role === 'assistant') {
    i += 1;
  }
  while (i < history.length) {
    const first = history[i];
    if (!first) break;
    const next = history[i + 1];
    if (first.role === 'user' && next?.role === 'assistant') {
      const tokens =
        measureText(first.content, exact, cache, byteScale).tokens +
        MESSAGE_FRAMING_TOKENS +
        measureText(next.content, exact, cache, byteScale).tokens +
        MESSAGE_FRAMING_TOKENS;
      units.push({ turns: [first, next], tokens });
      i += 2;
    } else {
      const tokens =
        measureText(first.content, exact, cache, byteScale).tokens + MESSAGE_FRAMING_TOKENS;
      units.push({ turns: [first], tokens });
      i += 1;
    }
  }
  return units;
}

interface IndexedItem {
  readonly item: ContextItem;
  readonly index: number;
}

function compareByPackingPriority(a: IndexedItem, b: IndexedItem): number {
  const pinDiff = (b.item.pinned ? 1 : 0) - (a.item.pinned ? 1 : 0);
  if (pinDiff !== 0) return pinDiff;
  const priorityDiff = b.item.priority - a.item.priority;
  if (priorityDiff !== 0) return priorityDiff;
  return a.index - b.index;
}

interface SyncPackState {
  readonly totalWindow: number;
  readonly inputBudget: number;
  readonly reservedOutput: number;
  readonly systemTokens: number;
  readonly promptTokens: number;
  readonly fixedTokens: number;
  readonly included: PackedItem[];
  readonly dropped: DroppedContextItem[];
  readonly keptUnits: HistoryUnit[];
  readonly historyTrimmed: boolean;
  readonly contextTokens: number;
  readonly historyTokens: number;
  readonly overflow: boolean;
}

function packTiersSync(
  input: Omit<PackerInput, 'tokenCounter'>,
  cache: TokenCountCache,
  byteScale = 1,
  fixedTokensOverride?: { readonly systemTokens: number; readonly promptTokens: number },
): SyncPackState {
  const { totalWindow, reservedOutput, inputBudget } = computeBudgetWindow(
    input.deviceContext,
    input.limits,
    input.reserveHeadroomTokens,
  );
  const exact = input.deviceContext.exact;
  const systemTokens =
    fixedTokensOverride?.systemTokens ??
    measureText(input.systemPrompt, exact, cache, byteScale).tokens;
  const promptTokens =
    fixedTokensOverride?.promptTokens ??
    measureText(input.userPrompt, exact, cache, byteScale).tokens;
  const fixedTokens = systemTokens + promptTokens + FIXED_PROMPT_FRAMING_TOKENS;

  const dropped: DroppedContextItem[] = [];
  const tier1: IndexedItem[] = [];
  const autoTail: IndexedItem[] = [];

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    if (!item) continue;
    if (!item.enabled || item.lazy === true) {
      dropped.push({ item, reason: 'disabled' });
    } else if (item.pinned || item.priority >= 800) {
      tier1.push({ item, index: i });
    } else {
      autoTail.push({ item, index: i });
    }
  }

  if (fixedTokens > inputBudget) {
    for (const entry of [...tier1, ...autoTail]) {
      dropped.push({ item: entry.item, reason: 'budget' });
    }
    return {
      totalWindow,
      inputBudget,
      reservedOutput,
      systemTokens,
      promptTokens,
      fixedTokens,
      included: [],
      dropped,
      keptUnits: [],
      historyTrimmed: input.history.length > 0,
      contextTokens: 0,
      historyTokens: 0,
      overflow: true,
    };
  }

  tier1.sort(compareByPackingPriority);
  autoTail.sort(compareByPackingPriority);

  const maxContextCapacity = inputBudget - fixedTokens;
  let remaining = maxContextCapacity;
  const included: PackedItem[] = [];
  let contextTokens = 0;

  const packItem = (entry: IndexedItem, budget: number): number => {
    const { item } = entry;
    const fullCost = measureItemBlock(item, item.content, exact, cache, byteScale);
    if (fullCost <= budget) {
      included.push({
        item,
        allocatedTokens: fullCost,
        truncated: false,
        includedContent: item.content,
      });
      contextTokens += fullCost;
      return fullCost;
    }
    if (item.truncatable && budget >= MIN_TRUNCATED_TOKENS) {
      const truncated = truncateContentToBudget(
        item,
        item.content,
        budget,
        exact,
        cache,
        byteScale,
      );
      if (truncated) {
        included.push({
          item,
          allocatedTokens: truncated.cost,
          truncated: true,
          includedContent: truncated.includedContent,
        });
        contextTokens += truncated.cost;
        return truncated.cost;
      }
    }
    dropped.push({
      item,
      reason: !item.truncatable && fullCost > maxContextCapacity ? 'oversized' : 'budget',
    });
    return 0;
  };

  // Tier 1: pinned, workflow-required, and high-priority items.
  for (const entry of tier1) {
    remaining -= packItem(entry, remaining);
  }

  // Tier 2: history vs autoTail with 100% / leftover reclaim invariant.
  const remainingAfterTier1 = remaining;
  const units = groupHistoryUnits(input.history, exact, cache, byteScale);
  const hadLeadingOrphan =
    input.history.length > 0 &&
    units.reduce((sum, u) => sum + u.turns.length, 0) < input.history.length;
  const minAutoShare = Math.min(1, Math.max(0, input.minAutoContextShare ?? 0.4));
  const historyCap =
    autoTail.length > 0
      ? Math.floor(remainingAfterTier1 * (1 - minAutoShare))
      : remainingAfterTier1;

  let keptStart = units.length;
  let historyTokens = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i];
    if (!unit) continue;
    if (historyTokens + unit.tokens > historyCap) break;
    historyTokens += unit.tokens;
    keptStart = i;
  }

  let remForAuto = remainingAfterTier1 - historyTokens;
  for (const entry of autoTail) {
    remForAuto -= packItem(entry, remForAuto);
  }

  // Reclaim any leftover capacity for older complete exchanges.
  let leftover = remForAuto;
  while (keptStart > 0) {
    const prev = units[keptStart - 1];
    if (!prev || prev.tokens > leftover) break;
    keptStart -= 1;
    historyTokens += prev.tokens;
    leftover -= prev.tokens;
  }

  const keptUnits = units.slice(keptStart);
  const historyTrimmed = keptStart > 0 || hadLeadingOrphan;

  return {
    totalWindow,
    inputBudget,
    reservedOutput,
    systemTokens,
    promptTokens,
    fixedTokens,
    included,
    dropped,
    keptUnits,
    historyTrimmed,
    contextTokens,
    historyTokens,
    overflow: false,
  };
}

function finalizeState(state: SyncPackState, exact: boolean): PackedContext {
  const history = state.keptUnits.flatMap((u) => u.turns);
  const formattedContext = formatContextItems(state.included);
  const usedInputTokens = state.overflow
    ? state.fixedTokens
    : state.fixedTokens + state.historyTokens + state.contextTokens;
  return {
    included: state.included,
    dropped: state.dropped,
    history,
    historyTrimmed: state.historyTrimmed,
    formattedContext,
    budget: {
      totalWindow: state.totalWindow,
      inputBudget: state.inputBudget,
      reservedOutput: state.reservedOutput,
      systemTokens: state.systemTokens,
      promptTokens: state.promptTokens,
      historyTokens: state.historyTokens,
      contextTokens: state.contextTokens,
      usedInputTokens,
      remainingInputTokens: Math.max(0, state.inputBudget - usedInputTokens),
      exact,
      overflow: state.overflow,
    },
  };
}

/**
 * Synchronous conservative packing/estimation for live UI budget updates while
 * typing (never invokes `tokenCounter`).
 */
export function packContextSync(
  input: Omit<PackerInput, 'tokenCounter'>,
  cache: TokenCountCache = countCache,
): PackedContext {
  const state = packTiersSync(input, cache);
  return finalizeState(state, false);
}

/** Synchronous conservative budget breakdown for UI progress indicators. */
export function estimateBudget(
  input: Omit<PackerInput, 'tokenCounter'>,
  cache: TokenCountCache = countCache,
): BudgetBreakdown {
  return packContextSync(input, cache).budget;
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

/**
 * Pack context items and conversation history into the model's input budget.
 * Uses synchronous UTF-8 estimates (plus cached exact counts) for Tiers 0–2,
 * and calls `tokenCounter` at most once in Tier 3 when `deviceContext.exact`
 * is true and estimated input exceeds 70% of `inputBudget`.
 */
export async function packContext(
  input: PackerInput,
  cache: TokenCountCache = countCache,
): Promise<PackedContext> {
  let state = packTiersSync(input, cache);
  const { deviceContext, tokenCounter } = input;

  if (!deviceContext.exact || !tokenCounter) {
    return finalizeState(state, false);
  }

  let countedOnce = false;
  if (state.overflow) {
    const fixedText = buildAssembledPayload(input.systemPrompt, [], '', input.userPrompt);
    let actualFixed = cache.get(fixedText);
    if (actualFixed === undefined) {
      actualFixed = await tokenCounter(fixedText);
      cache.set(fixedText, actualFixed);
      countedOnce = true;
    }
    if (actualFixed + FIXED_PROMPT_FRAMING_TOKENS > state.inputBudget) {
      return {
        included: [],
        dropped: state.dropped,
        history: [],
        historyTrimmed: state.historyTrimmed,
        formattedContext: '',
        budget: {
          totalWindow: state.totalWindow,
          inputBudget: state.inputBudget,
          reservedOutput: state.reservedOutput,
          systemTokens: state.systemTokens,
          promptTokens: state.promptTokens,
          historyTokens: 0,
          contextTokens: 0,
          usedInputTokens: actualFixed + FIXED_PROMPT_FRAMING_TOKENS,
          remainingInputTokens: 0,
          exact: true,
          overflow: true,
        },
      };
    }

    // Conservative UTF-8 bytes overflowed Tier 0, but exact count fits: repack remaining items/history
    // using the observed fixed-prompt ratio without issuing a second tokenCounter call.
    const rawSystemBytes = utf8ByteLength(input.systemPrompt);
    const rawPromptBytes = utf8ByteLength(input.userPrompt);
    const rawFixedBytes = rawSystemBytes + rawPromptBytes;
    const observedRatio = rawFixedBytes > 0 ? Math.min(1, actualFixed / rawFixedBytes) : 1;
    const scaledSystem =
      rawFixedBytes > 0 ? Math.round((rawSystemBytes / rawFixedBytes) * actualFixed) : 0;
    const scaledPrompt = actualFixed - scaledSystem;
    state = packTiersSync(input, cache, observedRatio, {
      systemTokens: scaledSystem,
      promptTokens: scaledPrompt,
    });
    if (countedOnce) {
      return finalizeState(state, state.included.length === 0 && state.keptUnits.length === 0);
    }
  }

  const keptHistory = state.keptUnits.flatMap((u) => u.turns);
  const estimatedUsed = state.fixedTokens + state.historyTokens + state.contextTokens;
  const formattedBeforeTier3 = formatContextItems(state.included);
  const assembled = buildAssembledPayload(
    input.systemPrompt,
    keptHistory,
    formattedBeforeTier3,
    input.userPrompt,
  );

  const cachedTotal = cache.get(assembled);
  if (cachedTotal === undefined && (countedOnce || estimatedUsed <= state.inputBudget * 0.7)) {
    return finalizeState(state, false);
  }

  const actualTokens = cachedTotal ?? (await tokenCounter(assembled));
  if (cachedTotal === undefined) {
    cache.set(assembled, actualTokens);
  }

  if (actualTokens <= state.inputBudget) {
    return {
      included: state.included,
      dropped: state.dropped,
      history: keptHistory,
      historyTrimmed: state.historyTrimmed,
      formattedContext: formattedBeforeTier3,
      budget: {
        totalWindow: state.totalWindow,
        inputBudget: state.inputBudget,
        reservedOutput: state.reservedOutput,
        systemTokens: state.systemTokens,
        promptTokens: state.promptTokens,
        historyTokens: state.historyTokens,
        contextTokens: state.contextTokens,
        usedInputTokens: actualTokens,
        remainingInputTokens: Math.max(0, state.inputBudget - actualTokens),
        exact: true,
        overflow: false,
      },
    };
  }

  // Tier 3 single-pass proportional shrink/eviction:
  // 1) lowest-priority non-pinned items -> 2) oldest history exchanges -> 3) truncatable pinned items.
  const observedScale = actualTokens / Math.max(1, estimatedUsed);
  let currentActual = actualTokens;
  const included = [...state.included];
  const dropped = [...state.dropped];
  const keptUnits = [...state.keptUnits];
  let historyTrimmed = state.historyTrimmed;

  const shrinkOrDropIncluded = (pinnedTarget: boolean, allowDropUnshrinkablePinned: boolean) => {
    const candidateIndices: number[] = [];
    for (let i = 0; i < included.length; i++) {
      const entry = included[i];
      if (entry && entry.item.pinned === pinnedTarget) {
        candidateIndices.push(i);
      }
    }
    // Lowest priority first, breaking ties by later inclusion order.
    candidateIndices.sort((ia, ib) => {
      const a = included[ia];
      const b = included[ib];
      if (!a || !b) return 0;
      const pDiff = a.item.priority - b.item.priority;
      if (pDiff !== 0) return pDiff;
      return ib - ia;
    });

    const toRemove = new Set<number>();
    for (const idx of candidateIndices) {
      if (currentActual <= state.inputBudget) break;
      const packed = included[idx];
      if (!packed) continue;
      const itemActual = Math.max(1, Math.round(packed.allocatedTokens * observedScale));
      const neededToSave = currentActual - state.inputBudget;

      if (packed.item.truncatable && itemActual - neededToSave >= MIN_TRUNCATED_TOKENS) {
        const targetEst = Math.floor((itemActual - neededToSave) / observedScale);
        const baseContent =
          packed.truncated && packed.includedContent.endsWith(TRUNCATION_MARKER)
            ? packed.includedContent.slice(0, -TRUNCATION_MARKER.length)
            : packed.includedContent;
        const shrunk = truncateContentToBudget(packed.item, baseContent, targetEst, true, cache);
        if (shrunk && shrunk.cost < packed.allocatedTokens) {
          const savedActual = Math.max(
            1,
            Math.round((packed.allocatedTokens - shrunk.cost) * observedScale),
          );
          included[idx] = {
            item: packed.item,
            allocatedTokens: shrunk.cost,
            truncated: true,
            includedContent: shrunk.includedContent,
          };
          currentActual -= savedActual;
          continue;
        }
      }

      if (!pinnedTarget || allowDropUnshrinkablePinned) {
        toRemove.add(idx);
        dropped.push({ item: packed.item, reason: 'budget' });
        currentActual -= itemActual;
      }
    }

    if (toRemove.size > 0) {
      const remainingItems = included.filter((_, idx) => !toRemove.has(idx));
      included.length = 0;
      included.push(...remainingItems);
    }
  };

  // Step 1: non-pinned auto/workflow items.
  shrinkOrDropIncluded(false, true);

  // Step 2: oldest kept history exchanges.
  while (currentActual > state.inputBudget && keptUnits.length > 0) {
    const oldest = keptUnits.shift();
    if (!oldest) break;
    historyTrimmed = true;
    currentActual -= Math.max(1, Math.round(oldest.tokens * observedScale));
  }

  // Step 3: truncatable pinned items (and if still overflowing, drop remaining pinned).
  if (currentActual > state.inputBudget) {
    shrinkOrDropIncluded(true, false);
  }
  if (currentActual > state.inputBudget) {
    shrinkOrDropIncluded(true, true);
  }

  const finalHistory = keptUnits.flatMap((u) => u.turns);
  const formattedContext = formatContextItems(included);
  const scaledContext = included.reduce(
    (sum, p) => sum + Math.round(p.allocatedTokens * observedScale),
    0,
  );
  const scaledHistory = keptUnits.reduce((sum, u) => sum + Math.round(u.tokens * observedScale), 0);
  const finalUsed = Math.max(0, currentActual);
  const overflow =
    finalUsed > state.inputBudget && included.length === 0 && finalHistory.length === 0;

  return {
    included,
    dropped,
    history: finalHistory,
    historyTrimmed,
    formattedContext,
    budget: {
      totalWindow: state.totalWindow,
      inputBudget: state.inputBudget,
      reservedOutput: state.reservedOutput,
      systemTokens: state.systemTokens,
      promptTokens: state.promptTokens,
      historyTokens: scaledHistory,
      contextTokens: scaledContext,
      usedInputTokens: finalUsed,
      remainingInputTokens: Math.max(0, state.inputBudget - finalUsed),
      exact: true,
      overflow,
    },
  };
}
