export const MAX_OUTLINE_LINES = 60;

export interface PositionLike {
  readonly line: number;
  readonly character: number;
}

export interface RangeLike {
  readonly start: PositionLike;
  readonly end: PositionLike;
}

export interface LocationLike {
  readonly range: RangeLike;
}

export interface DocumentSymbolLike {
  readonly name: string;
  readonly detail?: string | undefined;
  readonly kind: number;
  readonly range: RangeLike;
  readonly children: readonly DocumentSymbolLike[];
}

export interface SymbolInformationLike {
  readonly name: string;
  readonly containerName?: string | undefined;
  readonly kind: number;
  readonly location: LocationLike;
}

export type SymbolInput = DocumentSymbolLike | SymbolInformationLike;

export interface NormalizedSymbol {
  readonly name: string;
  readonly kind: number;
  readonly kindLabel: string;
  readonly detail?: string | undefined;
  readonly containerName?: string | undefined;
  /** 1-based inclusive start line. */
  readonly startLine: number;
  /** 1-based inclusive end line. */
  readonly endLine: number;
  readonly depth: number;
}

export interface FormattedSymbolOutline {
  readonly text: string;
  readonly symbolCount: number;
  readonly enclosingSymbol?: string | undefined;
  readonly truncated: boolean;
}

const SYMBOL_KIND_LABELS: readonly string[] = [
  'file',
  'module',
  'namespace',
  'package',
  'class',
  'method',
  'property',
  'field',
  'constructor',
  'enum',
  'interface',
  'function',
  'variable',
  'constant',
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'key',
  'null',
  'enumMember',
  'struct',
  'event',
  'operator',
  'typeParameter',
];

function symbolKindLabel(kind: number): string {
  return SYMBOL_KIND_LABELS[kind] ?? 'symbol';
}

function isDocumentSymbol(sym: SymbolInput): sym is DocumentSymbolLike {
  return 'children' in sym && Array.isArray(sym.children) && 'range' in sym;
}

function toOneBasedRange(range: RangeLike): { startLine: number; endLine: number } {
  const startLine = Math.max(1, Math.floor(range.start.line) + 1);
  const endLine = Math.max(startLine, Math.floor(range.end.line) + 1);
  return { startLine, endLine };
}

function sortDocumentSymbols(symbols: readonly DocumentSymbolLike[]): DocumentSymbolLike[] {
  return [...symbols].sort((a, b) => {
    const lineDiff = a.range.start.line - b.range.start.line;
    if (lineDiff !== 0) return lineDiff;
    return b.range.end.line - a.range.end.line;
  });
}

function flattenDocumentSymbols(
  symbols: readonly DocumentSymbolLike[],
  depth: number,
  out: NormalizedSymbol[],
): void {
  for (const sym of sortDocumentSymbols(symbols)) {
    const { startLine, endLine } = toOneBasedRange(sym.range);
    const detail = sym.detail?.trim();
    out.push({
      name: sym.name,
      kind: sym.kind,
      kindLabel: symbolKindLabel(sym.kind),
      ...(detail ? { detail } : {}),
      startLine,
      endLine,
      depth,
    });
    if (sym.children.length > 0) {
      flattenDocumentSymbols(sym.children, depth + 1, out);
    }
  }
}

/**
 * Normalize either hierarchical `DocumentSymbol[]` or flat `SymbolInformation[]`
 * into a sorted flat list using structural checks (no `instanceof`).
 */
export function normalizeSymbols(symbols: readonly SymbolInput[] | undefined): NormalizedSymbol[] {
  if (!symbols || symbols.length === 0) return [];

  const docSymbols: DocumentSymbolLike[] = [];
  const flatInfos: SymbolInformationLike[] = [];

  for (const sym of symbols) {
    if (isDocumentSymbol(sym)) {
      docSymbols.push(sym);
    } else if ('location' in sym && sym.location?.range) {
      flatInfos.push(sym);
    }
  }

  const normalized: NormalizedSymbol[] = [];
  if (docSymbols.length > 0) {
    flattenDocumentSymbols(docSymbols, 0, normalized);
  }

  if (flatInfos.length > 0) {
    const sorted = [...flatInfos].sort((a, b) => {
      const startDiff = a.location.range.start.line - b.location.range.start.line;
      if (startDiff !== 0) return startDiff;
      return b.location.range.end.line - a.location.range.end.line;
    });
    const rangesByName = new Map<string, { startLine: number; endLine: number }[]>();
    for (const info of sorted) {
      const span = toOneBasedRange(info.location.range);
      const list = rangesByName.get(info.name) ?? [];
      list.push(span);
      rangesByName.set(info.name, list);
    }
    for (const info of sorted) {
      const { startLine, endLine } = toOneBasedRange(info.location.range);
      const container = info.containerName?.trim();
      let depth = 0;
      if (container) {
        const containerSpans = rangesByName.get(container);
        const enclosingParent = containerSpans?.some(
          (parent) => parent.startLine <= startLine && endLine <= parent.endLine,
        );
        depth = enclosingParent || container.length > 0 ? 1 : 0;
      }
      normalized.push({
        name: info.name,
        kind: info.kind,
        kindLabel: symbolKindLabel(info.kind),
        ...(container ? { containerName: container } : {}),
        startLine,
        endLine,
        depth,
      });
    }
  }

  if (docSymbols.length > 0 && flatInfos.length > 0) {
    normalized.sort((a, b) => {
      const lineDiff = a.startLine - b.startLine;
      if (lineDiff !== 0) return lineDiff;
      return b.endLine - a.endLine;
    });
  }

  return normalized;
}

/** Find the index of the innermost symbol enclosing a 1-based `cursorLine`. */
export function findEnclosingSymbolIndex(
  symbols: readonly NormalizedSymbol[],
  cursorLine: number | undefined,
): number {
  if (cursorLine === undefined || cursorLine < 1) return -1;
  let bestIdx = -1;
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestDepth = -1;

  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    if (!sym) continue;
    if (sym.startLine <= cursorLine && cursorLine <= sym.endLine) {
      const span = sym.endLine - sym.startLine;
      if (span < bestSpan || (span === bestSpan && sym.depth >= bestDepth)) {
        bestIdx = i;
        bestSpan = span;
        bestDepth = sym.depth;
      }
    }
  }
  return bestIdx;
}

function formatSymbolLine(sym: NormalizedSymbol, isEnclosing: boolean): string {
  const indent = '  '.repeat(Math.min(sym.depth, 6));
  const rangeText =
    sym.startLine === sym.endLine ? `L${sym.startLine}` : `L${sym.startLine}-L${sym.endLine}`;
  const detailSuffix = sym.detail ? ` (${sym.detail})` : '';
  const marker = isEnclosing ? ' [cursor]' : '';
  return `${indent}${sym.kindLabel} ${sym.name}${detailSuffix} (${rangeText})${marker}`;
}

/**
 * Format normalized symbols into a compact outline capped at `maxLines` (default 60),
 * marking the innermost enclosing symbol at 1-based `cursorLine`.
 */
export function formatSymbolOutline(
  symbols: readonly SymbolInput[] | readonly NormalizedSymbol[] | undefined,
  cursorLine?: number,
  maxLines = MAX_OUTLINE_LINES,
): FormattedSymbolOutline {
  if (!symbols || symbols.length === 0 || maxLines <= 0) {
    return { text: '', symbolCount: 0, truncated: false };
  }

  const first = symbols[0];
  const normalized: readonly NormalizedSymbol[] =
    first && 'kindLabel' in first && 'startLine' in first
      ? (symbols as readonly NormalizedSymbol[])
      : normalizeSymbols(symbols as readonly SymbolInput[]);

  if (normalized.length === 0) {
    return { text: '', symbolCount: 0, truncated: false };
  }

  const enclosingIdx = findEnclosingSymbolIndex(normalized, cursorLine);
  const enclosingSymbol = enclosingIdx >= 0 ? normalized[enclosingIdx]?.name : undefined;

  if (normalized.length <= maxLines) {
    const lines = normalized.map((sym, idx) => formatSymbolLine(sym, idx === enclosingIdx));
    return {
      text: lines.join('\n'),
      symbolCount: normalized.length,
      ...(enclosingSymbol !== undefined ? { enclosingSymbol } : {}),
      truncated: false,
    };
  }

  if (maxLines === 1) {
    const targetIdx = enclosingIdx >= 0 ? enclosingIdx : 0;
    const sym = normalized[targetIdx];
    return {
      text: sym ? formatSymbolLine(sym, targetIdx === enclosingIdx) : '',
      symbolCount: normalized.length,
      ...(enclosingSymbol !== undefined ? { enclosingSymbol } : {}),
      truncated: true,
    };
  }

  const budget = maxLines - 1;
  let start = 0;
  if (enclosingIdx >= 0) {
    const half = Math.floor(budget / 2);
    start = Math.max(0, Math.min(normalized.length - budget, enclosingIdx - half));
  }
  const end = Math.min(normalized.length, start + budget);
  const lines: string[] = [];
  for (let i = start; i < end; i++) {
    const sym = normalized[i];
    if (sym) lines.push(formatSymbolLine(sym, i === enclosingIdx));
  }
  const omitted = normalized.length - lines.length;
  lines.push(`... (${omitted} more symbols omitted)`);

  return {
    text: lines.join('\n'),
    symbolCount: normalized.length,
    ...(enclosingSymbol !== undefined ? { enclosingSymbol } : {}),
    truncated: true,
  };
}
