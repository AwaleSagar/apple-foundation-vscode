import { describe, expect, it } from 'vitest';
import {
  formatSymbolOutline,
  MAX_OUTLINE_LINES,
  normalizeSymbols,
  type SymbolInput,
} from './symbols';

const pos = (line: number, character = 0) => ({ line, character });
const range = (startLine: number, endLine: number) => ({
  start: pos(startLine, 0),
  end: pos(endLine, 1),
});

describe('symbols', () => {
  it('normalizes hierarchical DocumentSymbol objects structurally and marks innermost cursor symbol', () => {
    const docSymbols: SymbolInput[] = [
      {
        name: 'AccountService',
        detail: 'class',
        kind: 4, // Class
        range: range(4, 39),
        children: [
          {
            name: 'balance',
            detail: 'number',
            kind: 6, // Property
            range: range(5, 5),
            children: [],
          },
          {
            name: 'deposit',
            detail: '(amount: number)',
            kind: 5, // Method
            range: range(9, 24),
            children: [
              {
                name: 'validate',
                detail: '',
                kind: 11, // Function
                range: range(11, 16),
                children: [],
              },
            ],
          },
        ],
      },
    ];

    const normalized = normalizeSymbols(docSymbols);
    expect(
      normalized.map((s) => `${s.depth}:${s.kindLabel}:${s.name}:${s.startLine}-${s.endLine}`),
    ).toEqual([
      '0:class:AccountService:5-40',
      '1:property:balance:6-6',
      '1:method:deposit:10-25',
      '2:function:validate:12-17',
    ]);

    // Cursor on 1-based line 14 is inside AccountService -> deposit -> validate (innermost!).
    const outline = formatSymbolOutline(normalized, 14);
    expect(outline.symbolCount).toBe(4);
    expect(outline.enclosingSymbol).toBe('validate');
    expect(outline.truncated).toBe(false);
    expect(outline.text).toContain('    function validate (L12-L17) [cursor]');
    expect(outline.text).not.toContain('deposit ((amount: number)) (L10-L25) [cursor]');
  });

  it('normalizes flat SymbolInformation entries structurally without instanceof', () => {
    const infos: SymbolInput[] = [
      {
        name: 'helper',
        containerName: 'ModuleA',
        kind: 11, // Function
        location: { range: range(19, 29) },
      },
      {
        name: 'ModuleA',
        containerName: '',
        kind: 1, // Module
        location: { range: range(0, 49) },
      },
    ];

    const outline = formatSymbolOutline(infos, 25);
    expect(outline.symbolCount).toBe(2);
    expect(outline.enclosingSymbol).toBe('helper');
    expect(outline.text).toContain('module ModuleA (L1-L50)');
    expect(outline.text).toContain('  function helper (L20-L30) [cursor]');
  });

  it('caps symbol outline to MAX_OUTLINE_LINES (60) while keeping enclosing cursor symbol', () => {
    const many: SymbolInput[] = Array.from({ length: 100 }, (_, i) => ({
      name: `fn${i}`,
      kind: 11,
      range: range(i * 3, i * 3 + 2),
      children: [],
    }));

    // Cursor on symbol #85 (0-based line 255 -> 1-based line 256).
    const outline = formatSymbolOutline(many, 256);
    const lines = outline.text.split('\n');
    expect(lines.length).toBeLessThanOrEqual(MAX_OUTLINE_LINES);
    expect(outline.truncated).toBe(true);
    expect(outline.enclosingSymbol).toBe('fn85');
    expect(outline.text).toContain('function fn85');
    expect(outline.text).toContain('[cursor]');
    expect(outline.text).toContain('more symbols omitted');
  });
});
