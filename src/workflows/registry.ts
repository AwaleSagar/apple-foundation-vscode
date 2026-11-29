import type * as vscode from 'vscode';
import {
  type ContextItem,
  type ContextKind,
  type ContextSnapshot,
  computeBudgetWindow,
  formatContextItems,
  type PackedContext,
  packContext,
} from '../context';
import { type HistoryTurn, prependHistory } from '../core/history';
import type { ChatMessage, NativeClient } from '../native/client';
import {
  DEFAULT_MAX_CHUNKS,
  type DocumentSymbolRange,
  mapReduce,
  splitIntoChunks,
} from './chunking';
import { renderPromptTemplate, templateVarsFromSnapshot } from './promptLibrary';
import type { PromptLibraryService } from './promptLoader';
import {
  BASE_RULES,
  buildCommitChunkMapMessages,
  buildCommitReduceMessages,
  buildFreeformChatMessages,
  buildReviewChunkMapMessages,
  buildReviewReduceMessages,
  buildSummarizeChunkMapMessages,
  buildSummarizeReduceMessages,
  getWorkflowSpec,
  pickEditTags,
  WORKFLOW_LIST,
} from './prompts';
import type {
  FollowUpAction,
  OutputFormat,
  PostProcessResult,
  PromptLibraryEntry,
  SlashCommandInfo,
  WorkflowId,
  WorkflowPromptInput,
  WorkflowResult,
  WorkflowRunOptions,
  WorkflowSpec,
} from './types';

export interface WorkflowClient {
  readonly generate: NativeClient['generate'];
  readonly status?: NativeClient['status'] | undefined;
  readonly count?: NativeClient['count'] | undefined;
}

export interface ContextMaterializer {
  materializeChip(
    item: ContextItem,
    options?: { readonly token?: vscode.CancellationToken | undefined },
  ): Promise<ContextItem>;
}

export interface WorkflowRegistryDependencies {
  readonly contextCollector?: ContextMaterializer | undefined;
  readonly promptLibrary?: PromptLibraryService | undefined;
}

const BUFFERED_WORKFLOWS = new Set<WorkflowId>(['doc', 'commit', 'fix', 'review', 'tests', 'name']);

function normalizeLimits(
  limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number },
  maxOutputCap?: number,
): { readonly maxContextTokens: number; readonly maxOutputTokens: number } {
  const maxContextTokens =
    limits.maxContextTokens > 0 ? limits.maxContextTokens : Number.MAX_SAFE_INTEGER;
  const maxOutputTokens =
    maxOutputCap !== undefined
      ? Math.min(limits.maxOutputTokens, maxOutputCap)
      : limits.maxOutputTokens;
  return { maxContextTokens, maxOutputTokens };
}

function inferTemplateContextKinds(template: string): ContextKind[] {
  const kinds: ContextKind[] = [];
  if (template.includes('{{selection}}')) kinds.push('selection');
  if (template.includes('{{diagnostics}}')) kinds.push('diagnostics');
  if (template.includes('{{diff}}')) kinds.push('stagedDiff');
  if (template.includes('{{terminal}}')) kinds.push('terminal');
  return kinds;
}

function parseTopLevelSymbolsFromOutline(outlineText: string): DocumentSymbolRange[] {
  const ranges: DocumentSymbolRange[] = [];
  for (const line of outlineText.split('\n')) {
    // Top-level symbols in formatSymbolOutline have zero leading indentation.
    if (!line || line.startsWith(' ')) continue;
    const match = /^[A-Za-z]+ (.+?)(?: \([^)]*\))? \(L(\d+)(?:-L(\d+))?\)/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const startLine = Number.parseInt(match[2], 10);
    const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
    if (Number.isFinite(startLine) && Number.isFinite(endLine) && endLine >= startLine) {
      ranges.push({ name: match[1].trim(), startLine, endLine });
    }
  }
  return ranges;
}

function filterFollowUps(
  followUps: readonly FollowUpAction[],
  snapshot: ContextSnapshot,
): FollowUpAction[] {
  const hasSelection = Boolean(snapshot.selectionText?.trim());
  const hasDiff = snapshot.hasStagedDiff || snapshot.hasUnstagedDiff;
  const hasDiagnostics = snapshot.diagnosticCount > 0;
  return followUps.filter((action) => {
    switch (action.when) {
      case 'has-selection':
        return hasSelection;
      case 'has-diff':
        return hasDiff;
      case 'has-diagnostics':
        return hasDiagnostics;
      default:
        return true;
    }
  });
}

function computeTokensPerSec(text: string, totalMs: number): number | undefined {
  if (!text || totalMs <= 0) return undefined;
  const estimatedTokens = Math.max(1, Math.round(Buffer.byteLength(text, 'utf8') / 4));
  return Math.round((estimatedTokens / (totalMs / 1000)) * 10) / 10;
}

function mergeItems(
  baseItems: readonly ContextItem[],
  extraItems: readonly ContextItem[] | undefined,
): ContextItem[] {
  if (!extraItems || extraItems.length === 0) return [...baseItems];
  const byId = new Map<string, ContextItem>();
  for (const item of baseItems) byId.set(item.id, item);
  for (const item of extraItems) byId.set(item.id, item);
  return [...byId.values()];
}

function shouldAutoEnableTerminalForExplainError(items: readonly ContextItem[]): boolean {
  const hasDiagnostics = items.some(
    (item) => item.kind === 'diagnostics' && item.content.trim() !== '',
  );
  if (!hasDiagnostics) return true;
  return items.some(
    (item) =>
      item.kind === 'terminal' &&
      item.meta?.kind === 'terminal' &&
      item.meta.exitCode !== undefined &&
      item.meta.exitCode !== 0,
  );
}

export class WorkflowRegistry {
  private readonly contextCollector?: ContextMaterializer | undefined;
  private readonly promptLibrary?: PromptLibraryService | undefined;

  constructor(
    private readonly client: WorkflowClient,
    deps: WorkflowRegistryDependencies = {},
  ) {
    this.contextCollector = deps.contextCollector;
    this.promptLibrary = deps.promptLibrary;
  }

  get(id: string): WorkflowSpec | undefined {
    return getWorkflowSpec(id);
  }

  listWorkflows(): readonly WorkflowSpec[] {
    return WORKFLOW_LIST;
  }

  listSlashCommands(): SlashCommandInfo[] {
    const builtins: SlashCommandInfo[] = WORKFLOW_LIST.map((spec) => ({
      id: spec.id,
      command: spec.slashCommand,
      title: spec.title,
      description: spec.description,
      source: 'builtin',
    }));
    const custom: SlashCommandInfo[] = (this.promptLibrary?.entries ?? []).map((entry) => ({
      id: entry.id,
      command: entry.name,
      title: entry.title,
      description: entry.description,
      source: entry.origin,
    }));
    return [...builtins, ...custom];
  }

  resolveCustomPrompt(idOrName: string): PromptLibraryEntry | undefined {
    return this.promptLibrary?.getEntry(idOrName);
  }

  async run(options: WorkflowRunOptions, token: vscode.CancellationToken): Promise<WorkflowResult> {
    if (token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }

    const spec = options.workflowId ? getWorkflowSpec(options.workflowId) : undefined;
    if (options.workflowId && !spec) {
      throw new Error(`Unknown workflow: ${options.workflowId}`);
    }
    const customEntry = spec ? undefined : options.customEntry;
    const promptText = options.prompt ?? '';

    const requiredKinds = spec
      ? spec.requiredContextKinds
      : customEntry
        ? (customEntry.contextKinds ?? inferTemplateContextKinds(customEntry.template))
        : [];
    const requiredSet = new Set<ContextKind>(requiredKinds);

    // 1. Merge and materialize required context items.
    let items = mergeItems(options.snapshot.items, options.extraItems);
    if (this.contextCollector && requiredSet.size > 0) {
      const materialized: ContextItem[] = [];
      for (const item of items) {
        if (token.isCancellationRequested) throw new Error('Cancelled.');
        if ((requiredSet.has(item.kind) || item.pinned) && item.lazy === true) {
          materialized.push(await this.contextCollector.materializeChip(item, { token }));
        } else {
          materialized.push(item);
        }
      }
      // Materialize required `file` or `stagedDiff` items if absent from a passive snapshot.
      for (const kind of requiredSet) {
        if (
          (kind === 'file' || kind === 'stagedDiff') &&
          !materialized.some((item) => item.kind === kind)
        ) {
          if (token.isCancellationRequested) throw new Error('Cancelled.');
          const synthetic: ContextItem = {
            id: `auto:${kind}`,
            kind,
            source: 'workflow',
            label: kind === 'stagedDiff' ? 'Staged diff' : (options.snapshot.fileName ?? 'File'),
            content: '',
            languageId: kind === 'stagedDiff' ? 'diff' : options.snapshot.languageId,
            filePath: options.snapshot.filePath,
            uri: options.snapshot.activeUri,
            priority: 860,
            pinned: false,
            enabled: true,
            truncatable: true,
            lazy: true,
            estimatedTokens: 0,
          };
          const loaded = await this.contextCollector.materializeChip(synthetic, { token });
          if (loaded.content.trim()) {
            materialized.push(loaded);
          }
        }
      }
      items = materialized;
    }

    // 2. Auto-enable required kinds for workflows/custom prompts while leaving free-form items untouched.
    if (spec || customEntry) {
      const allowTerminalForError =
        spec?.id === 'explain-error' ? shouldAutoEnableTerminalForExplainError(items) : true;
      items = items.map((item) => {
        if (item.kind === 'terminal' && spec?.id === 'explain-error' && !allowTerminalForError) {
          return item;
        }
        const shouldEnable = item.enabled || item.pinned || requiredSet.has(item.kind);
        if (!shouldEnable || (item.lazy === true && !item.content.trim())) {
          return item;
        }
        return item.enabled ? item : { ...item, enabled: true };
      });
    }

    const effectiveSnapshot: ContextSnapshot = {
      ...options.snapshot,
      items,
    };

    // 3. Validate pre-conditions for workflows that require specific inputs.
    this.validateWorkflowInputs(spec, effectiveSnapshot, promptText);

    // 4. Normalize limits and prepare context packing.
    const limits = normalizeLimits(options.limits, spec?.maxOutputTokensCap);
    const history: readonly HistoryTurn[] =
      spec !== undefined && !spec.saveToHistory ? [] : (options.history ?? []);
    const countFn = this.client.count;
    const tokenCounter = countFn ? (text: string) => countFn(text, token) : undefined;

    const { systemPrompt, baseUserPrompt, editTags } = this.buildInitialPromptParts(
      spec,
      customEntry,
      effectiveSnapshot,
      promptText,
      options.includeCommitBody,
    );

    const packed = await packContext({
      items,
      systemPrompt,
      userPrompt: baseUserPrompt,
      history,
      deviceContext: options.deviceContext,
      limits,
      tokenCounter,
    });

    if (token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }

    // 5. Check whether map-reduce is required for large commit, review, or summarize inputs.
    if (spec?.supportsMapReduce) {
      const targetItem = this.selectMapReduceTarget(spec.id, items);
      const targetOverflowed =
        targetItem !== undefined &&
        (packed.included.some((entry) => entry.item.id === targetItem.id && entry.truncated) ||
          packed.dropped.some(
            (entry) =>
              entry.item.id === targetItem.id &&
              (entry.reason === 'budget' || entry.reason === 'oversized'),
          ));

      if (targetItem && targetOverflowed) {
        const mrResult = await this.runMapReduceWorkflow(
          spec,
          targetItem,
          effectiveSnapshot,
          promptText,
          Boolean(options.includeCommitBody),
          packed,
          options.deviceContext,
          limits,
          options,
          token,
        );
        if (mrResult) {
          return mrResult;
        }
      }
    }

    // 6. Single-shot generation + deterministic post-processing with single retry.
    return this.runSingleShot(
      spec,
      customEntry,
      effectiveSnapshot,
      promptText,
      Boolean(options.includeCommitBody),
      editTags,
      packed,
      limits,
      options,
      token,
    );
  }

  private validateWorkflowInputs(
    spec: WorkflowSpec | undefined,
    snapshot: ContextSnapshot,
    promptText: string,
  ): void {
    if (!spec) return;
    const hasContent = (kind: ContextKind) =>
      snapshot.items.some(
        (item) => item.enabled && item.kind === kind && item.content.trim() !== '',
      );
    const hasAnyEnabledContent = snapshot.items.some(
      (item) => item.enabled && item.content.trim() !== '',
    );

    switch (spec.id) {
      case 'commit':
      case 'review':
        if (!hasContent('stagedDiff')) {
          throw new Error('No staged changes. Stage changes and try again.');
        }
        break;
      case 'explain':
      case 'doc':
        if (!promptText.trim() && !snapshot.selectionText?.trim() && !hasAnyEnabledContent) {
          throw new Error('Select code in an editor first.');
        }
        break;
      case 'fix':
        if (
          !promptText.trim() &&
          !snapshot.selectionText?.trim() &&
          !hasContent('diagnostics') &&
          !hasAnyEnabledContent
        ) {
          throw new Error('Place the cursor on a diagnostic or select code to fix.');
        }
        break;
      case 'explain-error':
        if (
          !promptText.trim() &&
          !snapshot.selectionText?.trim() &&
          !hasContent('diagnostics') &&
          !hasContent('terminal') &&
          !hasAnyEnabledContent
        ) {
          throw new Error('No active error, failed terminal output, or prompt to explain.');
        }
        break;
      case 'summarize':
        if (!promptText.trim() && !snapshot.selectionText?.trim() && !hasAnyEnabledContent) {
          throw new Error('Open a file or select code to summarize.');
        }
        break;
      default:
        break;
    }
  }

  private buildInitialPromptParts(
    spec: WorkflowSpec | undefined,
    customEntry: PromptLibraryEntry | undefined,
    snapshot: ContextSnapshot,
    promptText: string,
    includeCommitBody?: boolean,
  ): {
    readonly systemPrompt: string;
    readonly baseUserPrompt: string;
    readonly editTags?: { readonly sel: string; readonly edit: string } | undefined;
  } {
    const hasSelectionItem = snapshot.items.some((item) => item.kind === 'selection');
    const fallbackSelection = hasSelectionItem ? undefined : snapshot.selectionText;

    if (spec) {
      const editTags =
        spec.id === 'fix'
          ? pickEditTags(
              `${snapshot.items.map((i) => i.content).join('\n')}\n${snapshot.selectionText ?? ''}\n${promptText}`,
            )
          : undefined;
      const pair = spec.buildPrompt({
        workflowId: spec.id,
        prompt: promptText,
        snapshot,
        formattedContext: '',
        languageId: snapshot.languageId,
        fileName: snapshot.fileName,
        selection: fallbackSelection,
        includeCommitBody,
        editTags,
      });
      return { systemPrompt: pair.system, baseUserPrompt: pair.user, editTags };
    }

    if (customEntry) {
      const systemPrompt = customEntry.systemPrompt
        ? `${BASE_RULES} ${customEntry.systemPrompt}`
        : BASE_RULES;
      const rendered = renderPromptTemplate(
        customEntry.template,
        templateVarsFromSnapshot(snapshot, promptText),
      );
      return { systemPrompt, baseUserPrompt: rendered };
    }

    const pair = buildFreeformChatMessages(
      promptText,
      '',
      fallbackSelection,
      snapshot.languageId,
      snapshot.fileName,
    );
    return {
      systemPrompt: pair[0]?.content ?? BASE_RULES,
      baseUserPrompt: pair[1]?.content ?? promptText,
    };
  }

  private buildFinalMessages(
    spec: WorkflowSpec | undefined,
    customEntry: PromptLibraryEntry | undefined,
    snapshot: ContextSnapshot,
    promptText: string,
    includeCommitBody: boolean,
    editTags: { readonly sel: string; readonly edit: string } | undefined,
    packed: PackedContext,
  ): {
    readonly messages: ChatMessage[];
    readonly promptInput?: WorkflowPromptInput | undefined;
  } {
    const hasSelectionItem = snapshot.items.some((item) => item.kind === 'selection');

    if (spec) {
      const selectionEntry = packed.included.find((p) => p.item.kind === 'selection');
      const selectionText = hasSelectionItem
        ? selectionEntry?.includedContent
        : snapshot.selectionText;

      // Avoid duplicating primary blocks that the workflow builder formats directly.
      const stagedDiffEntry =
        spec.id === 'review'
          ? packed.included.find((entry) => entry.item.kind === 'stagedDiff')
          : undefined;
      const filteredIncluded = packed.included.filter((entry) => {
        if (spec.id === 'doc' && entry.item.kind === 'selection') return false;
        if (spec.id === 'fix' && entry.item.kind === 'selection' && selectionText?.trim()) {
          return false;
        }
        if (spec.id === 'review' && entry.item.kind === 'stagedDiff') {
          return false;
        }
        return true;
      });
      const formattedContext = formatContextItems(filteredIncluded);

      const promptInput: WorkflowPromptInput = {
        workflowId: spec.id,
        prompt: promptText,
        snapshot,
        formattedContext,
        languageId: snapshot.languageId,
        fileName: snapshot.fileName,
        selection: spec.id === 'doc' || spec.id === 'fix' ? selectionText : undefined,
        diff: stagedDiffEntry?.includedContent,
        includeCommitBody,
        editTags,
      };
      const pair = spec.buildPrompt(promptInput);
      return {
        messages: prependHistory(
          [
            { role: 'system', content: pair.system },
            { role: 'user', content: pair.user },
          ],
          packed.history,
        ),
        promptInput,
      };
    }

    if (customEntry) {
      const systemPrompt = customEntry.systemPrompt
        ? `${BASE_RULES} ${customEntry.systemPrompt}`
        : BASE_RULES;
      const rendered = renderPromptTemplate(
        customEntry.template,
        templateVarsFromSnapshot(snapshot, promptText),
      );
      const userParts: string[] = [];
      if (packed.formattedContext.trim()) userParts.push(packed.formattedContext.trim());
      if (rendered.trim()) userParts.push(rendered.trim());
      return {
        messages: prependHistory(
          [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userParts.join('\n\n') },
          ],
          packed.history,
        ),
      };
    }

    const base = buildFreeformChatMessages(
      promptText,
      packed.formattedContext,
      hasSelectionItem ? undefined : snapshot.selectionText,
      snapshot.languageId,
      snapshot.fileName,
    );
    return { messages: prependHistory(base, packed.history) };
  }

  private selectMapReduceTarget(
    id: WorkflowId,
    items: readonly ContextItem[],
  ): ContextItem | undefined {
    if (id === 'commit' || id === 'review') {
      return items.find(
        (item) => item.enabled && item.kind === 'stagedDiff' && item.content.trim(),
      );
    }
    if (id === 'summarize') {
      return (
        items.find((item) => item.enabled && item.kind === 'file' && item.content.trim()) ??
        items.find((item) => item.enabled && item.kind === 'excerpt' && item.content.trim()) ??
        items.find((item) => item.enabled && item.kind === 'selection' && item.content.trim())
      );
    }
    return undefined;
  }

  private async runMapReduceWorkflow(
    spec: WorkflowSpec,
    targetItem: ContextItem,
    snapshot: ContextSnapshot,
    promptText: string,
    includeCommitBody: boolean,
    packed: PackedContext,
    deviceContext: { readonly context: number; readonly exact: boolean },
    limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number },
    options: WorkflowRunOptions,
    token: vscode.CancellationToken,
  ): Promise<WorkflowResult | undefined> {
    const window = computeBudgetWindow(deviceContext, limits);
    const chunkBudget = Math.max(256, Math.floor(window.inputBudget * 0.6));
    const chunkEstimator = deviceContext.exact
      ? (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 2.5)
      : (text: string) => Buffer.byteLength(text, 'utf8');

    const outlineItem = snapshot.items.find(
      (item) => item.kind === 'outline' && item.content.trim() !== '',
    );
    const symbols =
      spec.id === 'summarize' && outlineItem
        ? parseTopLevelSymbolsFromOutline(outlineItem.content)
        : undefined;

    const chunks = splitIntoChunks(targetItem.content, {
      kind: spec.id === 'summarize' ? 'source' : 'diff',
      maxChunkTokens: chunkBudget,
      symbols,
      estimateTokens: chunkEstimator,
    });

    if (chunks.length <= 1) {
      return undefined;
    }

    const startTime = performance.now();
    let firstTokenTime: number | undefined;
    let trimmed = packed.historyTrimmed;
    const maxChunks =
      spec.id === 'commit'
        ? DEFAULT_MAX_CHUNKS.commit
        : spec.id === 'review'
          ? DEFAULT_MAX_CHUNKS.review
          : DEFAULT_MAX_CHUNKS.summarize;
    const reduceBudgetBytes = Math.max(
      256,
      Math.floor(window.inputBudget * (deviceContext.exact ? 2.2 : 0.6)),
    );

    const streamReduce = spec.id === 'summarize';
    let reducedCombined = '';
    const mr = await mapReduce<string>({
      chunks,
      maxChunks,
      reduceBudgetTokens: reduceBudgetBytes,
      token,
      onProgress: (progress) => options.onProgress?.(progress.label),
      mapChunk: async (chunk) => {
        const mapMessages =
          spec.id === 'commit'
            ? buildCommitChunkMapMessages(chunk.content, chunk.label)
            : spec.id === 'review'
              ? buildReviewChunkMapMessages(chunk.content, chunk.label)
              : buildSummarizeChunkMapMessages(chunk.content, chunk.label, snapshot.languageId);
        let chunkReply = '';
        await this.client.generate(
          mapMessages,
          { ...limits, maxOutputTokens: Math.min(limits.maxOutputTokens, 256) },
          token,
          (delta) => {
            chunkReply += delta;
          },
          () => {
            trimmed = true;
            options.onTrimmed?.();
          },
        );
        return chunkReply.trim();
      },
      formatMapResult: (chunk, result) =>
        `[${chunk.label} (L${chunk.startLine}-L${chunk.endLine})]\n${result}`,
      reduce: async (combined) => {
        reducedCombined = combined;
        const reduceMessages =
          spec.id === 'commit'
            ? buildCommitReduceMessages(combined, promptText, includeCommitBody)
            : spec.id === 'review'
              ? buildReviewReduceMessages(combined, promptText)
              : buildSummarizeReduceMessages(combined, snapshot.fileName, promptText);
        let reduced = '';
        await this.client.generate(
          reduceMessages,
          limits,
          token,
          (delta) => {
            if (firstTokenTime === undefined && delta.length > 0) {
              firstTokenTime = performance.now();
            }
            reduced += delta;
            if (streamReduce) options.onDelta?.(delta);
          },
          () => {
            trimmed = true;
            options.onTrimmed?.();
          },
        );
        return reduced;
      },
    });

    const reducePromptInput: WorkflowPromptInput = {
      workflowId: spec.id,
      prompt: promptText,
      snapshot,
      formattedContext: '',
      languageId: snapshot.languageId,
      fileName: snapshot.fileName,
      includeCommitBody,
    };

    const reduceMessagesForRetry =
      spec.id === 'commit'
        ? buildCommitReduceMessages(reducedCombined, promptText, includeCommitBody)
        : spec.id === 'review'
          ? buildReviewReduceMessages(reducedCombined, promptText)
          : buildSummarizeReduceMessages(reducedCombined, snapshot.fileName, promptText);

    const { finalText, rawText, retried } = await this.finalizePostProcess(
      spec,
      mr.output,
      reducePromptInput,
      reduceMessagesForRetry,
      limits,
      streamReduce,
      options,
      token,
    );

    const totalMs = Math.max(0, Math.round(performance.now() - startTime));
    const firstTokenMs =
      firstTokenTime !== undefined
        ? Math.max(0, Math.round(firstTokenTime - startTime))
        : undefined;

    return {
      workflowId: spec.id,
      label: spec.title,
      text: finalText,
      rawText,
      outputFormat: spec.outputFormat,
      delivery: spec.defaultDelivery,
      chunked: true,
      chunkCount: mr.chunkCount,
      retried,
      trimmed: trimmed || mr.truncatedChunks > 0,
      firstTokenMs,
      totalMs,
      tokensPerSec: computeTokensPerSec(rawText, totalMs),
      packed,
      followUps: filterFollowUps(spec.followUps, snapshot),
    };
  }

  private async runSingleShot(
    spec: WorkflowSpec | undefined,
    customEntry: PromptLibraryEntry | undefined,
    snapshot: ContextSnapshot,
    promptText: string,
    includeCommitBody: boolean,
    editTags: { readonly sel: string; readonly edit: string } | undefined,
    packed: PackedContext,
    limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number },
    options: WorkflowRunOptions,
    token: vscode.CancellationToken,
  ): Promise<WorkflowResult> {
    const { messages, promptInput } = this.buildFinalMessages(
      spec,
      customEntry,
      snapshot,
      promptText,
      includeCommitBody,
      editTags,
      packed,
    );

    const isStreaming = !spec || !BUFFERED_WORKFLOWS.has(spec.id);
    const startTime = performance.now();
    let firstTokenTime: number | undefined;
    let rawOutput = '';
    let trimmed = packed.historyTrimmed;

    if (trimmed) options.onTrimmed?.();

    await this.client.generate(
      messages,
      limits,
      token,
      (delta) => {
        if (firstTokenTime === undefined && delta.length > 0) {
          firstTokenTime = performance.now();
        }
        rawOutput += delta;
        if (isStreaming) options.onDelta?.(delta);
      },
      () => {
        trimmed = true;
        options.onTrimmed?.();
      },
    );

    let finalText = rawOutput.trim();
    let finalRawText = rawOutput;
    let retried = false;

    if (spec && promptInput) {
      const processed = await this.finalizePostProcess(
        spec,
        rawOutput,
        promptInput,
        messages,
        limits,
        isStreaming,
        options,
        token,
      );
      finalText = processed.finalText;
      finalRawText = processed.rawText;
      retried = processed.retried;
    }

    const totalMs = Math.max(0, Math.round(performance.now() - startTime));
    const firstTokenMs =
      firstTokenTime !== undefined
        ? Math.max(0, Math.round(firstTokenTime - startTime))
        : undefined;
    const outputFormat: OutputFormat =
      spec?.outputFormat ?? customEntry?.outputFormat ?? 'markdown';

    return {
      workflowId: spec?.id,
      customPromptId: customEntry?.id,
      label: spec?.title ?? customEntry?.title ?? (promptText.trim() || 'Chat'),
      text: finalText,
      rawText: finalRawText,
      outputFormat,
      delivery: spec?.defaultDelivery ?? 'chat',
      chunked: false,
      chunkCount: 1,
      retried,
      trimmed,
      firstTokenMs,
      totalMs,
      tokensPerSec: computeTokensPerSec(finalRawText, totalMs),
      packed,
      followUps: spec ? filterFollowUps(spec.followUps, snapshot) : [],
    };
  }

  private async finalizePostProcess(
    spec: WorkflowSpec,
    initialRaw: string,
    promptInput: WorkflowPromptInput,
    baseMessages: readonly ChatMessage[],
    limits: { readonly maxContextTokens: number; readonly maxOutputTokens: number },
    streamRetryDeltas: boolean,
    options: WorkflowRunOptions,
    token: vscode.CancellationToken,
  ): Promise<{
    readonly finalText: string;
    readonly rawText: string;
    readonly retried: boolean;
  }> {
    const firstPass: PostProcessResult = spec.postProcess(initialRaw, promptInput);
    if (firstPass.ok) {
      return { finalText: firstPass.text, rawText: initialRaw, retried: false };
    }
    if (token.isCancellationRequested) {
      throw new Error('Cancelled.');
    }

    const retryMessages: ChatMessage[] = [
      ...baseMessages,
      { role: 'assistant', content: initialRaw },
      { role: 'user', content: firstPass.retryHint },
    ];
    let retryRaw = '';
    await this.client.generate(
      retryMessages,
      limits,
      token,
      (delta) => {
        retryRaw += delta;
        if (streamRetryDeltas) options.onDelta?.(delta);
      },
      () => options.onTrimmed?.(),
    );

    const retryPass = spec.postProcess(retryRaw, promptInput);
    if (retryPass.ok) {
      return { finalText: retryPass.text, rawText: retryRaw, retried: true };
    }

    if (spec.id === 'fix') {
      throw new Error(
        'Could not extract a valid code fix from the model response. Try selecting a smaller block and retrying.',
      );
    }

    const fallback =
      retryPass.fallbackText || retryRaw.trim() || firstPass.fallbackText || initialRaw.trim();
    return {
      finalText: fallback,
      rawText: retryRaw || initialRaw,
      retried: true,
    };
  }
}
