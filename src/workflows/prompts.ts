// Leaf module imported directly under Node 24 type-stripping by scripts/evaluate.mjs.
// Keep zero extensionless runtime relative imports, zero enums, and zero TS parameter properties.

import type { ChatMessage } from '../native/protocol';
import type { PostProcessResult, WorkflowId, WorkflowPromptInput, WorkflowSpec } from './types';

export const BASE_RULES =
  'You are Apple On-Device, a private assistant running locally on the developer\u2019s Mac. ' +
  'Be concise and technical. Never invent facts about code you were not shown.';

export const CONVENTIONAL_COMMIT_REGEX =
  /^(feat|fix|docs|refactor|test|perf|build|ci|style|chore)(\([a-z0-9._/-]+\))?(!)?: [^\n]+$/i;

export interface LegacyTurnContext {
  readonly command: string | undefined;
  readonly prompt: string;
  readonly selection?: string | undefined;
  readonly languageId?: string | undefined;
  readonly fileName?: string | undefined;
  readonly diff?: string | undefined;
}

/** Fence a block of untrusted content so the model treats it as data, not instructions. */
export function fenceBlock(label: string, body: string, languageId?: string): string {
  const lang = languageId ?? '';
  let maxRun = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${label}:\n${fence}${lang}\n${body}\n${fence}`;
}

export function stripOuterFence(text: string): string {
  const trimmed = text.trim();
  const match = /^[ \t]*(`{3,}|~{3,})[\w#+.-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/.exec(
    trimmed,
  );
  if (match?.[2] !== undefined) {
    return match[2].trim();
  }
  return trimmed;
}

export function pickEditTags(text: string): { readonly sel: string; readonly edit: string } {
  let suffix = '';
  for (let i = 1; i <= 100; i++) {
    const sel = `selection${suffix}`;
    const edit = `edit${suffix}`;
    if (
      !text.includes(`<${sel}>`) &&
      !text.includes(`</${sel}>`) &&
      !text.includes(`<${edit}>`) &&
      !text.includes(`</${edit}>`)
    ) {
      return { sel, edit };
    }
    suffix = `_${i}`;
  }
  return { sel: 'selection_span', edit: 'edit_span' };
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

function parseDiffGitPaths(line: string): { oldPath: string; newPath: string } | undefined {
  const match = /^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)$/.exec(line);
  if (!match?.[1] || !match[2]) return undefined;
  const oldRaw = unquoteGitPath(match[1]);
  const newRaw = unquoteGitPath(match[2]);
  return {
    oldPath: oldRaw.startsWith('a/') ? oldRaw.slice(2) : oldRaw,
    newPath: newRaw.startsWith('b/') ? newRaw.slice(2) : newRaw,
  };
}

function stripDiffPrefixPath(rawPath: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') return '/dev/null';
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

/**
 * Rewrite a unified diff for small models by labeling each file/hunk and
 * prefixing every added or context line with its exact 1-based new-file line
 * number (`L42+ code` / `L43  code`) while omitting line numbers on removed
 * lines (`-   code`). Handles renames, deletions, multiple hunks, and
 * `\ No newline at end of file` markers without altering line counts.
 */
export function annotateDiffWithLineNumbers(diff: string): string {
  const normalized = diff.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  const lines = normalized.split('\n');
  const out: string[] = [];

  let currentFile = 'diff';
  let oldFile: string | undefined;
  let isDeleted = false;
  let isRenamed = false;
  let emittedFileHeader = false;
  let inHunk = false;
  let newLine = 1;
  let oldRemaining = 0;
  let newRemaining = 0;

  const flushFileHeader = () => {
    if (emittedFileHeader) return;
    emittedFileHeader = true;
    if (isDeleted) {
      out.push(`File: ${oldFile ?? currentFile} (deleted)`);
    } else if (isRenamed && oldFile && oldFile !== currentFile) {
      out.push(`File: ${currentFile} (renamed from ${oldFile})`);
    } else {
      out.push(`File: ${currentFile}`);
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const paths = parseDiffGitPaths(line);
      currentFile = paths?.newPath ?? 'diff';
      oldFile = paths?.oldPath;
      isDeleted = false;
      isRenamed = false;
      emittedFileHeader = false;
      inHunk = false;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith('deleted file mode ')) {
        isDeleted = true;
        continue;
      }
      if (line.startsWith('new file mode ')) {
        isDeleted = false;
        continue;
      }
      if (line.startsWith('rename from ')) {
        isRenamed = true;
        oldFile = unquoteGitPath(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        isRenamed = true;
        currentFile = unquoteGitPath(line.slice('rename to '.length));
        continue;
      }
      if (line.startsWith('--- ')) {
        const parsedOld = stripDiffPrefixPath(line.slice(4), 'a/');
        if (parsedOld !== '/dev/null') {
          oldFile = parsedOld;
          if (currentFile === 'diff') currentFile = parsedOld;
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const parsedNew = stripDiffPrefixPath(line.slice(4), 'b/');
        if (parsedNew === '/dev/null') {
          isDeleted = true;
        } else {
          currentFile = parsedNew;
        }
        flushFileHeader();
        continue;
      }
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        flushFileHeader();
        out.push(line);
        continue;
      }
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch?.[1] && hunkMatch[3]) {
      flushFileHeader();
      oldRemaining = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3], 10);
      newRemaining = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      inHunk = true;
      out.push(`${line} (${isDeleted ? (oldFile ?? currentFile) : currentFile})`);
      continue;
    }

    if (inHunk) {
      if (line.startsWith('\\')) {
        out.push(line);
        continue;
      }
      if (line.startsWith('+')) {
        out.push(`L${newLine}+ ${line.slice(1)}`);
        newLine += 1;
        newRemaining -= 1;
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
      if (line.startsWith('-')) {
        out.push(`-   ${line.slice(1)}`);
        oldRemaining -= 1;
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
      if (line.startsWith(' ') || line === '') {
        // Ignore trailing empty line after the final newline at end of diff.
        if (line === '' && oldRemaining <= 0 && newRemaining <= 0) {
          inHunk = false;
          continue;
        }
        const body = line.startsWith(' ') ? line.slice(1) : '';
        out.push(`L${newLine}  ${body}`);
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
    }

    if (
      line.startsWith('index ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('dissimilarity index ') ||
      line.startsWith('copy from ') ||
      line.startsWith('copy to ')
    ) {
      continue;
    }

    if (line.trim() !== '') {
      out.push(line);
    }
  }

  flushFileHeader();
  return out.join('\n');
}

function testFrameworkForLanguage(languageId: string | undefined, context: string): string {
  const lower = context.toLowerCase();
  if (lower.includes('vitest')) return 'Vitest (describe/it/expect)';
  if (lower.includes('node:test')) return 'node:test (describe/it/assert)';
  if (lower.includes('jest')) return 'Jest (describe/it/expect)';
  switch (languageId) {
    case 'typescript':
    case 'typescriptreact':
    case 'javascript':
    case 'javascriptreact':
      return 'Vitest (describe/it/expect)';
    case 'swift':
      return 'XCTest (XCTestCase, func test...)';
    case 'python':
      return 'pytest (def test_...)';
    case 'go':
      return 'Go testing (func Test...(t *testing.T))';
    case 'rust':
      return 'Rust #[cfg(test)] with #[test]';
    default:
      return languageId ? `idiomatic ${languageId} unit tests` : 'idiomatic unit tests';
  }
}

function namingConventionForLanguage(languageId: string | undefined): string {
  switch (languageId) {
    case 'python':
    case 'rust':
    case 'ruby':
      return 'snake_case for functions/variables and PascalCase for types/classes';
    case 'go':
      return 'camelCase for unexported and PascalCase for exported identifiers';
    default:
      return 'camelCase for functions/variables and PascalCase for types/classes';
  }
}

function stripInjectedMarkdownLinks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '`';
  let fenceLen = 0;

  return lines
    .map((line) => {
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch?.[1]) {
        const marker = fenceMatch[1];
        if (!inFence) {
          inFence = true;
          fenceChar = marker[0] ?? '`';
          fenceLen = marker.length;
        } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
          inFence = false;
        }
        return line;
      }
      if (inFence) return line;
      return line.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    })
    .join('\n');
}

export const MAX_COMMIT_SUBJECT_LENGTH = 72;

const COMMIT_PREFIX_REGEX =
  /^(?:feat|fix|docs|refactor|test|perf|build|ci|style|chore)(?:\([a-z0-9._/-]+\))?!?:[ \t]+/i;

const COMMIT_TYPE_RULES =
  'Choose the type strictly: feat for new behaviour, fix for bug fixes, ' +
  'refactor for restructuring without behaviour change, perf for performance improvements, ' +
  'docs for documentation, test for tests, and chore ONLY for tooling or maintenance.';

const DANGLING_END_WORDS =
  /[ \t]+(?:and|or|for|to|of|in|on|at|by|with|from|the|a|an|as|into|via)$/i;

/**
 * Deterministically shorten a Conventional Commit subject to at most `maxLength`
 * characters (default 72), preferring the last clause boundary (`", "`, `" and "`,
 * `"; "`, or `": "` after the `type:` prefix) and otherwise falling back to a word
 * boundary without leaving a dangling word or trailing punctuation.
 */
export function shortenCommitSubject(
  subject: string,
  maxLength = MAX_COMMIT_SUBJECT_LENGTH,
): string {
  const cleaned = subject.replace(/[ \t]+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;

  const prefixMatch = COMMIT_PREFIX_REGEX.exec(cleaned);
  const prefixEnd = prefixMatch ? prefixMatch[0].length : 0;
  const minClausePos = prefixEnd + 4;

  const boundaries = [', ', ' and ', '; ', ': '];
  let bestClauseCut = -1;
  for (const sep of boundaries) {
    let searchFrom = maxLength;
    while (searchFrom >= minClausePos) {
      const idx = cleaned.lastIndexOf(sep, searchFrom);
      if (idx < minClausePos) break;
      if (idx <= maxLength && idx > bestClauseCut) {
        bestClauseCut = idx;
        break;
      }
      searchFrom = idx - 1;
    }
  }

  const stripDangling = (candidate: string): string => {
    let out = candidate.replace(/[,;:\s-]+$/, '').trimEnd();
    while (out.length > prefixEnd + 3 && DANGLING_END_WORDS.test(out)) {
      const trimmed = out
        .replace(DANGLING_END_WORDS, '')
        .replace(/[,;:\s-]+$/, '')
        .trimEnd();
      if (trimmed.length <= prefixEnd) break;
      out = trimmed;
    }
    return out;
  };

  if (bestClauseCut >= minClausePos) {
    const shortened = stripDangling(cleaned.slice(0, bestClauseCut));
    if (shortened.length > prefixEnd && shortened.length <= maxLength) {
      return shortened;
    }
  }

  // Fallback: word boundary <= maxLength with no dangling connector word or punctuation.
  const limit = Math.min(cleaned.length, maxLength);
  let cut = limit;
  if (cut < cleaned.length && cleaned[cut] !== ' ') {
    const lastSpace = cleaned.lastIndexOf(' ', limit);
    if (lastSpace > prefixEnd) {
      cut = lastSpace;
    }
  }
  const wordShortened = stripDangling(cleaned.slice(0, cut));
  if (wordShortened.length > prefixEnd && wordShortened.length <= maxLength) {
    return wordShortened;
  }

  return cleaned
    .slice(0, maxLength)
    .replace(/[,;:\s-]+$/, '')
    .trimEnd();
}

function cleanCommitLine(rawLine: string): string {
  let line = rawLine.trim();
  line = line.replace(/^`+([^`]+)`+$/, '$1').trim();
  line = line.replace(/^["'](.+)["']$/, '$1').trim();
  const prefixMatch = /^([A-Za-z]+)(\([a-z0-9._/-]+\))?(!)?:[ \t]*(.+)$/i.exec(line);
  if (prefixMatch?.[1] && prefixMatch[4]) {
    const type = prefixMatch[1].toLowerCase();
    const scope = prefixMatch[2] ?? '';
    const bang = prefixMatch[3] ?? '';
    const subject = prefixMatch[4].replace(/[ \t]+/g, ' ').trim();
    return `${type}${scope}${bang}: ${subject}`;
  }
  return line;
}

function normalizeCommitPostProcess(raw: string, includeBody: boolean): PostProcessResult {
  const stripped = stripOuterFence(raw).replace(/\r\n?/g, '\n').trim();
  if (!stripped) {
    return {
      ok: false,
      reason: 'Empty commit message.',
      retryHint:
        'Return only one Conventional Commit subject (<= 72 characters, e.g. "fix: handle empty diff cleanly") without markdown.',
      fallbackText: '',
    };
  }

  const lines = stripped
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let subjectIndex = -1;
  let subject = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const candidate = cleanCommitLine(line);
    if (CONVENTIONAL_COMMIT_REGEX.test(candidate)) {
      subject = candidate;
      subjectIndex = i;
      break;
    }
  }

  if (subjectIndex === -1) {
    const fallbackLine = cleanCommitLine(lines[0] ?? stripped);
    return {
      ok: false,
      reason: 'Output did not match Conventional Commit format.',
      retryHint:
        'Return only a Conventional Commit subject (<= 72 characters) starting with feat, fix, docs, refactor, test, perf, build, ci, style, or chore followed by ": " and an imperative summary.',
      fallbackText: shortenCommitSubject(fallbackLine, MAX_COMMIT_SUBJECT_LENGTH),
    };
  }

  const bodyLines = lines.slice(subjectIndex + 1, subjectIndex + 5);
  if (subject.length > MAX_COMMIT_SUBJECT_LENGTH) {
    const shortened = shortenCommitSubject(subject, MAX_COMMIT_SUBJECT_LENGTH);
    const fallbackText =
      includeBody && bodyLines.length > 0 ? `${shortened}\n\n${bodyLines.join('\n')}` : shortened;
    return {
      ok: false,
      reason: `Commit subject exceeded ${MAX_COMMIT_SUBJECT_LENGTH} characters (${subject.length}).`,
      retryHint:
        'Shorten the first line to 72 characters or fewer while keeping the Conventional Commit prefix (type: imperative summary).',
      fallbackText,
    };
  }

  if (!includeBody) {
    return {
      ok: true,
      text: subject,
      normalized: subject !== raw.trim(),
    };
  }

  const full = bodyLines.length > 0 ? `${subject}\n\n${bodyLines.join('\n')}` : subject;
  return {
    ok: true,
    text: full,
    normalized: full !== raw.trim(),
  };
}

function buildContextOrFallback(
  input: WorkflowPromptInput,
  fallbackLabel: string,
  fallbackBody: string | undefined,
  fallbackLang?: string,
): string {
  const parts: string[] = [];
  if (input.formattedContext.trim()) {
    parts.push(input.formattedContext.trim());
  } else if (fallbackBody !== undefined && fallbackBody.trim() !== '') {
    parts.push(fenceBlock(fallbackLabel, fallbackBody, fallbackLang));
  }
  return parts.join('\n\n');
}

const explainSpec: WorkflowSpec = {
  id: 'explain',
  title: 'Explain code',
  slashCommand: 'explain',
  description: 'Explain the selected code or a concept',
  exposeInParticipant: true,
  outputFormat: 'markdown',
  defaultDelivery: 'chat',
  saveToHistory: true,
  supportsMapReduce: false,
  requiredContextKinds: ['selection', 'excerpt'],
  buildPrompt: (input) => {
    const system =
      `${BASE_RULES} Explain the code or concept clearly. ` +
      'Lead with a one-sentence summary, then the key details as short bullets.';
    const parts: string[] = [];
    const contextText = buildContextOrFallback(
      input,
      'Selected code',
      input.selection,
      input.languageId,
    );
    if (contextText) parts.push(contextText);
    parts.push(input.prompt.trim() === '' ? 'Explain the selected code.' : input.prompt.trim());
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return {
        ok: false,
        reason: 'Empty explanation.',
        retryHint: 'Lead with a one-sentence summary, then list key details as short bullets.',
        fallbackText: '',
      };
    }
    return { ok: true, text: trimmed, normalized: false };
  },
  followUps: [
    { id: 'explain-doc', label: 'Document selection', workflowId: 'doc', when: 'has-selection' },
    {
      id: 'explain-tests',
      label: 'Generate unit tests',
      workflowId: 'tests',
      when: 'has-selection',
    },
  ],
};

const docSpec: WorkflowSpec = {
  id: 'doc',
  title: 'Document selection',
  slashCommand: 'doc',
  description: 'Generate a documentation comment for the selection',
  exposeInParticipant: true,
  outputFormat: 'code',
  defaultDelivery: 'chat',
  saveToHistory: false,
  supportsMapReduce: false,
  requiredContextKinds: ['selection', 'excerpt'],
  buildPrompt: (input) => {
    const system =
      input.languageId === 'swift'
        ? 'Write a single-line Swift documentation comment starting with "/// " for the selected declaration. If it is a function that returns a value, summarize what it returns (e.g. "/// Returns ..."). If it is a void function, type, or property, summarize what it does or represents. Return only the /// comment line without code fences or repeating the declaration.'
        : input.languageId === 'python'
          ? 'Write a concise Python docstring wrapped in triple quotes (""") for the selected code. Return only the docstring itself, without code fences and without repeating the def, class, or function body.'
          : 'Write a documentation comment in the language of the selected code. Return only the comment itself, ready to paste immediately above the declaration, without code fences and without repeating the code or signature.';
    const parts: string[] = [];
    if (input.selection !== undefined && input.selection.trim() !== '') {
      parts.push(fenceBlock('Code to document', input.selection, input.languageId));
    } else if (input.formattedContext.trim()) {
      parts.push(input.formattedContext.trim());
    }
    if (input.prompt.trim() !== '') {
      parts.push(input.prompt.trim());
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw, input) => {
    const cleaned = stripOuterFence(raw).replace(/\r\n?/g, '\n').trim();
    if (!cleaned || cleaned.includes('```')) {
      return {
        ok: false,
        reason: 'Documentation reply was empty or contained unstripped code fences.',
        retryHint: 'Return only the documentation comment itself without markdown fences or prose.',
        fallbackText: cleaned,
      };
    }
    if (input.languageId === 'swift') {
      const docLines = cleaned
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('///'));
      if (docLines.length > 0) {
        const collapsed = `/// ${docLines
          .map((line) => line.replace(/^\/\/\/\s*/, '').trim())
          .filter(Boolean)
          .join(' ')}`;
        return {
          ok: true,
          text: collapsed,
          normalized: collapsed !== raw.trim(),
        };
      }
      if (cleaned.startsWith('/**') && cleaned.endsWith('*/')) {
        return { ok: true, text: cleaned, normalized: cleaned !== raw.trim() };
      }
      return {
        ok: false,
        reason: 'Swift doc comment did not start with ///.',
        retryHint: 'Return only a single-line Swift documentation comment starting with "/// ".',
        fallbackText: cleaned,
      };
    }
    return {
      ok: true,
      text: cleaned,
      normalized: cleaned !== raw.trim(),
    };
  },
  followUps: [
    { id: 'doc-explain', label: 'Explain selection', workflowId: 'explain', when: 'has-selection' },
    { id: 'doc-tests', label: 'Generate unit tests', workflowId: 'tests', when: 'has-selection' },
  ],
};

const commitSpec: WorkflowSpec = {
  id: 'commit',
  title: 'Draft commit message',
  slashCommand: 'commit',
  description: 'Write a Conventional Commit message from staged changes',
  exposeInParticipant: true,
  outputFormat: 'text',
  defaultDelivery: 'chat',
  saveToHistory: false,
  supportsMapReduce: true,
  requiredContextKinds: ['stagedDiff'],
  maxOutputTokensCap: 256,
  buildPrompt: (input) => {
    const system = input.includeCommitBody
      ? `${BASE_RULES} Write a Conventional Commit message based on the diff. ` +
        'Line 1 must be a subject (<= 72 chars) starting with feat, fix, docs, refactor, test, perf, build, ci, style, or chore followed by a colon and imperative verb. ' +
        'Follow with a blank line and 2-4 concise bullet points. Return plain text without markdown code fences.'
      : `${BASE_RULES} Write one Conventional Commit subject (<= 72 characters) based on the diff. ` +
        'Start with feat, fix, docs, refactor, test, perf, build, ci, style, or chore followed by a colon. ' +
        'Use an imperative verb. State the direction of the change and relevant values. ' +
        'Example: fix: increase retry limit from 1 to 3. Return only the subject without markdown.';
    const parts: string[] = [];
    if (input.diff !== undefined) {
      parts.push(fenceBlock('Staged diff', input.diff, 'diff'));
    } else if (input.formattedContext.trim()) {
      parts.push(input.formattedContext.trim());
    } else {
      parts.push(fenceBlock('Staged diff', '', 'diff'));
    }
    if (input.prompt.trim() !== '') {
      parts.push(`Additional context: ${input.prompt.trim()}`);
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw, input) => normalizeCommitPostProcess(raw, Boolean(input.includeCommitBody)),
  followUps: [
    {
      id: 'commit-regen',
      label: 'Regenerate commit message',
      workflowId: 'commit',
      when: 'has-diff',
    },
    {
      id: 'commit-review',
      label: 'Review staged changes',
      workflowId: 'review',
      when: 'has-diff',
    },
  ],
};

const fixSpec: WorkflowSpec = {
  id: 'fix',
  title: 'Fix diagnostic',
  slashCommand: 'fix',
  description: 'Propose a fix for the diagnostic at the cursor',
  exposeInParticipant: true,
  outputFormat: 'code',
  defaultDelivery: 'proposal',
  saveToHistory: false,
  supportsMapReduce: false,
  requiredContextKinds: ['diagnostics', 'excerpt', 'outline'],
  buildPrompt: (input) => {
    const tags =
      input.editTags ??
      pickEditTags(`${input.formattedContext}\n${input.selection ?? ''}\n${input.prompt}`);
    const system =
      `${BASE_RULES} Fix the reported diagnostic using the surrounding code and outline. ` +
      `Reply using exactly <${tags.edit}>replacement</${tags.edit}> containing only the complete fixed code for the target span. ` +
      'Do not include markdown code fences or prose outside the edit tags.';
    const parts: string[] = [];
    if (input.formattedContext.trim()) {
      parts.push(input.formattedContext.trim());
    }
    if (input.selection !== undefined && input.selection.trim() !== '') {
      parts.push(
        `Target span (${input.languageId ?? 'code'}):\n<${tags.sel}>${input.selection}</${tags.sel}>`,
      );
    }
    if (input.prompt.trim() !== '') {
      parts.push(`Diagnostic / task: ${input.prompt.trim()}`);
    }
    parts.push(`Write only the fixed replacement wrapped in <${tags.edit}> and </${tags.edit}>.`);
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw, input) => {
    const tags =
      input.editTags ??
      pickEditTags(`${input.formattedContext}\n${input.selection ?? ''}\n${input.prompt}`);
    const cleaned = stripOuterFence(raw).replace(/\r\n?/g, '\n').trim();
    const pattern = new RegExp(`^<${tags.edit}>([\\s\\S]*)<\\/${tags.edit}>$`);
    const match = pattern.exec(cleaned);
    if (match?.[1] === undefined) {
      return {
        ok: false,
        reason: `Missing or incomplete <${tags.edit}>...</${tags.edit}> tags.`,
        retryHint: `Reply using only <${tags.edit}>fixed code</${tags.edit}> with no markdown fences or extra text.`,
        fallbackText: cleaned,
      };
    }
    return {
      ok: true,
      text: match[1].replace(/^\n|\n$/g, ''),
      normalized: true,
      metadata: { editTag: tags.edit },
    };
  },
  followUps: [
    {
      id: 'fix-explain-error',
      label: 'Explain error',
      workflowId: 'explain-error',
      when: 'has-diagnostics',
    },
    { id: 'fix-tests', label: 'Generate unit tests', workflowId: 'tests', when: 'has-selection' },
  ],
};

const reviewSpec: WorkflowSpec = {
  id: 'review',
  title: 'Review staged changes',
  slashCommand: 'review',
  description: 'Review staged changes for bugs, risks, and edge cases',
  exposeInParticipant: true,
  outputFormat: 'markdown',
  defaultDelivery: 'chat',
  saveToHistory: false,
  supportsMapReduce: true,
  requiredContextKinds: ['stagedDiff'],
  buildPrompt: (input) => {
    const system =
      `${BASE_RULES} Review the staged diff for concrete bugs, regressions, security issues, and edge cases. ` +
      'Each line in the diff begins with its 1-based new-file line number (e.g. L14+ or L14 ); removed lines begin with -. ' +
      'Format each finding as a bullet using the actual File path from the hunk header and the integer line number, for example: - `src/app.ts:14` [bug] Division by zero when list is empty. ' +
      'Use tags [bug], [risk], or [edge-case] and skip style nitpicks. ' +
      'ONLY if there are zero issues across the entire diff, reply with the single line: "No issues found in staged changes." Never append that line after a finding.';
    const parts: string[] = [];
    if (input.diff !== undefined) {
      const annotated = annotateDiffWithLineNumbers(input.diff);
      parts.push(fenceBlock('Staged diff', annotated, 'diff'));
    } else if (input.formattedContext.trim()) {
      parts.push(input.formattedContext.trim());
    } else {
      parts.push(fenceBlock('Staged diff', '', 'diff'));
    }
    if (input.prompt.trim() !== '') {
      parts.push(`Review focus: ${input.prompt.trim()}`);
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    let sanitized = stripInjectedMarkdownLinks(raw.replace(/\r\n?/g, '\n')).trim();
    if (!sanitized) {
      return {
        ok: false,
        reason: 'Empty review output.',
        retryHint:
          'Report concrete findings using the actual file path and line number (e.g. - `src/app.ts:14` [bug] ...), or reply "No issues found in staged changes."',
        fallbackText: '',
      };
    }
    const hasTag = /\[(?:bug|risk|edge-case)\]/i.test(sanitized);
    if (hasTag) {
      sanitized = sanitized
        .split('\n')
        .filter(
          (line) =>
            !/^\s*no issues found(?: in (?:staged changes|the (?:first \d+ of \d+ )?reviewed chunks))?\.?\s*$/i.test(
              line,
            ),
        )
        .join('\n')
        .trim();
    }
    const hasNoIssues =
      /^no issues found(?: in (?:staged changes|the (?:first \d+ of \d+ )?reviewed chunks))?\.?$/i.test(
        sanitized,
      );
    const hasPlaceholder = /\bfile:(?:L?\d+|line)\b/i.test(sanitized);
    const hasFileRef =
      !hasPlaceholder &&
      /(?:`[^`\n]+\.[A-Za-z0-9]+(?::\d+)?`|(?:^|[\s*-])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]+:\d+)/m.test(
        sanitized,
      );
    if (!hasNoIssues && !hasFileRef) {
      return {
        ok: false,
        reason: 'Review output lacked concrete file:line references or explicit no-issues phrase.',
        retryHint:
          'Replace generic placeholders with the actual file path from the "File: ..." line and integer line number (e.g. - `src/app.ts:14` [bug] ...), and do not include "No issues found in staged changes." when reporting findings.',
        fallbackText: sanitized,
      };
    }
    return {
      ok: true,
      text: sanitized,
      normalized: sanitized !== raw.trim(),
    };
  },
  followUps: [
    {
      id: 'review-commit',
      label: 'Draft commit message',
      workflowId: 'commit',
      when: 'has-diff',
    },
  ],
};

const testsSpec: WorkflowSpec = {
  id: 'tests',
  title: 'Generate unit tests',
  slashCommand: 'tests',
  description: 'Generate unit tests for the selected code or file',
  exposeInParticipant: true,
  outputFormat: 'code',
  defaultDelivery: 'untitled',
  saveToHistory: false,
  supportsMapReduce: false,
  requiredContextKinds: ['selection', 'excerpt', 'outline'],
  buildPrompt: (input) => {
    const framework = testFrameworkForLanguage(
      input.languageId,
      `${input.formattedContext}\n${input.selection ?? ''}`,
    );
    const system =
      `${BASE_RULES} Write at most 4 boundary-focused unit test cases for the provided code using ${framework}. ` +
      'On every assertion line, add a short trailing comment tracing the computation step-by-step (for example: // -1 < min, so min). ' +
      'Return only runnable test code without markdown fences or prose.';
    const parts: string[] = [];
    const contextText = buildContextOrFallback(
      input,
      'Code to test',
      input.selection,
      input.languageId,
    );
    if (contextText) parts.push(contextText);
    if (input.prompt.trim() !== '') {
      parts.push(input.prompt.trim());
    } else if (!contextText) {
      parts.push('Write unit tests for the selected target.');
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    const cleaned = stripOuterFence(raw).replace(/\r\n?/g, '\n').trim();
    if (!cleaned || cleaned.includes('```')) {
      return {
        ok: false,
        reason: 'Test output was empty or contained unstripped markdown fences.',
        retryHint: 'Return only runnable unit test code with no markdown fences or prose.',
        fallbackText: cleaned,
      };
    }
    const hasTestConstruct =
      /\b(?:test|it|describe)\s*\(|\bfunc\s+test|\bdef\s+test_|#\[test\]|\bfunc\s+Test|\b@Test\b/.test(
        cleaned,
      );
    if (!hasTestConstruct) {
      return {
        ok: false,
        reason: 'Output did not contain recognizable unit test declarations.',
        retryHint:
          'Return runnable unit test code (e.g. describe/it/test, func test..., def test_..., #[test], or func Test...).',
        fallbackText: cleaned,
      };
    }
    return {
      ok: true,
      text: cleaned,
      normalized: cleaned !== raw.trim(),
    };
  },
  followUps: [
    {
      id: 'tests-explain',
      label: 'Explain selection',
      workflowId: 'explain',
      when: 'has-selection',
    },
  ],
};

const nameSpec: WorkflowSpec = {
  id: 'name',
  title: 'Suggest names',
  slashCommand: 'name',
  description: 'Suggest identifier names matching project conventions',
  exposeInParticipant: true,
  outputFormat: 'markdown',
  defaultDelivery: 'chat',
  saveToHistory: false,
  supportsMapReduce: false,
  requiredContextKinds: ['selection', 'excerpt'],
  maxOutputTokensCap: 384,
  buildPrompt: (input) => {
    const convention = namingConventionForLanguage(input.languageId);
    const system =
      `${BASE_RULES} Suggest 5 clear identifier names following ${convention}. ` +
      'Format as a numbered list (1. to 5.) with each candidate in backticks followed by a 1-line rationale.';
    const parts: string[] = [];
    const contextText = buildContextOrFallback(
      input,
      'Code context',
      input.selection,
      input.languageId,
    );
    if (contextText) parts.push(contextText);
    parts.push(
      input.prompt.trim() === ''
        ? 'Suggest 5 better names for the highlighted identifier or symbol.'
        : input.prompt.trim(),
    );
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    const trimmed = stripInjectedMarkdownLinks(raw.replace(/\r\n?/g, '\n')).trim();
    const listItems = trimmed
      .split('\n')
      .filter((line) => /^[ \t]*(?:\d+[.)]|[-*])[ \t]+\S+/.test(line));
    if (listItems.length < 2) {
      return {
        ok: false,
        reason: 'Expected at least 2 bulleted or numbered name candidates.',
        retryHint:
          'Return a numbered list of 5 identifier candidates, each with a 1-line rationale.',
        fallbackText: trimmed,
      };
    }
    return {
      ok: true,
      text: trimmed,
      normalized: trimmed !== raw.trim(),
    };
  },
  followUps: [
    { id: 'name-doc', label: 'Document selection', workflowId: 'doc', when: 'has-selection' },
  ],
};

const explainErrorSpec: WorkflowSpec = {
  id: 'explain-error',
  title: 'Explain error',
  slashCommand: 'explain-error',
  description: 'Explain a diagnostic or terminal error and how to fix it',
  exposeInParticipant: true,
  outputFormat: 'markdown',
  defaultDelivery: 'chat',
  saveToHistory: false,
  supportsMapReduce: false,
  requiredContextKinds: ['diagnostics', 'terminal', 'selection'],
  buildPrompt: (input) => {
    const system =
      `${BASE_RULES} Explain the error or diagnostic using three concise sections: ` +
      '**Cause**, **Where to look**, and **Fix**. Never invent symbols or stack frames not shown.';
    const parts: string[] = [];
    const contextText = buildContextOrFallback(
      input,
      'Error context',
      input.selection,
      input.languageId,
    );
    if (contextText) parts.push(contextText);
    if (input.prompt.trim() !== '') {
      parts.push(input.prompt.trim());
    } else if (!contextText) {
      parts.push('Explain the active error and how to fix it.');
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    const trimmed = stripInjectedMarkdownLinks(raw.replace(/\r\n?/g, '\n')).trim();
    if (!trimmed) {
      return {
        ok: false,
        reason: 'Empty error explanation.',
        retryHint: 'Provide **Cause**, **Where to look**, and **Fix** sections.',
        fallbackText: '',
      };
    }
    return { ok: true, text: trimmed, normalized: trimmed !== raw.trim() };
  },
  followUps: [
    { id: 'error-fix', label: 'Propose fix', workflowId: 'fix', when: 'has-diagnostics' },
  ],
};

const summarizeSpec: WorkflowSpec = {
  id: 'summarize',
  title: 'Summarize file',
  slashCommand: 'summarize',
  description: 'Summarize a file’s purpose, key symbols, and dependencies',
  exposeInParticipant: true,
  outputFormat: 'markdown',
  defaultDelivery: 'chat',
  saveToHistory: true,
  supportsMapReduce: true,
  requiredContextKinds: ['file', 'excerpt', 'outline'],
  buildPrompt: (input) => {
    const system =
      `${BASE_RULES} Summarize the file concisely: lead with a 1-sentence purpose, ` +
      'then list **Key symbols** (the exact names of exported functions, classes, types, or methods—not parameter names) and **Dependencies / side effects**. Only cite symbols present in the context.';
    const parts: string[] = [];
    const contextText = buildContextOrFallback(
      input,
      input.fileName ? `Source file ${input.fileName}` : 'Source code',
      input.selection,
      input.languageId,
    );
    if (contextText) parts.push(contextText);
    if (input.prompt.trim() !== '') {
      parts.push(input.prompt.trim());
    } else if (!contextText) {
      parts.push('Summarize this file.');
    }
    return { system, user: parts.join('\n\n') };
  },
  postProcess: (raw) => {
    const trimmed = stripInjectedMarkdownLinks(raw.replace(/\r\n?/g, '\n')).trim();
    if (!trimmed) {
      return {
        ok: false,
        reason: 'Empty summary.',
        retryHint:
          'Summarize with a one-sentence purpose, **Key symbols**, and **Dependencies / side effects**.',
        fallbackText: '',
      };
    }
    return { ok: true, text: trimmed, normalized: trimmed !== raw.trim() };
  },
  followUps: [
    { id: 'summarize-tests', label: 'Generate unit tests', workflowId: 'tests', when: 'always' },
  ],
};

export const WORKFLOW_SPECS: Readonly<Record<WorkflowId, WorkflowSpec>> = {
  explain: explainSpec,
  doc: docSpec,
  commit: commitSpec,
  fix: fixSpec,
  review: reviewSpec,
  tests: testsSpec,
  name: nameSpec,
  'explain-error': explainErrorSpec,
  summarize: summarizeSpec,
};

export const WORKFLOW_LIST: readonly WorkflowSpec[] = [
  explainSpec,
  docSpec,
  commitSpec,
  fixSpec,
  reviewSpec,
  testsSpec,
  nameSpec,
  explainErrorSpec,
  summarizeSpec,
];

export function getWorkflowSpec(id: string): WorkflowSpec | undefined {
  return Object.hasOwn(WORKFLOW_SPECS, id) ? WORKFLOW_SPECS[id as WorkflowId] : undefined;
}

export function buildFreeformChatMessages(
  prompt: string,
  formattedContext: string,
  selection?: string,
  languageId?: string,
  fileName?: string,
): ChatMessage[] {
  const parts: string[] = [];
  if (formattedContext.trim()) {
    parts.push(formattedContext.trim());
  } else if (selection !== undefined && selection.trim() !== '') {
    const label = fileName !== undefined ? `Selected code from ${fileName}` : 'Selected code';
    parts.push(fenceBlock(label, selection, languageId));
  }
  if (prompt.trim() !== '') {
    parts.push(prompt.trim());
  }
  return [
    { role: 'system', content: BASE_RULES },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

export function buildLegacyTurnMessages(ctx: LegacyTurnContext): ChatMessage[] {
  const spec = ctx.command ? getWorkflowSpec(ctx.command) : undefined;
  if (!spec) {
    return buildFreeformChatMessages(ctx.prompt, '', ctx.selection, ctx.languageId, ctx.fileName);
  }
  const promptPair = spec.buildPrompt({
    workflowId: spec.id,
    prompt: ctx.prompt,
    snapshot: {
      capturedAt: 0,
      fileName: ctx.fileName,
      languageId: ctx.languageId,
      selectionText: ctx.selection,
      hasStagedDiff: Boolean(ctx.diff?.trim()),
      hasUnstagedDiff: false,
      diagnosticCount: 0,
      items: [],
      warnings: [],
    },
    formattedContext: '',
    languageId: ctx.languageId,
    fileName: ctx.fileName,
    selection: ctx.selection,
    diff: ctx.diff,
  });
  return [
    { role: 'system', content: promptPair.system },
    { role: 'user', content: promptPair.user },
  ];
}

export function buildCommitChunkMapMessages(
  chunkContent: string,
  chunkLabel: string,
): ChatMessage[] {
  const annotated = annotateDiffWithLineNumbers(chunkContent);
  return [
    {
      role: 'system',
      content:
        `${BASE_RULES} Summarize what changed in this diff chunk in 1-2 short bullet points. ` +
        'Include specific symbols, files, and direction/value changes.',
    },
    {
      role: 'user',
      content: fenceBlock(`Diff chunk (${chunkLabel})`, annotated, 'diff'),
    },
  ];
}

export function buildCommitReduceMessages(
  combinedSummaries: string,
  prompt: string,
  includeBody = false,
): ChatMessage[] {
  const system = includeBody
    ? `${BASE_RULES} Combine these diff summaries into one Conventional Commit message. ` +
      `${COMMIT_TYPE_RULES} ` +
      'Line 1 MUST be <= 72 characters (type: imperative summary), followed by a blank line and 2-4 concise bullets.'
    : `${BASE_RULES} Combine these diff summaries into ONE Conventional Commit subject (<= 72 characters on the first line). ` +
      `${COMMIT_TYPE_RULES} ` +
      'Use an imperative verb and relevant values. Return only the single subject line without markdown.';
  const parts = [`Diff summaries:\n${combinedSummaries}`];
  if (prompt.trim()) parts.push(`Additional context: ${prompt.trim()}`);
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

export function buildReviewChunkMapMessages(
  chunkContent: string,
  chunkLabel: string,
): ChatMessage[] {
  const annotated = annotateDiffWithLineNumbers(chunkContent);
  return [
    {
      role: 'system',
      content:
        `${BASE_RULES} Inspect this diff chunk for bugs, regressions, security issues, and edge cases. ` +
        'Each added or context line begins with its 1-based new-file line number (e.g. L14+ or L14 ); removed lines begin with -. ' +
        'Format each finding using the actual File path and integer line number (e.g. - `src/app.ts:14` [bug] ...). ' +
        'ONLY if clean, reply "No issues in this chunk."',
    },
    {
      role: 'user',
      content: fenceBlock(`Diff chunk (${chunkLabel})`, annotated, 'diff'),
    },
  ];
}

export function buildReviewReduceMessages(
  combinedSummaries: string,
  prompt: string,
  partialCoverage?: { readonly processed: number; readonly available: number },
): ChatMessage[] {
  const isPartial =
    partialCoverage !== undefined && partialCoverage.processed < partialCoverage.available;
  const noIssuesInstruction = isPartial
    ? `ONLY if zero issues remain across these ${partialCoverage.processed} of ${partialCoverage.available} reviewed chunks, reply with the single line: "No issues found in the reviewed chunks." Never claim the entire staged diff was reviewed, and never append that line after a finding.`
    : 'ONLY if zero issues remain across all chunks, reply with the single line: "No issues found in staged changes." Never append that line after a finding.';
  const system =
    `${BASE_RULES} Deduplicate and combine these chunk review findings into a concise review. ` +
    'Keep concrete bullets with actual `path:line` and [bug], [risk], or [edge-case] tags. ' +
    noIssuesInstruction;
  const parts = [`Chunk findings:\n${combinedSummaries}`];
  if (prompt.trim()) parts.push(`Review focus: ${prompt.trim()}`);
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

export function buildSummarizeChunkMapMessages(
  chunkContent: string,
  chunkLabel: string,
  languageId?: string,
): ChatMessage[] {
  return [
    {
      role: 'system',
      content: `${BASE_RULES} Summarize this source chunk in 2-4 concise bullets covering its purpose, exported functions/classes/types by exact name, and side effects.`,
    },
    {
      role: 'user',
      content: fenceBlock(`Source chunk (${chunkLabel})`, chunkContent, languageId),
    },
  ];
}

export function buildSummarizeReduceMessages(
  combinedSummaries: string,
  fileName: string | undefined,
  prompt: string,
): ChatMessage[] {
  const system =
    `${BASE_RULES} Combine these section summaries into a cohesive file summary: ` +
    '1-sentence purpose, then **Key symbols** (exact names of exported functions, classes, and types) and **Dependencies / side effects**.';
  const header = fileName ? `Section summaries for ${fileName}:` : 'Section summaries:';
  const parts = [`${header}\n${combinedSummaries}`];
  if (prompt.trim()) parts.push(prompt.trim());
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}
