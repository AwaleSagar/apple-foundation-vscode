import { describe, expect, it } from 'vitest';
import type { ContextSnapshot } from '../context/types';
import {
  parsePromptMarkdown,
  parseUserPromptEntries,
  renderPromptTemplate,
  templateVarsFromSnapshot,
} from './promptLibrary';

describe('parsePromptMarkdown', () => {
  it('parses inline context array, quoted scalars, and CRLF line endings', () => {
    const raw = [
      '---',
      'name: "Security Check"',
      'title: "Security audit"',
      "description: 'Inspect input validation'",
      'format: markdown',
      'system: "Focus on injection and auth flaws."',
      'context: [selection, diagnostics]',
      '---',
      'Audit {{selection}} in {{fileName}}.',
    ].join('\r\n');

    const entry = parsePromptMarkdown(raw, 'ignored.md', '/ws/.localchat/prompts/ignored.md');
    expect(entry).toEqual({
      id: 'workspace:security-check',
      name: 'security-check',
      title: 'Security audit',
      description: 'Inspect input validation',
      origin: 'workspace-file',
      sourcePath: '/ws/.localchat/prompts/ignored.md',
      systemPrompt: 'Focus on injection and auth flaws.',
      template: 'Audit {{selection}} in {{fileName}}.',
      outputFormat: 'markdown',
      contextKinds: ['selection', 'diagnostics'],
    });
  });

  it('parses YAML bullet lists under contextKinds and falls back to filename', () => {
    const raw = [
      '---',
      'title: Review diff',
      'format: code',
      'contextKinds:',
      '  - stagedDiff',
      '  - outline',
      '  - unknownKind',
      '---',
      '',
      'Inspect {{diff}}',
    ].join('\n');

    const entry = parsePromptMarkdown(raw, 'diff_review.md');
    expect(entry).toBeDefined();
    expect(entry?.id).toBe('workspace:diff-review');
    expect(entry?.name).toBe('diff-review');
    expect(entry?.outputFormat).toBe('code');
    expect(entry?.contextKinds).toEqual(['stagedDiff', 'outline']);
    expect(entry?.template).toBe('Inspect {{diff}}');
  });

  it('rejects empty bodies and unclosed front matter', () => {
    expect(parsePromptMarkdown('---\ntitle: Empty\n---\n   \n', 'empty.md')).toBeUndefined();
    expect(parsePromptMarkdown('---\ntitle: Unclosed\nBody here', 'bad.md')).toBeUndefined();
    expect(parsePromptMarkdown('   \n  ', 'blank.md')).toBeUndefined();
  });

  it('accepts markdown prompt files without front matter', () => {
    const entry = parsePromptMarkdown('Explain edge cases in {{selection}}.', 'edge_cases.md');
    expect(entry).toEqual({
      id: 'workspace:edge-cases',
      name: 'edge-cases',
      title: 'Edge cases',
      description: 'Edge cases',
      origin: 'workspace-file',
      sourcePath: undefined,
      systemPrompt: undefined,
      template: 'Explain edge cases in {{selection}}.',
      outputFormat: 'markdown',
      contextKinds: undefined,
    });
  });
});

describe('parseUserPromptEntries', () => {
  it('validates user settings entries and deduplicates by normalized name', () => {
    const entries = parseUserPromptEntries([
      {
        name: 'My Prompt',
        prompt: 'Check {{input}}',
        format: 'text',
        context: ['selection', 'bogus'],
      },
      {
        name: 'my-prompt',
        prompt: 'Duplicate should be ignored',
      },
      {
        name: 'missing-body',
        prompt: '   ',
      },
      null,
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      id: 'user:my-prompt',
      name: 'my-prompt',
      title: 'My prompt',
      description: 'My prompt',
      origin: 'user-setting',
      systemPrompt: undefined,
      template: 'Check {{input}}',
      outputFormat: 'text',
      contextKinds: ['selection'],
    });
  });
});

describe('renderPromptTemplate', () => {
  it('performs single-pass replacement without re-expanding placeholders inside injected values', () => {
    const rendered = renderPromptTemplate(
      'File: {{fileName}} ({{languageId}})\nCode:\n{{selection}}\nDiag:\n{{diagnostics}}\nDiff:\n{{diff}}\nTerm:\n{{terminal}}\nAsk:\n{{input}}',
      {
        fileName: 'app.ts',
        languageId: 'typescript',
        selection: 'const s = "{{input}} {{diff}}";',
        diagnostics: 'Error on line 1',
        diff: '+line',
        terminal: 'exit 1',
        input: 'Make it safe',
      },
    );

    expect(rendered).toContain('const s = "{{input}} {{diff}}";');
    expect(rendered).toContain('File: app.ts (typescript)');
    expect(rendered).toContain('Ask:\nMake it safe');
  });

  it('extracts template variables cleanly from ContextSnapshot', () => {
    const snapshot: ContextSnapshot = {
      capturedAt: 1,
      fileName: 'a.ts',
      languageId: 'typescript',
      selectionText: 'sel()',
      hasStagedDiff: true,
      hasUnstagedDiff: false,
      diagnosticCount: 1,
      items: [
        {
          id: 'auto:diagnostics:cursor',
          kind: 'diagnostics',
          source: 'auto',
          label: 'Cursor diagnostics',
          content: 'L1: error',
          priority: 820,
          pinned: false,
          enabled: true,
          truncatable: false,
          estimatedTokens: 9,
        },
        {
          id: 'auto:stagedDiff',
          kind: 'stagedDiff',
          source: 'auto',
          label: 'Staged diff',
          content: '+added',
          priority: 340,
          pinned: false,
          enabled: true,
          truncatable: true,
          estimatedTokens: 6,
        },
      ],
      warnings: [],
    };
    const vars = templateVarsFromSnapshot(snapshot, 'check');
    expect(vars).toEqual({
      selection: 'sel()',
      fileName: 'a.ts',
      languageId: 'typescript',
      diagnostics: 'L1: error',
      diff: '+added',
      terminal: undefined,
      input: 'check',
    });
  });
});
