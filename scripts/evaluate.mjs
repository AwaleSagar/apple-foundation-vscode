// Node 24 strips the type-only imports from the same workflow/prompt builders the extension uses.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { completionMessages, formatCompletion } from '../src/inline/completion.ts';
import { decodeReply, encodeRequest, FrameReader } from '../src/native/protocol.ts';
import { mapReduce, splitIntoChunks } from '../src/workflows/chunking.ts';
import {
  annotateDiffWithLineNumbers,
  buildCommitChunkMapMessages,
  buildCommitReduceMessages,
  buildLegacyTurnMessages,
  WORKFLOW_SPECS,
} from '../src/workflows/prompts.ts';

const executable = resolve(process.argv[2] ?? 'dist/apple-local-helper');

function emptySnapshot(overrides = {}) {
  return {
    capturedAt: 0,
    hasStagedDiff: false,
    hasUnstagedDiff: false,
    diagnosticCount: 0,
    items: [],
    warnings: [],
    ...overrides,
  };
}

function collectValidNewFileLines(annotatedDiff) {
  const valid = new Set();
  for (const line of annotatedDiff.split('\n')) {
    const match = /^L(\d+)[+ ]/.exec(line);
    if (match?.[1]) {
      valid.add(Number.parseInt(match[1], 10));
    }
  }
  return valid;
}

const reviewDiff = [
  'diff --git a/src/math/average.ts b/src/math/average.ts',
  '--- a/src/math/average.ts',
  '+++ b/src/math/average.ts',
  '@@ -10,4 +10,5 @@ export function average(values: number[]): number {',
  '   let sum = 0;',
  '   for (const value of values) {',
  '     sum += value;',
  '   }',
  '+  return sum / values.length;',
  ' }',
].join('\n');

const reviewAnnotated = annotateDiffWithLineNumbers(reviewDiff);
const validReviewLines = collectValidNewFileLines(reviewAnnotated);

const multiFileCommitDiff = [
  'diff --git a/src/net/retry.ts b/src/net/retry.ts',
  '--- a/src/net/retry.ts',
  '+++ b/src/net/retry.ts',
  '@@ -4,3 +4,3 @@ export interface RetryConfig {',
  '-  readonly timeoutMs: number = 2000;',
  '+  readonly timeoutMs: number = 5000;',
  '-  readonly maxRetries: number = 1;',
  '+  readonly maxRetries: number = 3;',
  '   readonly enabled: boolean;',
  'diff --git a/src/net/backoff.ts b/src/net/backoff.ts',
  '--- a/src/net/backoff.ts',
  '+++ b/src/net/backoff.ts',
  '@@ -12,2 +12,2 @@ export function nextBackoffMs(attempt: number): number {',
  '-  return Math.min(4000, 250 * 2 ** attempt);',
  '+  return Math.min(10000, 250 * 2 ** attempt);',
  ' }',
  'diff --git a/src/net/retry.test.ts b/src/net/retry.test.ts',
  '--- a/src/net/retry.test.ts',
  '+++ b/src/net/retry.test.ts',
  '@@ -8,2 +8,2 @@ describe("retry", () => {',
  '-  expect(defaultRetry.maxRetries).toBe(1);',
  '+  expect(defaultRetry.maxRetries).toBe(3);',
  ' });',
].join('\n');

const fixPromptInput = {
  workflowId: 'fix',
  prompt: "TS2532: Object is possibly 'undefined' on `input.length`.",
  snapshot: emptySnapshot({ languageId: 'typescript', fileName: 'trim.ts', diagnosticCount: 1 }),
  formattedContext: 'Cursor diagnostics in trim.ts:\nL2:10 error: Object is possibly undefined.',
  languageId: 'typescript',
  fileName: 'trim.ts',
  selection: 'return input.trim().length;',
  editTags: { sel: 'selection', edit: 'edit' },
};

const testsPromptInput = {
  workflowId: 'tests',
  prompt: '',
  snapshot: emptySnapshot({ languageId: 'typescript', fileName: 'clamp.ts' }),
  formattedContext: '',
  languageId: 'typescript',
  fileName: 'clamp.ts',
  selection:
    'export function clamp(value: number, min: number, max: number): number {\n  return Math.min(max, Math.max(min, value));\n}',
};

const namePromptInput = {
  workflowId: 'name',
  prompt: 'Suggest 5 better names for the function `fn`.',
  snapshot: emptySnapshot({ languageId: 'typescript', fileName: 'rate.ts' }),
  formattedContext: '',
  languageId: 'typescript',
  fileName: 'rate.ts',
  selection:
    'export function fn(a: number, b: number): number {\n  return a > 0 ? (a - b) / a : 0;\n}',
};

const explainErrorPromptInput = {
  workflowId: 'explain-error',
  prompt: '',
  snapshot: emptySnapshot({ languageId: 'typescript', fileName: 'user.ts', diagnosticCount: 1 }),
  formattedContext:
    "Cursor diagnostics in user.ts:\nL4:9 error: TS2322: Type 'string | undefined' is not assignable to type 'string'.\n  4: const displayName: string = user.nickname;",
  languageId: 'typescript',
  fileName: 'user.ts',
};

const summarizePromptInput = {
  workflowId: 'summarize',
  prompt: '',
  snapshot: emptySnapshot({ languageId: 'typescript', fileName: 'urls.ts' }),
  formattedContext: '',
  languageId: 'typescript',
  fileName: 'urls.ts',
  selection: [
    'export function parsePort(raw: string): number {',
    '  const parsed = Number.parseInt(raw, 10);',
    '  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {',
    '    throw new Error("Invalid port: " + raw);',
    '  }',
    '  return parsed;',
    '}',
    '',
    'export function formatBaseUrl(host: string, port: number): string {',
    '  return "https://" + host + ":" + String(port);',
    '}',
  ].join('\n'),
};

const reviewPromptInput = {
  workflowId: 'review',
  prompt: '',
  snapshot: emptySnapshot({ hasStagedDiff: true }),
  formattedContext: '',
  diff: reviewDiff,
};

function toMessages(spec, input) {
  const pair = spec.buildPrompt(input);
  return [
    { role: 'system', content: pair.system },
    { role: 'user', content: pair.user },
  ];
}

const commitSinglePromptInput = {
  workflowId: 'commit',
  prompt: '',
  snapshot: emptySnapshot({ hasStagedDiff: true }),
  formattedContext: '',
  diff: '-const timeoutMs = 2000;\n+const timeoutMs = 5000;',
};

function evaluateClampAssertions(text) {
  const pattern =
    /expect\(\s*clamp\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)\s*\)\s*\.\s*(?:toBe|toEqual)\(\s*(-?\d+(?:\.\d+)?)\s*\)/g;
  let total = 0;
  let correct = 0;
  for (const match of text.matchAll(pattern)) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = Number(match[3]);
    const d = Number(match[4]);
    const expected = Math.min(Math.max(a, b), c);
    total += 1;
    if (expected === d) {
      correct += 1;
    }
  }
  return { total, correct };
}

const cases = [
  // Existing 6 fixtures (kept intact).
  {
    command: 'explain',
    selection: '[1, 2, 3].filter { $0 > 1 }',
    checks: [/greater than (?:one|1)|>\s*1/i, /2,? (?:and )?3/],
  },
  {
    command: 'doc',
    selection: 'func doubled(_ value: Int) -> Int { value * 2 }',
    checks: [/\/\/\/|\/\*\*/, /doubl|twice|multipl/i, /^\/\/\/[^\n]+$/],
  },
  {
    command: 'commit',
    diff: '-const timeoutMs = 2000;\n+const timeoutMs = 5000;',
    spec: WORKFLOW_SPECS.commit,
    promptInput: commitSinglePromptInput,
    checks: [
      /^(?:feat|fix|perf|chore|refactor)(?:\([^)]+\))?: [^\n]+$/,
      /^[^\n]{1,72}(?:\n|$)/,
      /increas|rais|extend|bump/i,
      /timeout/i,
      /(?:2000|2\s*s).*?(?:5000|5\s*s)/i,
    ],
  },
  {
    command: 'inline-python',
    messages: completionMessages(
      'python',
      'Return the unique names in their original order',
      'def unique_names(names):\n',
      '',
      3712,
    ),
    maxOutputTokens: 384,
    checks: [/^return\b/m, /\bnames\b/, /^(?![\s\S]*def unique_names)/],
  },
  {
    command: 'inline-typescript',
    messages: completionMessages(
      'typescript',
      'Use a for loop to add each cost to a running total and return it',
      'function total(costs: number[]) {\n',
      '}',
      3712,
    ),
    maxOutputTokens: 384,
    checks: [
      /\breturn\b/,
      /\bcosts\b/,
      /\bfor\s*\(/,
      /\b(?:let|var)\s+\w+(?:\s*:\s*number)?\s*=\s*0\s*;?\s*\n/,
      /^(?![\s\S]*function total)/,
    ],
  },
  {
    command: 'history',
    messages: [
      ...Array.from({ length: 64 }, () => [
        { role: 'user', content: 'Remember this string. '.repeat(30) },
        { role: 'assistant', content: 'Understood.' },
      ]).flat(),
      { role: 'user', content: 'Return only maple.' },
    ],
    maxContextTokens: 512,
    maxOutputTokens: 64,
    checks: [/^maple[.!]?$/i],
  },
  // New 0.5 live workflow fixtures.
  {
    command: 'review',
    messages: toMessages(WORKFLOW_SPECS.review, reviewPromptInput),
    spec: WORKFLOW_SPECS.review,
    promptInput: reviewPromptInput,
    checks: [
      /average\.ts/i,
      /\[(?:bug|risk|edge-case)\]/i,
      /empty|zero|length|divi|NaN/i,
      {
        test(text) {
          const matches = [...text.matchAll(/average\.ts:(\d+)/gi)];
          return matches.some((m) => validReviewLines.has(Number.parseInt(m[1], 10)));
        },
      },
    ],
  },
  {
    command: 'fix',
    messages: toMessages(WORKFLOW_SPECS.fix, fixPromptInput),
    spec: WORKFLOW_SPECS.fix,
    promptInput: fixPromptInput,
    requirePostOk: true,
    checks: [
      {
        test(_text, meta) {
          return Boolean(meta?.postOk);
        },
      },
      /input\?\.|if\s*\(|typeof\s+input|\?\?|\?\s*input/,
    ],
  },
  {
    command: 'tests',
    messages: toMessages(WORKFLOW_SPECS.tests, testsPromptInput),
    spec: WORKFLOW_SPECS.tests,
    promptInput: testsPromptInput,
    checks: [
      /\b(?:test|it|describe)\s*\(/,
      /\bclamp\b/,
      /^(?!.*```)/s,
      {
        test(_text, meta) {
          const evalRes = meta?.clampEval;
          return evalRes !== undefined && evalRes.total >= 1 && evalRes.correct === evalRes.total;
        },
      },
    ],
  },
  {
    command: 'name',
    messages: toMessages(WORKFLOW_SPECS.name, namePromptInput),
    spec: WORKFLOW_SPECS.name,
    promptInput: namePromptInput,
    maxOutputTokens: 384,
    checks: [
      {
        test(text) {
          return WORKFLOW_SPECS.name.postProcess(text, namePromptInput).ok;
        },
      },
      /margin|ratio|rate|discount|delta|percent/i,
    ],
  },
  {
    command: 'commit-map-reduce',
    mode: 'commit-map-reduce',
    diff: multiFileCommitDiff,
    spec: WORKFLOW_SPECS.commit,
    promptInput: {
      workflowId: 'commit',
      prompt: '',
      snapshot: emptySnapshot({ hasStagedDiff: true }),
      formattedContext: '',
      diff: multiFileCommitDiff,
    },
    checks: [
      /^(?:feat|fix|docs|refactor|test|perf|build|ci|style|chore)(?:\([^)]+\))?: [^\n]+$/,
      /^[^\n]{1,72}(?:\n|$)/,
      /retry|timeout|backoff|limit/i,
    ],
  },
  {
    command: 'explain-error',
    messages: toMessages(WORKFLOW_SPECS['explain-error'], explainErrorPromptInput),
    spec: WORKFLOW_SPECS['explain-error'],
    promptInput: explainErrorPromptInput,
    checks: [/Cause/i, /undefined/i, /Fix/i],
  },
  {
    command: 'summarize',
    messages: toMessages(WORKFLOW_SPECS.summarize, summarizePromptInput),
    spec: WORKFLOW_SPECS.summarize,
    promptInput: summarizePromptInput,
    checks: [/\bparsePort\b/, /\bformatBaseUrl\b/],
  },
];

async function runGeneration(child, stream, frames, id, request) {
  const begin = performance.now();
  child.stdin.write(encodeRequest(id, request));
  let first;
  let text = '';
  let done = false;
  let trims = 0;
  while (!done) {
    const chunk = await stream.next();
    assert.ok(!chunk.done, 'Helper exited early');
    frames.push(chunk.value, (body) => {
      assert.equal(body.readUInt32LE(1), id);
      const event = decodeReply(body);
      if (event.kind === 'done') done = true;
      else if (event.kind === 'trimmed') trims++;
      else {
        assert.equal(event.kind, 'delta', event.text);
        first ??= performance.now();
        text += event.text;
      }
    });
  }
  return {
    firstMs: Math.round((first ?? performance.now()) - begin),
    totalMs: Math.round(performance.now() - begin),
    text,
    trims,
  };
}

let failed = false;
for (const fixture of cases) {
  const start = performance.now();
  const child = spawn(executable, [], {
    env: { ...process.env, PATH: '/nonexistent' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const stream = child.stdout[Symbol.asyncIterator]();
  const frames = new FrameReader();
  const timeout = setTimeout(() => child.kill(), 60000);
  let nextId = 1;
  try {
    for (const temperature of ['first', 'warm']) {
      let firstMs = 0;
      let totalMs = 0;
      let text = '';
      let postOk = true;

      if (fixture.mode === 'commit-map-reduce') {
        const begin = temperature === 'first' ? start : performance.now();
        const chunks = splitIntoChunks(fixture.diff, {
          kind: 'diff',
          maxChunkTokens: 260,
        });
        assert.ok(chunks.length >= 2, `Expected >=2 diff chunks, got ${chunks.length}`);
        const mr = await mapReduce({
          chunks,
          maxChunks: 8,
          reduceBudgetTokens: 1024,
          token: { isCancellationRequested: false },
          mapChunk: async (chunk) => {
            const gen = await runGeneration(child, stream, frames, nextId++, {
              maxContextTokens: 0xffffffff,
              maxOutputTokens: 192,
              op: 'generate',
              messages: buildCommitChunkMapMessages(chunk.content, chunk.label),
            });
            return gen.text.trim();
          },
          formatMapResult: (chunk, summary) => `[${chunk.label}]\n${summary}`,
          reduce: async (combined) => {
            const reduceMessages = buildCommitReduceMessages(combined, '');
            const gen = await runGeneration(child, stream, frames, nextId++, {
              maxContextTokens: 0xffffffff,
              maxOutputTokens: 128,
              op: 'generate',
              messages: reduceMessages,
            });
            firstMs = gen.firstMs;
            const post = fixture.spec.postProcess(gen.text, fixture.promptInput);
            if (post.ok) {
              postOk = true;
              return post.text;
            }
            const retry = await runGeneration(child, stream, frames, nextId++, {
              maxContextTokens: 0xffffffff,
              maxOutputTokens: 128,
              op: 'generate',
              messages: [
                ...reduceMessages,
                { role: 'assistant', content: gen.text },
                { role: 'user', content: post.retryHint },
              ],
            });
            const retryPost = fixture.spec.postProcess(retry.text, fixture.promptInput);
            postOk = retryPost.ok;
            return retryPost.ok ? retryPost.text : retryPost.fallbackText;
          },
        });
        text = mr.output;
        totalMs = Math.round(performance.now() - begin);
      } else {
        const begin = temperature === 'first' ? start : performance.now();
        const messages =
          fixture.messages ??
          buildLegacyTurnMessages({ prompt: '', languageId: 'swift', ...fixture });
        const gen = await runGeneration(child, stream, frames, nextId++, {
          maxContextTokens: fixture.maxContextTokens ?? 0xffffffff,
          maxOutputTokens: fixture.maxOutputTokens ?? 1024,
          op: 'generate',
          messages,
        });
        assert.equal(gen.trims, fixture.command === 'history' ? 1 : 0);
        firstMs = temperature === 'first' ? Math.round(begin + gen.firstMs - start) : gen.firstMs;
        totalMs = Math.round(performance.now() - begin);
        text = gen.text;

        if (fixture.command.startsWith('inline-')) {
          text = formatCompletion(text, '', '\n') ?? '';
        } else if (fixture.spec) {
          let post = fixture.spec.postProcess(text, fixture.promptInput);
          if (!post.ok) {
            const retryGen = await runGeneration(child, stream, frames, nextId++, {
              maxContextTokens: fixture.maxContextTokens ?? 0xffffffff,
              maxOutputTokens: fixture.maxOutputTokens ?? 1024,
              op: 'generate',
              messages: [
                ...messages,
                { role: 'assistant', content: text },
                { role: 'user', content: post.retryHint },
              ],
            });
            post = fixture.spec.postProcess(retryGen.text, fixture.promptInput);
            totalMs = Math.round(performance.now() - begin);
          }
          postOk = post.ok;
          text = post.ok ? post.text : post.fallbackText;
        }
      }

      const clampEval = fixture.command === 'tests' ? evaluateClampAssertions(text) : undefined;
      const score = fixture.checks.filter((test) => test.test(text, { postOk, clampEval })).length;
      failed ||= (fixture.requirePostOk && !postOk) || score < fixture.checks.length;
      const line = JSON.stringify({
        task: fixture.command,
        run: temperature,
        firstMs,
        totalMs,
        score,
        checks: fixture.checks.length,
        ...(clampEval !== undefined ? { accuracy: `${clampEval.correct}/${clampEval.total}` } : {}),
        text,
      });
      process.stdout.write(`${line}\n`);
    }
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
  }
}
if (failed) process.exitCode = 1;
