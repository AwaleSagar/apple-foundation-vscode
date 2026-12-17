import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { NativeClient } from '../native/client';

let registeredHandler: vscode.ChatRequestHandler | undefined;
let registeredParticipant: vscode.ChatParticipant | undefined;
let mockActiveTextEditor: vscode.TextEditor | undefined;
let mockGitDiff: string | undefined;
let mockDiagnostics: vscode.Diagnostic[] = [];
const mockOpenDocs = new Map<string, vscode.TextDocument>();

vi.mock('vscode', async () => {
  const actual =
    await vi.importActual<typeof import('../test/mocks/vscode')>('../test/mocks/vscode');
  return {
    ...actual,
    languages: {
      ...actual.languages,
      getDiagnostics: () => mockDiagnostics,
    },
    window: {
      ...actual.window,
      get activeTextEditor() {
        return mockActiveTextEditor;
      },
    },
    workspace: {
      ...actual.workspace,
      openTextDocument: async (uri: { path: string }) => mockOpenDocs.get(uri.path),
    },
    extensions: {
      ...actual.extensions,
      getExtension: (id: string) =>
        id === 'vscode.git' && mockGitDiff !== undefined
          ? {
              isActive: true,
              exports: {
                getAPI: () => ({
                  state: 'initialized',
                  repositories: [
                    {
                      rootUri: actual.Uri.file('/workspace'),
                      state: {
                        indexChanges: [{ uri: actual.Uri.file('/workspace/a.ts') }],
                        workingTreeChanges: [],
                      },
                      diff: async () => mockGitDiff ?? '',
                    },
                  ],
                  getRepository: () => null,
                }),
              },
            }
          : undefined,
    },
    chat: {
      ...actual.chat,
      createChatParticipant: (_id: string, handler: vscode.ChatRequestHandler) => {
        registeredHandler = handler;
        const participant = {
          iconPath: undefined,
          followupProvider: undefined,
          dispose: () => undefined,
        } as unknown as vscode.ChatParticipant;
        registeredParticipant = participant;
        return participant;
      },
    },
  };
});

import {
  createMarkdownSanitizer,
  fenceCodeReply,
  registerChatParticipant,
  sanitizeParticipantMarkdown,
} from './participant';

describe('sanitizeParticipantMarkdown', () => {
  it('strips markdown images while preserving readable alt text', () => {
    expect(sanitizeParticipantMarkdown('See ![diagram](https://evil.example/pixel.png) now.')).toBe(
      'See diagram now.',
    );
    expect(sanitizeParticipantMarkdown('Track ![](https://evil.example/t.gif)!')).toBe('Track !');
    expect(sanitizeParticipantMarkdown('![logo](https://evil.example/a.png "Logo Title")')).toBe(
      'logo',
    );
  });

  it('strips inline links while preserving label text, nested formatting, and parenthesized URLs', () => {
    expect(sanitizeParticipantMarkdown('Click [here](https://evil.example/phish).')).toBe(
      'Click here.',
    );
    expect(
      sanitizeParticipantMarkdown(
        'Read [C language](https://en.wikipedia.org/wiki/C_(programming_language)) docs.',
      ),
    ).toBe('Read C language docs.');
    expect(
      sanitizeParticipantMarkdown('Run [dangerous](command:workbench.action.terminal.new) now.'),
    ).toBe('Run dangerous now.');
    expect(
      sanitizeParticipantMarkdown('Open [docs](<https://evil.example/path with spaces> "Read me")'),
    ).toBe('Open docs');
    expect(sanitizeParticipantMarkdown('See [the `run()` helper](https://evil.example).')).toBe(
      'See the `run()` helper.',
    );
    expect(
      sanitizeParticipantMarkdown(
        '[![Click me](https://evil.example/i.png)](https://evil.example)',
      ),
    ).toBe('Click me');
    expect(sanitizeParticipantMarkdown('[multi\nline](https://evil.example)')).toBe('multi\nline');
  });

  it('neutralizes URI and email autolinks without mangling generic type parameters', () => {
    expect(sanitizeParticipantMarkdown('Visit <https://evil.example/login> now.')).toBe(
      'Visit `https://evil.example/login` now.',
    );
    expect(sanitizeParticipantMarkdown('Mail <phish@evil.example> or <mailto:a@b.com>.')).toBe(
      'Mail `phish@evil.example` or `mailto:a@b.com`.',
    );
    expect(sanitizeParticipantMarkdown('Exec <command:foo.bar>')).toBe('Exec `command:foo.bar`');
    expect(sanitizeParticipantMarkdown('Use `Array<string>` or Map<K, V> when a < b.')).toBe(
      'Use `Array<string>` or Map<K, V> when a < b.',
    );
  });

  it('strips single-line, multi-line, and blockquoted reference link definitions', () => {
    const input = [
      'Click [here][1] or [there][2].',
      '',
      '[1]: https://evil.example/phish "Click"',
      '  [2]:',
      '    <https://evil.example/2>',
      '    (Title)',
      '> [3]: https://evil.example/quoted',
      '',
      '[Note]: This is a normal prose note and stays intact.',
    ].join('\n');
    expect(sanitizeParticipantMarkdown(input)).toBe(
      'Click [here][1] or [there][2].\n\n\n[Note]: This is a normal prose note and stays intact.',
    );
  });

  it('preserves fenced code blocks and inline code spans verbatim', () => {
    const input = [
      'Use `[a](https://example.com)` and `![img](https://example.com/a.png)` in Markdown.',
      '',
      '```markdown',
      '![img](https://example.com/a.png)',
      '[link](https://example.com)',
      '<https://example.com>',
      '[ref]: https://example.com',
      '```',
      '',
      '~~~md',
      '[tilde](https://example.com)',
      '~~~',
      '',
      'Outside [phish](https://evil.example).',
    ].join('\n');

    expect(sanitizeParticipantMarkdown(input)).toBe(
      [
        'Use `[a](https://example.com)` and `![img](https://example.com/a.png)` in Markdown.',
        '',
        '```markdown',
        '![img](https://example.com/a.png)',
        '[link](https://example.com)',
        '<https://example.com>',
        '[ref]: https://example.com',
        '```',
        '',
        '~~~md',
        '[tilde](https://example.com)',
        '~~~',
        '',
        'Outside phish.',
      ].join('\n'),
    );
  });

  it('does not treat unclosed backticks or invalid fence info strings as code blocks', () => {
    expect(sanitizeParticipantMarkdown('Lone ` backtick then [phish](https://evil.example)')).toBe(
      'Lone ` backtick then phish',
    );
    const fakeFence = '```js `not-a-fence\n[phish](https://evil.example)\n```';
    expect(sanitizeParticipantMarkdown(fakeFence)).not.toContain('https://evil.example');
  });

  it('preserves normal bracket indexing in prose', () => {
    expect(sanitizeParticipantMarkdown('Access items[0] and matrix[row][col].')).toBe(
      'Access items[0] and matrix[row][col].',
    );
  });
});

describe('createMarkdownSanitizer', () => {
  it('produces identical sanitized output even when streamed one character at a time', () => {
    const input = [
      'Intro with ![tracker](https://evil.example/p.gif) and [phish](https://evil.example).',
      '',
      '```ts',
      '// [keep](https://example.com)',
      '',
      'const x = 1;',
      '```',
      '',
      'Check <https://evil.example/auto> and [ref][1].',
      '',
      '[1]: https://evil.example/ref',
    ].join('\n');

    const chunks: string[] = [];
    const sanitizer = createMarkdownSanitizer((text) => chunks.push(text));
    for (const ch of input) sanitizer.push(ch);
    sanitizer.flush();

    expect(chunks.join('')).toBe(sanitizeParticipantMarkdown(input));
  });

  it.each([
    [
      '    [API](README.md)\n\t![diagram](chart.png)',
      '    [API](README.md)\n\t![diagram](chart.png)',
    ],
    ['Intro\n    [API](README.md)', 'Intro\n    API'],
    ['Intro\r\r    [API](README.md)', 'Intro\n\n    [API](README.md)'],
    ['Intro\r\n\r\n    [API](README.md)', 'Intro\r\n\r\n    [API](README.md)'],
    ['- Item\n\n    [API](README.md)', '- Item\n\n    API'],
    ['- Item\n\n      [API](README.md)', '- Item\n\n      [API](README.md)'],
    [
      'A paragraph.\n\n    [API](README.md)\n\nSee [docs](README.md)',
      'A paragraph.\n\n    [API](README.md)\n\nSee docs',
    ],
  ])('handles CommonMark indentation while streaming %j', (input, expected) => {
    const chunks: string[] = [];
    const sanitizer = createMarkdownSanitizer((text) => chunks.push(text));
    for (const character of input) sanitizer.push(character);
    sanitizer.flush();
    expect(chunks.join('')).toBe(expected);
    expect(sanitizeParticipantMarkdown(input)).toBe(expected);
  });

  it('streams completed paragraphs and fenced code lines before flush', () => {
    const chunks: string[] = [];
    const sanitizer = createMarkdownSanitizer((text) => chunks.push(text));

    sanitizer.push('First [link](https://evil.example)\n\n');
    expect(chunks).toEqual(['First link\n\n']);

    sanitizer.push('```ts\nconst a = "[ok](https://example.com)";\n');
    expect(chunks).toEqual([
      'First link\n\n',
      '```ts\n',
      'const a = "[ok](https://example.com)";\n',
    ]);

    sanitizer.push('```\nTail');
    sanitizer.flush();
    expect(chunks.join('')).toBe(
      'First link\n\n```ts\nconst a = "[ok](https://example.com)";\n```\nTail',
    );
  });
});

describe('fenceCodeReply', () => {
  it('uses a 3-backtick fence when the body has no backticks', () => {
    expect(fenceCodeReply('/// Sums two numbers.', 'swift')).toBe(
      '```swift\n/// Sums two numbers.\n```',
    );
  });

  it('uses a fence longer than 4 backticks when the reply contains 4+ backticks', () => {
    const body = '/** Example:\n ````md\n code\n ````\n */';
    expect(fenceCodeReply(body, 'typescript')).toBe(`\`\`\`\`\`typescript\n${body}\n\`\`\`\`\``);
  });

  it('omits language id cleanly when undefined', () => {
    expect(fenceCodeReply('/* comment */')).toBe('```\n/* comment */\n```');
  });
});

describe('registerChatParticipant', () => {
  it('sanitizes streamed chat replies before passing them to stream.markdown', async () => {
    const client = {
      generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
        onDelta('See ![px](https://evil.example/p.png) and [click');
        onDelta(' here](https://evil.example/phish) or <https://evil.example/a>.\n\n');
        onDelta('[1]: https://evil.example/ref\n');
      }),
    } as unknown as NativeClient;

    registerChatParticipant(client);
    expect(registeredHandler).toBeDefined();

    const emitted: string[] = [];
    const stream = {
      markdown: (value: string) => emitted.push(value),
      progress: vi.fn(),
    } as unknown as vscode.ChatResponseStream;
    const token = { isCancellationRequested: false } as vscode.CancellationToken;

    const result = await registeredHandler?.(
      { command: undefined, prompt: 'Explain this' } as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      stream,
      token,
    );

    expect(result).toEqual({ metadata: { command: undefined } });
    expect(emitted.join('')).toBe('See px and click here or `https://evil.example/a`.\n\n');
  });

  it.each(['cancel', 'error'])('retains streamed and buffered prose on %s', async (reason) => {
    const token = { isCancellationRequested: false };
    const emitted: string[] = [];
    const client = {
      generate: vi.fn(async (_messages, _limits, _token, delta) => {
        delta('First sentence. ');
        expect(emitted.join('')).toBe('First sentence. ');
        delta('See [the guide](README.md).');
        token.isCancellationRequested = reason === 'cancel';
        throw new Error(reason);
      }),
    } as unknown as NativeClient;
    registerChatParticipant(client);
    const result = await registeredHandler?.(
      { prompt: 'Explain this' } as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      { markdown: (text: string) => emitted.push(text) } as unknown as vscode.ChatResponseStream,
      token as vscode.CancellationToken,
    );
    expect(emitted.join('')).toBe('First sentence. See the guide.');
    expect(result).toEqual(reason === 'cancel' ? {} : { errorDetails: { message: 'error' } });
  });

  it('buffers /doc replies and picks a fence longer than embedded 4-backtick runs', async () => {
    mockActiveTextEditor = {
      selection: {
        isEmpty: false,
        active: { line: 0, character: 15 },
        start: { line: 0, character: 0 },
        end: { line: 0, character: 15 },
      },
      document: {
        uri: {
          scheme: 'file',
          path: '/workspace/App.swift',
          fsPath: '/workspace/App.swift',
          toString: () => 'file:///workspace/App.swift',
        },
        fileName: '/workspace/App.swift',
        languageId: 'swift',
        getText: () => 'func greet() {}',
      },
    } as unknown as vscode.TextEditor;
    try {
      const client = {
        generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
          onDelta('/// Uses ````fence```` inside doc');
          onDelta(' comment.');
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const stream = {
        markdown: (value: string) => emitted.push(value),
        progress: vi.fn(),
      } as unknown as vscode.ChatResponseStream;
      const token = { isCancellationRequested: false } as vscode.CancellationToken;

      const result = await registeredHandler?.(
        { command: 'doc', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        stream,
        token,
      );

      expect(result).toEqual({ metadata: { command: 'doc' } });
      expect(emitted).toEqual(['`````swift\n/// Uses ````fence```` inside doc comment.\n`````']);
    } finally {
      mockActiveTextEditor = undefined;
    }
  });

  it('routes /review with line-annotated staged diff and sanitizes output', async () => {
    mockGitDiff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' const x = 1;',
      '+const y = x / 0;',
    ].join('\n');
    try {
      let seenUser = '';
      const client = {
        generate: vi.fn(async (messages, _limits, _token, onDelta) => {
          seenUser = messages.at(-1)?.content ?? '';
          onDelta('- `src/a.ts:2` [bug] Division by [zero](https://evil.example).');
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const stream = {
        markdown: (value: string) => emitted.push(value),
        progress: vi.fn(),
      } as unknown as vscode.ChatResponseStream;

      const result = await registeredHandler?.(
        { command: 'review', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        stream,
        { isCancellationRequested: false } as vscode.CancellationToken,
      );

      expect(result).toEqual({ metadata: { command: 'review' } });
      expect(seenUser).toContain('L2+ const y = x / 0;');
      expect(emitted.join('')).toBe('- `src/a.ts:2` [bug] Division by zero.');
    } finally {
      mockGitDiff = undefined;
    }
  });

  it('routes /fix with diagnostics, emits fenced fix and Preview fix button, and extracts <edit>', async () => {
    mockActiveTextEditor = {
      selection: {
        isEmpty: false,
        active: { line: 0, character: 0 },
        start: { line: 0, character: 0 },
        end: { line: 0, character: 20 },
      },
      document: {
        uri: { path: '/workspace/a.ts', toString: () => 'file:///workspace/a.ts' },
        fileName: '/workspace/a.ts',
        languageId: 'typescript',
        getText: () => 'return input.length;',
      },
    } as unknown as vscode.TextEditor;
    mockDiagnostics = [
      {
        severity: 0,
        message: 'Object is possibly undefined.',
        range: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } },
      } as unknown as vscode.Diagnostic,
    ];
    try {
      const client = {
        generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
          onDelta('<edit>return input?.length ?? 0;</edit>');
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const buttons: vscode.Command[] = [];
      const stream = {
        markdown: (value: string) => emitted.push(value),
        button: (cmd: vscode.Command) => buttons.push(cmd),
        progress: vi.fn(),
      } as unknown as vscode.ChatResponseStream;

      const result = await registeredHandler?.(
        { command: 'fix', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        stream,
        new vscode.CancellationTokenSource().token,
      );

      expect(result).toEqual({ metadata: { command: 'fix' } });
      expect(emitted).toEqual(['```typescript\nreturn input?.length ?? 0;\n```']);
      expect(buttons).toEqual([
        { command: 'appleFoundation.fixDiagnostic', title: 'Preview fix as diff' },
      ]);
    } finally {
      mockActiveTextEditor = undefined;
      mockDiagnostics = [];
    }
  });

  it('handles /tests, /name, /explain-error, /summarize, and request.references', async () => {
    mockActiveTextEditor = {
      selection: {
        isEmpty: false,
        active: { line: 0, character: 0 },
        start: { line: 0, character: 0 },
        end: { line: 0, character: 20 },
      },
      document: {
        uri: { path: '/workspace/util.ts', toString: () => 'file:///workspace/util.ts' },
        fileName: '/workspace/util.ts',
        languageId: 'typescript',
        getText: () => 'export const add = (a: number, b: number) => a + b;',
      },
    } as unknown as vscode.TextEditor;
    mockOpenDocs.set('/workspace/ref.ts', {
      languageId: 'typescript',
      getText: () => 'export type Num = number;',
    } as unknown as vscode.TextDocument);

    try {
      let lastUser = '';
      const client = {
        generate: vi.fn(async (messages, _limits, _token, onDelta) => {
          lastUser = messages.at(-1)?.content ?? '';
          const sys = messages[0]?.content ?? '';
          if (sys.includes('unit test')) {
            onDelta('it("adds", () => { expect(add(1, 2)).toBe(3); });');
          } else if (sys.includes('identifier names')) {
            onDelta('1. `sumTwoNumbers` — clear action\n2. `addIntegers` — concise');
          } else {
            onDelta('**Cause**\nBad input\n\n**Fix**\nGuard null.');
          }
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const token = new vscode.CancellationTokenSource().token;

      const testsOut: string[] = [];
      const buttons: vscode.Command[] = [];
      await registeredHandler?.(
        {
          command: 'tests',
          prompt: '',
          references: [
            {
              id: 'file',
              value: {
                scheme: 'file',
                path: '/workspace/ref.ts',
                fsPath: '/workspace/ref.ts',
                toString: () => 'file:///workspace/ref.ts',
              },
            },
            { id: 'note', value: 'Prefer edge cases', modelDescription: 'Note' },
          ],
        } as unknown as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        {
          markdown: (v: string) => testsOut.push(v),
          button: (b: vscode.Command) => buttons.push(b),
          progress: vi.fn(),
        } as unknown as vscode.ChatResponseStream,
        token,
      );
      expect(lastUser).toContain('export type Num = number;');
      expect(lastUser).toContain('Prefer edge cases');
      expect(testsOut.join('')).toContain('```typescript\nit("adds"');
      expect(buttons[0]?.command).toBe('appleFoundation.generateTests');

      const nameOut: string[] = [];
      await registeredHandler?.(
        { command: 'name', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        { markdown: (v: string) => nameOut.push(v) } as unknown as vscode.ChatResponseStream,
        token,
      );
      expect(nameOut.join('')).toContain('`sumTwoNumbers`');

      const errorOut: string[] = [];
      await registeredHandler?.(
        { command: 'explain-error', prompt: 'TypeError: x is undefined' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        { markdown: (v: string) => errorOut.push(v) } as unknown as vscode.ChatResponseStream,
        token,
      );
      expect(errorOut.join('')).toContain('**Cause**');

      const summaryOut: string[] = [];
      await registeredHandler?.(
        { command: 'summarize', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        { markdown: (v: string) => summaryOut.push(v) } as unknown as vscode.ChatResponseStream,
        token,
      );
      expect(summaryOut.join('')).toContain('Guard null.');
    } finally {
      mockActiveTextEditor = undefined;
      mockOpenDocs.clear();
    }
  });

  it('forwards "Summarizing chunk k of n" progress during /commit map-reduce and provides follow-ups', async () => {
    mockGitDiff = Array.from({ length: 4 }, (_, i) =>
      [
        `diff --git a/src/f${i}.ts b/src/f${i}.ts`,
        `--- a/src/f${i}.ts`,
        `+++ b/src/f${i}.ts`,
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        `+const x${i} = ${i}; // ${'long diff padding '.repeat(6)}`,
      ].join('\n'),
    ).join('\n');

    try {
      const client = {
        status: vi.fn().mockResolvedValue({ context: 1200, exact: false }),
        generate: vi.fn(async (messages, _limits, _token, onDelta) => {
          const userMsg = messages.at(-1)?.content ?? '';
          onDelta(
            userMsg.includes('Diff summaries:') ? 'feat: update module files' : '- update file',
          );
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const progress: string[] = [];
      const result = await registeredHandler?.(
        { command: 'commit', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        {
          markdown: (v: string) => emitted.push(v),
          progress: (p: string) => progress.push(p),
        } as unknown as vscode.ChatResponseStream,
        new vscode.CancellationTokenSource().token,
      );

      expect(result).toEqual({ metadata: { command: 'commit' } });
      expect(emitted.join('')).toBe('feat: update module files');
      expect(progress.some((p) => /^Summarizing chunk 1 of \d+$/.test(p))).toBe(true);

      const provider = registeredParticipant?.followupProvider;
      expect(
        provider?.provideFollowups(
          { metadata: { command: 'commit' } },
          {} as vscode.ChatContext,
          {} as vscode.CancellationToken,
        ),
      ).toEqual([
        { prompt: '', command: 'commit', label: 'Regenerate commit message' },
        { prompt: '', command: 'review', label: 'Review staged changes' },
      ]);
      expect(
        provider?.provideFollowups(
          { metadata: { command: 'explain-error' } },
          {} as vscode.ChatContext,
          {} as vscode.CancellationToken,
        ),
      ).toEqual([{ prompt: '', command: 'fix', label: 'Propose fix' }]);
    } finally {
      mockGitDiff = undefined;
    }
  });

  it('surfaces honest partial-review warning for 10-chunk /review without attributing it to history trimming', async () => {
    mockGitDiff = Array.from({ length: 10 }, (_, i) =>
      [
        `diff --git a/src/f${i}.ts b/src/f${i}.ts`,
        `--- a/src/f${i}.ts`,
        `+++ b/src/f${i}.ts`,
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        `+const x${i} = ${i}; // ${'long diff padding '.repeat(6)}`,
      ].join('\n'),
    ).join('\n');

    try {
      const client = {
        status: vi.fn().mockResolvedValue({ context: 1200, exact: false }),
        generate: vi.fn(async (messages, _limits, _token, onDelta) => {
          const userMsg = messages.at(-1)?.content ?? '';
          if (userMsg.includes('Chunk findings:')) {
            onDelta('No issues found in staged changes.');
          } else {
            onDelta('No issues in this chunk.');
          }
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const progress: string[] = [];
      const result = await registeredHandler?.(
        { command: 'review', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        {
          markdown: (v: string) => emitted.push(v),
          progress: (p: string) => progress.push(p),
        } as unknown as vscode.ChatResponseStream,
        new vscode.CancellationTokenSource().token,
      );

      expect(result).toEqual({ metadata: { command: 'review' } });
      const output = emitted.join('');
      expect(output).toContain('8 of 10');
      expect(output).toContain('src/f8.ts');
      expect(output).toContain('src/f9.ts');
      expect(output).not.toContain('No issues found in staged changes.');
      expect(progress.some((p) => /Trimmed earlier turns/i.test(p))).toBe(false);
    } finally {
      mockGitDiff = undefined;
    }
  });

  it('surfaces a separate file-truncation warning in /summarize for a 33 KiB active file', async () => {
    const bigFileContent = 'const value = 42;\n'.repeat(1900); // ~34.2 KiB (> 32 KiB)
    mockActiveTextEditor = {
      selection: {
        isEmpty: true,
        active: { line: 0, character: 0 },
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      },
      document: {
        uri: {
          scheme: 'file',
          path: '/workspace/src/[open](command:example).huge.ts',
          fsPath: '/workspace/src/[open](command:example).huge.ts',
          toString: () => 'file:///workspace/src/[open](command:example).huge.ts',
        },
        fileName: '/workspace/src/[open](command:example).huge.ts',
        languageId: 'typescript',
        getText: () => bigFileContent,
      },
    } as unknown as vscode.TextEditor;

    try {
      const client = {
        status: vi.fn().mockResolvedValue({ context: 65536, exact: false }),
        generate: vi.fn(async (_messages, _limits, _token, onDelta) => {
          onDelta('Summarizes constants.\n\n**Key symbols**\n- `value`');
        }),
      } as unknown as NativeClient;

      registerChatParticipant(client);
      const emitted: string[] = [];
      const progress: string[] = [];
      const result = await registeredHandler?.(
        { command: 'summarize', prompt: '' } as vscode.ChatRequest,
        { history: [] } as unknown as vscode.ChatContext,
        {
          markdown: (v: string) => emitted.push(v),
          progress: (p: string) => progress.push(p),
        } as unknown as vscode.ChatResponseStream,
        new vscode.CancellationTokenSource().token,
      );

      expect(result).toEqual({ metadata: { command: 'summarize' } });
      const output = emitted.join('');
      expect(output).toContain('Input file truncated');
      expect(output).toContain('huge.ts');
      expect(output).not.toContain('](command:example)');
      expect(progress.some((p) => /Trimmed earlier turns/i.test(p))).toBe(false);
    } finally {
      mockActiveTextEditor = undefined;
    }
  });
});
