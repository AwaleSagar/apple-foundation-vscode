export const MAX_TERMINAL_BYTES = 8 * 1024;
export const MAX_TERMINAL_LINES = 120;
export const MAX_TRACKED_TERMINALS = 8;

export interface TerminalExecutionStartInfo {
  readonly name: string;
  readonly commandLine: string;
  readonly cwd?: string | undefined;
}

export interface TerminalExecutionSnapshot {
  readonly terminalId: string;
  readonly terminalName: string;
  readonly commandLine: string;
  readonly cwd?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly running: boolean;
  readonly output: string;
  readonly truncated: boolean;
  readonly updatedAt: number;
}

function applyCarriageReturnLine(rawLine: string): string {
  // Handle `\r` overwrites and ANSI erase-in-line (`\x1b[K`) before stripping remaining CSI.
  const chars: string[] = [];
  let col = 0;
  let i = 0;

  while (i < rawLine.length) {
    const ch = rawLine[i];
    if (ch === undefined) break;

    if (ch === '\r') {
      col = 0;
      i += 1;
      continue;
    }

    if (ch === '\x1b') {
      const next = rawLine[i + 1];
      // CSI sequence: ESC [ ... final-byte (0x40-0x7E)
      if (next === '[') {
        let j = i + 2;
        while (j < rawLine.length) {
          const code = rawLine.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) {
            const param = rawLine.slice(i + 2, j);
            const final = rawLine[j];
            if (final === 'K') {
              if (param === '' || param === '0') {
                chars.length = col;
              } else if (param === '2') {
                chars.length = 0;
                col = 0;
              } else if (param === '1') {
                for (let k = 0; k < Math.min(col, chars.length); k++) {
                  chars[k] = ' ';
                }
              }
            }
            j += 1;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }

      // OSC sequence: ESC ] ... (BEL or ST `ESC \`)
      if (next === ']') {
        let j = i + 2;
        while (j < rawLine.length) {
          if (rawLine[j] === '\x07') {
            j += 1;
            break;
          }
          if (rawLine[j] === '\x1b' && rawLine[j + 1] === '\\') {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }

      // DCS / SOS / PM / APC: ESC P|X|^|_ ... ST (`ESC \`)
      if (next === 'P' || next === 'X' || next === '^' || next === '_') {
        let j = i + 2;
        while (j < rawLine.length) {
          if (rawLine[j] === '\x1b' && rawLine[j + 1] === '\\') {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }

      // Character set / 2-byte ESC sequence.
      i += next !== undefined ? 2 : 1;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (ch === '\b') {
      if (col > 0) col -= 1;
      i += 1;
      continue;
    }
    if (ch !== '\t' && (code < 0x20 || code === 0x7f)) {
      i += 1;
      continue;
    }

    chars[col] = ch;
    col += 1;
    i += 1;
  }

  for (let k = 0; k < chars.length; k++) {
    if (chars[k] === undefined) chars[k] = ' ';
  }
  return chars.join('').replace(/[ \t]+$/, '');
}

/**
 * Strip ANSI/VT/OSC escape sequences and normalize `\r` line overwrites so
 * terminal output is plain UTF-8 text.
 */
export function stripAnsiSequences(raw: string): string {
  if (!raw) return '';
  const normalizedNewlines = raw.replace(/\r\n/g, '\n');
  // Pre-strip multi-line OSC sequences before splitting on `\n` so stray newlines inside OSC don't leak.
  const withoutOsc = normalizedNewlines.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI OSC sequence delimiters require ESC and BEL
    /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g,
    '',
  );
  return withoutOsc
    .split('\n')
    .map((line) => applyCarriageReturnLine(line))
    .join('\n');
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let start = buf.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (`10xxxxxx`) to avoid invalid leading bytes.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

interface BufferEntry {
  terminalId: string;
  terminalName: string;
  commandLine: string;
  cwd?: string | undefined;
  exitCode?: number | undefined;
  running: boolean;
  lines: string[];
  truncated: boolean;
  updatedAt: number;
  activitySeq: number;
}

/**
 * Bounded per-terminal ring buffer (`8 KiB` / `120` tail lines per terminal,
 * max `8` LRU-evicted terminals).
 */
export class TerminalRingBuffer {
  private readonly entries = new Map<string, BufferEntry>();
  private nextActivitySeq = 1;

  constructor(
    private readonly maxBytes = MAX_TERMINAL_BYTES,
    private readonly maxLines = MAX_TERMINAL_LINES,
    private readonly maxTerminals = MAX_TRACKED_TERMINALS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get size(): number {
    return this.entries.size;
  }

  startExecution(terminalId: string, info: TerminalExecutionStartInfo): void {
    this.entries.delete(terminalId);
    while (this.entries.size >= this.maxTerminals) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(terminalId, {
      terminalId,
      terminalName: info.name,
      commandLine: info.commandLine,
      ...(info.cwd !== undefined ? { cwd: info.cwd } : {}),
      running: true,
      lines: [],
      truncated: false,
      updatedAt: this.now(),
      activitySeq: this.nextActivitySeq++,
    });
  }

  appendOutput(terminalId: string, rawChunk: string): void {
    const entry = this.entries.get(terminalId);
    if (!entry || !rawChunk) return;

    // Refresh LRU position and activity sequence.
    this.entries.delete(terminalId);
    this.entries.set(terminalId, entry);
    entry.updatedAt = this.now();
    entry.activitySeq = this.nextActivitySeq++;

    const cleaned = stripAnsiSequences(rawChunk);
    if (!cleaned) return;

    const incoming = cleaned.split('\n');
    if (entry.lines.length === 0) {
      entry.lines.push(...incoming);
    } else {
      const lastIdx = entry.lines.length - 1;
      const last = entry.lines[lastIdx] ?? '';
      entry.lines[lastIdx] = last + (incoming[0] ?? '');
      for (let i = 1; i < incoming.length; i++) {
        const line = incoming[i];
        if (line !== undefined) entry.lines.push(line);
      }
    }

    this.enforceBounds(entry);
  }

  finishExecution(
    terminalId: string,
    exitCode?: number | undefined,
    commandLine?: string | undefined,
  ): void {
    const entry = this.entries.get(terminalId);
    if (!entry) return;
    this.entries.delete(terminalId);
    this.entries.set(terminalId, entry);
    entry.running = false;
    entry.exitCode = exitCode;
    if (commandLine !== undefined && commandLine.trim() !== '') {
      entry.commandLine = commandLine;
    }
    entry.updatedAt = this.now();
    entry.activitySeq = this.nextActivitySeq++;
  }

  get(terminalId: string): TerminalExecutionSnapshot | undefined {
    const entry = this.entries.get(terminalId);
    if (!entry) return undefined;
    // Touch LRU eviction order without altering activity sequence.
    this.entries.delete(terminalId);
    this.entries.set(terminalId, entry);
    return this.toSnapshot(entry);
  }

  getLatest(): TerminalExecutionSnapshot | undefined {
    let latest: BufferEntry | undefined;
    for (const entry of this.entries.values()) {
      if (!latest || entry.activitySeq > latest.activitySeq) {
        latest = entry;
      }
    }
    return latest ? this.toSnapshot(latest) : undefined;
  }

  remove(terminalId: string): boolean {
    return this.entries.delete(terminalId);
  }

  clear(): void {
    this.entries.clear();
  }

  private enforceBounds(entry: BufferEntry): void {
    if (entry.lines.length > this.maxLines) {
      entry.lines = entry.lines.slice(entry.lines.length - this.maxLines);
      entry.truncated = true;
    }

    let joined = entry.lines.join('\n');
    if (Buffer.byteLength(joined, 'utf8') <= this.maxBytes) return;

    entry.truncated = true;
    while (entry.lines.length > 1 && Buffer.byteLength(joined, 'utf8') > this.maxBytes) {
      entry.lines.shift();
      joined = entry.lines.join('\n');
    }

    if (Buffer.byteLength(joined, 'utf8') > this.maxBytes) {
      const tail = sliceUtf8Tail(joined, this.maxBytes);
      entry.lines = [tail];
    }
  }

  private toSnapshot(entry: BufferEntry): TerminalExecutionSnapshot {
    const output = entry.lines.join('\n').trimEnd();
    return {
      terminalId: entry.terminalId,
      terminalName: entry.terminalName,
      commandLine: entry.commandLine,
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
      running: entry.running,
      output,
      truncated: entry.truncated,
      updatedAt: entry.updatedAt,
    };
  }
}
