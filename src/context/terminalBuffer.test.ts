import { describe, expect, it } from 'vitest';
import {
  MAX_TERMINAL_BYTES,
  MAX_TERMINAL_LINES,
  MAX_TRACKED_TERMINALS,
  stripAnsiSequences,
  TerminalRingBuffer,
} from './terminalBuffer';

describe('stripAnsiSequences', () => {
  it('strips CSI colors, OSC titles/hyperlinks, and normalizes \\r overwrites', () => {
    const raw =
      '\x1b]0;build\x07\x1b[32mPASS\x1b[0m \x1b]8;;https://example.com\x1b\\test.ts\x1b]8;;\x1b\\\r\n' +
      'progress 10%\rprogress 50%\rprogress 100%\r\n' +
      'long noisy text\r\x1b[2Kclean line\n';

    expect(stripAnsiSequences(raw)).toBe('PASS test.ts\nprogress 100%\nclean line\n');
  });
});

describe('TerminalRingBuffer', () => {
  it('caps output to 120 tail lines and 8 KiB per terminal', () => {
    const buffer = new TerminalRingBuffer();
    buffer.startExecution('t1', { name: 'zsh', commandLine: 'pnpm test' });

    const manyLines = Array.from({ length: 160 }, (_, i) => `line-${i}`).join('\n');
    buffer.appendOutput('t1', manyLines);
    const afterLines = buffer.get('t1');
    expect(afterLines?.truncated).toBe(true);
    const lineCount = afterLines?.output.split('\n').length ?? 0;
    expect(lineCount).toBeLessThanOrEqual(MAX_TERMINAL_LINES);
    expect(afterLines?.output).toContain('line-159');
    expect(afterLines?.output).not.toContain('line-0\n');

    // Now push > 8 KiB on a few long lines.
    buffer.startExecution('t2', { name: 'zsh', commandLine: 'cat big.log' });
    for (let i = 0; i < 20; i++) {
      buffer.appendOutput('t2', `entry-${i}-${'é'.repeat(400)}\n`);
    }
    buffer.finishExecution('t2', 1);
    const bigSnap = buffer.get('t2');
    expect(bigSnap?.truncated).toBe(true);
    expect(bigSnap?.exitCode).toBe(1);
    expect(bigSnap?.running).toBe(false);
    expect(Buffer.byteLength(bigSnap?.output ?? '', 'utf8')).toBeLessThanOrEqual(
      MAX_TERMINAL_BYTES,
    );
    expect(bigSnap?.output).toContain('entry-19-');
  });

  it('evicts least-recently-used terminals past MAX_TRACKED_TERMINALS (8)', () => {
    const buffer = new TerminalRingBuffer();
    for (let i = 0; i < MAX_TRACKED_TERMINALS; i++) {
      buffer.startExecution(`t${i}`, { name: `term-${i}`, commandLine: `cmd-${i}` });
      buffer.appendOutput(`t${i}`, `out-${i}`);
    }
    expect(buffer.size).toBe(MAX_TRACKED_TERMINALS);

    // Touch t0 so t1 becomes the oldest LRU entry.
    expect(buffer.get('t0')?.output).toBe('out-0');
    buffer.startExecution('t8', { name: 'term-8', commandLine: 'cmd-8' });
    expect(buffer.size).toBe(MAX_TRACKED_TERMINALS);
    expect(buffer.get('t0')).toBeDefined();
    expect(buffer.get('t1')).toBeUndefined();
    expect(buffer.getLatest()?.terminalId).toBe('t8');

    expect(buffer.remove('t8')).toBe(true);
    expect(buffer.size).toBe(MAX_TRACKED_TERMINALS - 1);
    buffer.clear();
    expect(buffer.size).toBe(0);
  });
});
