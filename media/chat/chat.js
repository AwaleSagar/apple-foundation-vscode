import MarkdownIt from 'markdown-it';

// Replies can format text, tables, and strikethrough, but cannot introduce HTML, resources, or navigable URLs.
// Disabling 'reference' also mitigates link-reference ReDoS (GHSA-gfr2-rv44-r23c).
const markdown = new MarkdownIt('default', { html: false, linkify: false }).disable([
  'link',
  'autolink',
  'image',
  'reference',
]);
const DRAFT_DEBOUNCE_MS = 250;
const COPY_FEEDBACK_MS = 1500;
const api = acquireVsCodeApi();
const conversation = document.getElementById('conversation');
const welcome = document.getElementById('welcome');
const starterButtons = welcome.querySelectorAll('button[data-action]');
const browseCommands = document.getElementById('browse-commands');
const startTemporary = document.getElementById('start-temporary');
const turns = document.getElementById('turns');
const input = document.getElementById('prompt');
const send = document.getElementById('send');
const stop = document.getElementById('stop');
const shortcuts = document.getElementById('shortcuts');
const activity = document.getElementById('activity');
const readiness = document.getElementById('readiness');
const statusPill = readiness?.closest('.status-pill') ?? null;
const historyToggle = document.getElementById('history-toggle');
const historyPanel = document.getElementById('history-panel');
const conversationSelect = document.getElementById('conversation-select');
const newChatBtn = document.getElementById('new-chat');
const deleteChatBtn = document.getElementById('delete-chat');
const tempChatBtn = document.getElementById('temp-chat');
const tempBanner = document.getElementById('temp-banner');
const exitTempChatBtn = document.getElementById('exit-temp-chat');
const contextBar = document.getElementById('context-bar');
const pinContextBtn = document.getElementById('pin-context');
const findRelatedBtn = document.getElementById('find-related');
const relatedPanel = document.getElementById('related-panel');
const relatedTitle = document.getElementById('related-title');
const relatedStatus = document.getElementById('related-status');
const relatedList = document.getElementById('related-list');
const dismissRelatedBtn = document.getElementById('dismiss-related');
const contextPreview = document.getElementById('context-preview');
const contextPreviewTitle = document.getElementById('context-preview-title');
const contextPreviewBody = document.getElementById('context-preview-body');
const closeContextPreviewBtn = document.getElementById('close-context-preview');
const budgetContainer = document.getElementById('budget-container');
const budgetMeter = document.getElementById('budget-meter');
const budgetLabel = document.getElementById('budget-label');
const slashMenu = document.getElementById('slash-menu');
const form = document.querySelector('form');
const copyTimers = new WeakMap();
const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

let conversationId;
let selectedFile;
let busy = false;
let submitting = false;
let latest;
const turnEntries = [];
let frame;
let draftTimer;
let deferredPaint = false;
let slashCommands = [];
let slashMatches = [];
let activeSlashIndex = 0;
let slashDismissed = false;
let hostBudget;
let hostDraft = '';
let canInsertOrApply = false;
let hasCursorDiagnostic = false;
let hasStagedChanges = false;
let isTemporary = false;
let latestContextChips = [];
let latestRelatedCode;
let inspectedChipId = null;
let showDisabledChips = false;
let conversationsList = [];

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function utf8ByteLength(text) {
  if (!text) return 0;
  return textEncoder ? textEncoder.encode(text).length : text.length;
}

function formatByteSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '';
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function formatLineRange(line, endLine) {
  if (typeof line !== 'number' || !Number.isFinite(line)) return '';
  if (typeof endLine === 'number' && Number.isFinite(endLine) && endLine > line) {
    return `:${line}-${endLine}`;
  }
  return `:${line}`;
}

function nearEnd() {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
}

function updateReadiness(text) {
  const label = typeof text === 'string' ? text : '';
  readiness.textContent = label;
  if (!statusPill) return;
  statusPill.title = label || 'Apple Intelligence on-device status';
  if (/^On device\b/i.test(label)) {
    statusPill.dataset.state = 'ready';
  } else if (/downloading|preparing|limited|warming/i.test(label)) {
    statusPill.dataset.state = 'warning';
  } else if (/checking|loading/i.test(label)) {
    statusPill.dataset.state = 'checking';
  } else {
    statusPill.dataset.state = 'error';
  }
}

function setHistoryOpen(open) {
  if (!historyPanel || !historyToggle) return;
  historyPanel.hidden = !open;
  historyToggle.setAttribute('aria-expanded', String(open));
}

function shortcutItem(keyText, description) {
  const span = document.createElement('span');
  const kbd = document.createElement('kbd');
  kbd.textContent = keyText;
  span.append(kbd, document.createTextNode(` ${description}`));
  return span;
}

function updateShortcuts() {
  if (busy) {
    shortcuts.replaceChildren(shortcutItem('Escape', 'stop'), shortcutItem('Enter', 'newline'));
  } else {
    shortcuts.replaceChildren(
      shortcutItem('Enter', 'send'),
      shortcutItem('Shift+Enter', 'newline'),
    );
  }
}

function updateCodeActionButtons() {
  for (const button of turns.querySelectorAll('button.insert-code')) {
    button.disabled = !canInsertOrApply;
    button.title = canInsertOrApply ? 'Insert at cursor' : 'Open a writable editor to insert';
  }
  for (const button of turns.querySelectorAll('button.apply-code')) {
    button.disabled = !canInsertOrApply;
    button.title = canInsertOrApply
      ? 'Preview diff in editor'
      : 'Open a writable editor to apply diff';
  }
}

function renderTemporaryState() {
  if (tempChatBtn) {
    tempChatBtn.setAttribute('aria-pressed', String(isTemporary));
    tempChatBtn.title = isTemporary
      ? 'Temporary chat active (not saved) — click for a saved chat'
      : 'Start temporary chat (not saved)';
    tempChatBtn.disabled = !conversationId || busy;
  }
  if (tempBanner) {
    tempBanner.hidden = !isTemporary;
  }
  if (exitTempChatBtn) {
    exitTempChatBtn.disabled = !conversationId || busy;
  }
}

function controls() {
  send.hidden = busy;
  send.disabled = !conversationId || busy || submitting || !input.value.trim();
  stop.hidden = !busy;
  if (startTemporary)
    startTemporary.hidden = isTemporary || Boolean(selectedFile) || hasStagedChanges;
  if (browseCommands) browseCommands.disabled = !conversationId || busy || Boolean(input.value);
  for (const button of starterButtons) {
    const action = button.dataset.action;
    const needsSelection = action === 'explain' || action === 'doc';
    const needsDiag = action === 'fix';
    const needsStaged = action === 'review' || action === 'commit';
    button.hidden =
      (needsSelection && !selectedFile) ||
      (needsDiag && !hasCursorDiagnostic) ||
      (needsStaged && !hasStagedChanges) ||
      (action === 'summarize' && (Boolean(selectedFile) || !canInsertOrApply));
    button.disabled = !conversationId || busy || submitting || button.hidden;
  }
  if (historyToggle) {
    historyToggle.disabled = busy;
  }
  if (conversationSelect) {
    conversationSelect.disabled = busy || conversationsList.length === 0;
  }
  if (newChatBtn) {
    newChatBtn.disabled = !conversationId;
  }
  if (deleteChatBtn) {
    const canDelete = !isTemporary && conversationsList.length > 1;
    deleteChatBtn.hidden = !canDelete;
    deleteChatBtn.disabled = busy || !canDelete;
  }
  renderTemporaryState();
  if (pinContextBtn) {
    pinContextBtn.disabled = !conversationId || busy;
  }
  if (findRelatedBtn) {
    findRelatedBtn.disabled = !conversationId || busy || latestRelatedCode?.status === 'loading';
  }
  if (contextBar) {
    for (const button of contextBar.querySelectorAll('button.chip-toggle')) {
      button.disabled = busy;
    }
    for (const button of contextBar.querySelectorAll('button.chip-remove')) {
      button.disabled = busy;
    }
  }
  if (relatedList) {
    for (const button of relatedList.querySelectorAll('button.related-pin-btn')) {
      button.disabled = busy || button.getAttribute('aria-pressed') === 'true';
    }
  }
  for (const button of turns.querySelectorAll('button.regenerate-btn')) {
    button.disabled = busy || submitting;
  }
  for (const button of turns.querySelectorAll('button.followup-btn')) {
    button.disabled = busy || submitting;
  }
  updateCodeActionButtons();
  updateShortcuts();
}

function showSelection(file) {
  selectedFile = file;
  const hint = document.getElementById('context-hint');
  if (hint) {
    hint.textContent = file
      ? `Your selection in ${file} is ready to use.`
      : hasStagedChanges
        ? 'Review your staged changes or draft a commit message.'
        : isTemporary
          ? 'This conversation disappears when you switch chats or reload the window.'
          : 'Select code in the editor or ask a question below. Chats are saved on this Mac.';
  }
  controls();
}

function cancelDraftSave() {
  if (draftTimer !== undefined) {
    clearTimeout(draftTimer);
    draftTimer = undefined;
  }
}

function saveDraft() {
  cancelDraftSave();
  if (!conversationId) return;
  const id = conversationId;
  draftTimer = setTimeout(() => {
    draftTimer = undefined;
    if (conversationId === id) {
      api.postMessage({ type: 'draft', conversationId, text: input.value });
    }
  }, DRAFT_DEBOUNCE_MS);
}

function flushDraftSave() {
  if (draftTimer === undefined || !conversationId) return;
  cancelDraftSave();
  api.postMessage({ type: 'draft', conversationId, text: input.value });
}

function hasSelectionInside(container) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (
      container.contains(range.commonAncestorContainer) ||
      (typeof range.intersectsNode === 'function' && range.intersectsNode(container))
    ) {
      return true;
    }
  }
  return false;
}

function codeLanguage(pre) {
  const code = pre.querySelector('code');
  if (!code) return '';
  for (const name of code.classList) {
    if (name.startsWith('language-')) return name.slice('language-'.length);
  }
  return '';
}

function createCodeHeader(pre) {
  const header = element('div', 'code-header');
  const lang = codeLanguage(pre);
  const label = element('span', 'code-lang', lang);
  const actions = element('div', 'code-actions');

  const copyBtn = element('button', 'copy-code', 'Copy');
  copyBtn.type = 'button';
  copyBtn.setAttribute('aria-label', lang ? `Copy ${lang} code` : 'Copy code');

  const insertBtn = element('button', 'insert-code', 'Insert');
  insertBtn.type = 'button';
  insertBtn.disabled = !canInsertOrApply;
  insertBtn.setAttribute('aria-label', lang ? `Insert ${lang} code` : 'Insert code');
  insertBtn.title = canInsertOrApply ? 'Insert at cursor' : 'Open a writable editor to insert';

  const applyBtn = element('button', 'apply-code', 'Apply diff');
  applyBtn.type = 'button';
  applyBtn.disabled = !canInsertOrApply;
  applyBtn.setAttribute('aria-label', lang ? `Apply ${lang} code as diff` : 'Apply code as diff');
  applyBtn.title = canInsertOrApply
    ? 'Preview diff in editor'
    : 'Open a writable editor to apply diff';

  actions.append(copyBtn, insertBtn, applyBtn);
  header.append(label, actions);
  return header;
}

function wrapCodeBlock(pre) {
  const wrapper = element('div', 'code-block');
  wrapper.append(createCodeHeader(pre), pre);
  return wrapper;
}

function enhanceMarkdown(container) {
  for (const pre of Array.from(container.querySelectorAll('pre'))) {
    if (pre.parentElement?.classList.contains('code-block')) continue;
    const parent = pre.parentNode;
    if (!parent) continue;
    const wrapper = element('div', 'code-block');
    parent.replaceChild(wrapper, pre);
    wrapper.append(createCodeHeader(pre), pre);
  }
  for (const table of Array.from(container.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('table-wrap')) continue;
    const parent = table.parentNode;
    if (!parent) continue;
    const wrap = element('div', 'table-wrap');
    parent.replaceChild(wrap, table);
    wrap.append(table);
  }
}

function codeBlockPayload(button) {
  const block = button.closest('.code-block');
  const pre = block?.querySelector('pre');
  if (!pre) return undefined;
  const source = pre.querySelector('code') ?? pre;
  const code = (source.textContent ?? '').replace(/\n$/, '');
  const languageId = codeLanguage(pre) || undefined;
  return { code, languageId };
}

async function copyCode(button) {
  const payload = codeBlockPayload(button);
  if (!payload) return;
  const previousTimer = copyTimers.get(button);
  if (previousTimer !== undefined) clearTimeout(previousTimer);
  const defaultLabel = button.dataset.copyLabel ?? button.getAttribute('aria-label') ?? 'Copy code';
  button.dataset.copyLabel = defaultLabel;
  try {
    await navigator.clipboard.writeText(payload.code);
    button.textContent = 'Copied';
    button.setAttribute('aria-label', 'Copied to clipboard');
    button.dataset.copied = 'true';
    if (!busy) activity.textContent = 'Code copied to clipboard';
  } catch {
    button.textContent = 'Copy failed';
    button.setAttribute('aria-label', 'Copy failed');
    delete button.dataset.copied;
    if (!busy) activity.textContent = 'Failed to copy code';
  }
  const timer = setTimeout(() => {
    copyTimers.delete(button);
    button.textContent = 'Copy';
    button.setAttribute('aria-label', defaultLabel);
    delete button.dataset.copied;
  }, COPY_FEEDBACK_MS);
  copyTimers.set(button, timer);
}

function formatReplyStats(stats) {
  if (!stats) return '';
  const parts = ['On-device'];
  if (typeof stats.firstTokenMs === 'number' && Number.isFinite(stats.firstTokenMs)) {
    parts.push(`first token ${Math.round(stats.firstTokenMs)} ms`);
  }
  if (typeof stats.tokensPerSec === 'number' && Number.isFinite(stats.tokensPerSec)) {
    parts.push(`${stats.tokensPerSec.toFixed(1)} tok/s`);
  }
  if (typeof stats.chunkCount === 'number' && stats.chunkCount > 1) {
    parts.push(`${stats.chunkCount} chunks`);
  }
  return parts.join(' · ');
}

function createTurnNoticeElement(item) {
  const card = element('div', 'turn-notice');
  const kind = typeof item.kind === 'string' ? item.kind : 'info';
  card.dataset.noticeKind = kind;

  let badgeText = 'Note';
  let metaText = '';
  let detailText = typeof item.detail === 'string' ? item.detail : '';

  if (kind === 'chunkCoverage') {
    const hasCounts =
      typeof item.processedChunks === 'number' && typeof item.availableChunks === 'number';
    const partial =
      (typeof item.omittedChunks === 'number' && item.omittedChunks > 0) ||
      (hasCounts && item.processedChunks < item.availableChunks);
    card.dataset.partial = String(partial);
    badgeText = partial ? 'Partial coverage' : 'Chunks processed';
    if (hasCounts) {
      metaText = `${item.processedChunks} of ${item.availableChunks} chunks`;
    }
    if (Array.isArray(item.omittedLabels) && item.omittedLabels.length > 0 && !detailText) {
      const labels = item.omittedLabels.slice(0, 3);
      const remaining = (item.omittedChunks ?? item.omittedLabels.length) - labels.length;
      detailText = `Skipped ${labels.join(', ')}${remaining > 0 ? ` and ${remaining} more` : ''}`;
    }
  } else if (kind === 'fileTruncated') {
    badgeText = 'File truncated';
    const metaParts = [];
    if (item.fileName) metaParts.push(item.fileName);
    if (typeof item.includedBytes === 'number' && typeof item.originalBytes === 'number') {
      metaParts.push(
        `${formatByteSize(item.includedBytes)} of ${formatByteSize(item.originalBytes)}`,
      );
    }
    metaText = metaParts.join(' · ');
  } else if (kind === 'historyTrimmed') {
    badgeText = 'History trimmed';
  } else if (kind === 'warning') {
    badgeText = 'Warning';
  } else if (kind === 'error') {
    badgeText = 'Error';
  }

  const head = element('div', 'turn-notice-head');
  head.append(element('span', 'turn-notice-badge', badgeText));
  if (metaText) {
    head.append(element('span', 'turn-notice-meta', metaText));
  }
  card.append(head);

  if (item.text && !(kind === 'chunkCoverage' && metaText && (detailText || !item.omittedChunks))) {
    card.append(element('p', 'turn-notice-text', item.text));
  }
  if (detailText) {
    card.append(element('p', 'turn-notice-detail', detailText));
  }
  return card;
}

function renderTurnNotices(entry, turn) {
  const structured = Array.isArray(turn.notices) ? turn.notices : [];
  if (structured.length > 0) {
    entry.noticesEl.replaceChildren(...structured.map(createTurnNoticeElement));
    entry.noticesEl.hidden = false;
    entry.notice.textContent = '';
  } else {
    entry.noticesEl.replaceChildren();
    entry.noticesEl.hidden = true;
    entry.notice.textContent = turn.notice ?? '';
  }
}

function appendTurn(turn, fallbackId) {
  const article = element('article', 'exchange');
  const question = element('div', 'question');
  question.append(element('span', 'sr-only', 'You: '), document.createTextNode(turn.user));
  const speaker = element('h2', 'speaker');
  const dot = element('span', 'speaker-dot');
  dot.setAttribute('aria-hidden', 'true');
  speaker.append(dot, document.createTextNode('Apple On-Device'));
  const answer = element('div', 'answer');
  const noticesEl = element('div', 'turn-notices');
  noticesEl.setAttribute('role', 'note');
  noticesEl.setAttribute('aria-label', 'Coverage and context notices');
  noticesEl.hidden = true;
  const notice = element('p', 'notice');
  const footer = element('footer', 'reply-footer');
  footer.hidden = true;
  const meta = element('div', 'reply-meta');
  const statsEl = element('span', 'reply-stats');
  const regenerateBtn = element('button', 'regenerate-btn', 'Regenerate');
  regenerateBtn.type = 'button';
  regenerateBtn.hidden = true;
  meta.append(statsEl, regenerateBtn);
  const followupsEl = element('div', 'followups');
  followupsEl.setAttribute('role', 'group');
  followupsEl.setAttribute('aria-label', 'Suggested follow-ups');
  followupsEl.hidden = true;
  footer.append(meta, followupsEl);
  article.append(question, speaker, answer, noticesEl, notice, footer);
  turns.append(article);
  return {
    id: turn.id ?? fallbackId,
    user: turn.user,
    format: turn.format,
    article,
    answer,
    noticesEl,
    notice,
    footer,
    statsEl,
    regenerateBtn,
    followupsEl,
    text: '',
    rendered: undefined,
  };
}

function paint(reply, preserveSelection = false) {
  if (reply.rendered === reply.text) return true;
  if (preserveSelection && hasSelectionInside(reply.answer)) {
    deferredPaint = true;
    return false;
  }
  deferredPaint = false;
  reply.rendered = reply.text;
  if (!reply.text) {
    reply.answer.replaceChildren();
    return true;
  }
  if (reply.format === 'markdown') {
    reply.answer.innerHTML = markdown.render(reply.text);
    enhanceMarkdown(reply.answer);
  } else if (reply.format === 'code') {
    reply.answer.replaceChildren(wrapCodeBlock(element('pre', 'literal', reply.text)));
  } else {
    reply.answer.textContent = reply.text;
  }
  return true;
}

function schedulePaint() {
  if (frame !== undefined || !latest) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    if (!latest) return;
    const follow = nearEnd();
    latest.answer.classList.remove('pending');
    const painted = paint(latest, true);
    if (painted && follow) conversation.scrollTop = conversation.scrollHeight;
  });
}

function updateTurnFooter(entry, turn, isLast, isBusy) {
  const statsText = formatReplyStats(turn.stats);
  entry.statsEl.textContent = statsText;
  const showRegenerate = isLast && !isBusy && Boolean(turn.user);
  entry.regenerateBtn.hidden = !showRegenerate;
  entry.regenerateBtn.disabled = isBusy;
  const followUps = isLast && !isBusy && Array.isArray(turn.followUps) ? turn.followUps : [];
  const buttons = followUps.map((action) => {
    const button = element('button', 'followup-btn', action.label);
    button.type = 'button';
    button.dataset.actionId = action.id;
    if (action.workflowId) button.dataset.workflowId = action.workflowId;
    if (action.prompt) button.dataset.prompt = action.prompt;
    return button;
  });
  entry.followupsEl.replaceChildren(...buttons);
  entry.followupsEl.hidden = buttons.length === 0;
  entry.footer.hidden = !statsText && !showRegenerate && buttons.length === 0;
}

function updateReply(reply, turn, preserveSelection = false) {
  reply.text = turn.assistant;
  paint(reply, preserveSelection);
  renderTurnNotices(reply, turn);
}

function renderConversations(conversations, activeId) {
  conversationsList = Array.isArray(conversations) ? conversations : [];
  if (!conversationSelect) return;
  const options = conversationsList.map((summary) => {
    const option = document.createElement('option');
    option.value = summary.id;
    option.textContent = summary.title || 'New chat';
    option.selected = summary.id === activeId;
    return option;
  });
  conversationSelect.replaceChildren(...options);
  conversationSelect.value = activeId ?? '';
}

function renderContextPreview() {
  if (!contextPreview || !contextPreviewTitle || !contextPreviewBody) return;
  const chip = inspectedChipId
    ? latestContextChips.find(
        (item) => item.id === inspectedChipId && typeof item.preview === 'string' && item.preview,
      )
    : undefined;
  if (!chip) {
    inspectedChipId = null;
    contextPreview.hidden = true;
    contextPreviewTitle.textContent = '';
    contextPreviewBody.textContent = '';
    return;
  }
  const titleParts = [chip.label];
  if (chip.detail) titleParts.push(chip.detail);
  if (chip.truncated) titleParts.push('truncated');
  contextPreviewTitle.textContent = titleParts.join(' · ');
  contextPreviewBody.textContent = chip.preview;
  contextPreview.hidden = false;
}

function createChipElement(chip) {
  const chipEl = element('div', 'context-chip');
  if (!chip.enabled) chipEl.classList.add('disabled');
  if (chip.pinned) chipEl.classList.add('pinned');
  if (chip.truncated) chipEl.classList.add('truncated');
  chipEl.setAttribute('role', 'listitem');
  chipEl.dataset.itemId = chip.id;

  const toggle = element('button', 'chip-toggle');
  toggle.type = 'button';
  toggle.disabled = busy;
  toggle.setAttribute('aria-pressed', String(chip.enabled));

  const isLazyUncomputed = Boolean(chip.lazy) || (chip.tokens === 0 && !chip.exact);
  const badgeText = isLazyUncomputed
    ? chip.detail || ''
    : `${chip.exact ? '' : '~'}${chip.tokens} tok`;
  toggle.setAttribute(
    'aria-label',
    `${chip.enabled ? 'Disable' : 'Enable'} ${chip.label}${badgeText ? ` (${badgeText})` : ''}${chip.truncated ? ', truncated' : ''}`,
  );
  if (chip.detail) toggle.title = chip.detail;

  const stateDot = element('span', 'chip-state');
  stateDot.setAttribute('aria-hidden', 'true');
  toggle.append(stateDot, element('span', 'chip-label', chip.label));
  if (badgeText) {
    toggle.append(element('span', 'chip-tokens', badgeText));
  }
  if (chip.truncated) {
    const trunc = element('span', 'chip-trunc-flag', 'truncated');
    trunc.title = 'Content was truncated to fit the context limit';
    toggle.append(trunc);
  }

  chipEl.append(toggle);

  if (typeof chip.preview === 'string' && chip.preview.length > 0) {
    const inspect = element('button', 'chip-inspect', '⋯');
    inspect.type = 'button';
    inspect.setAttribute('aria-label', `Preview ${chip.label}`);
    inspect.setAttribute('aria-expanded', String(inspectedChipId === chip.id));
    inspect.title = 'Preview included content';
    chipEl.append(inspect);
  }

  if (chip.pinned) {
    const remove = element('button', 'chip-remove', '×');
    remove.type = 'button';
    remove.disabled = busy;
    remove.setAttribute('aria-label', `Remove ${chip.label}`);
    remove.title = `Remove ${chip.label}`;
    chipEl.append(remove);
  }
  return chipEl;
}

function renderContextChips(chips) {
  latestContextChips = Array.isArray(chips) ? chips : [];
  if (!contextBar) return;
  const visibleChips = latestContextChips.filter((chip) => chip.enabled || chip.pinned);
  const disabledAutoChips = latestContextChips.filter((chip) => !chip.enabled && !chip.pinned);
  if (disabledAutoChips.length === 0) {
    showDisabledChips = false;
  }

  const displayed = showDisabledChips ? [...visibleChips, ...disabledAutoChips] : visibleChips;
  const nodes = displayed.map(createChipElement);

  if (disabledAutoChips.length > 0) {
    const moreBtn = element(
      'button',
      'chips-more-btn',
      showDisabledChips ? 'Hide available' : `+${disabledAutoChips.length} available`,
    );
    moreBtn.type = 'button';
    moreBtn.setAttribute('aria-expanded', String(showDisabledChips));
    moreBtn.setAttribute(
      'aria-label',
      showDisabledChips
        ? 'Hide disabled context chips'
        : `Show ${disabledAutoChips.length} available context chips`,
    );
    nodes.push(moreBtn);
  }

  contextBar.replaceChildren(...nodes);
  renderContextPreview();
}

function renderRelatedCode(relatedCode) {
  latestRelatedCode = relatedCode;
  if (!relatedPanel || !relatedTitle || !relatedStatus || !relatedList) return;

  if (!relatedCode || relatedCode.status === 'idle') {
    relatedPanel.hidden = true;
    relatedStatus.hidden = true;
    relatedList.hidden = true;
    relatedList.replaceChildren();
    findRelatedBtn?.setAttribute('aria-expanded', 'false');
    return;
  }

  relatedPanel.hidden = false;
  findRelatedBtn?.setAttribute('aria-expanded', 'true');

  if (relatedCode.status === 'loading') {
    relatedTitle.textContent = 'Related code';
    relatedStatus.textContent =
      relatedCode.message || 'Searching workspace symbols and references…';
    relatedStatus.hidden = false;
    relatedList.replaceChildren();
    relatedList.hidden = true;
    return;
  }

  const candidates = Array.isArray(relatedCode.candidates) ? relatedCode.candidates : [];
  if (relatedCode.status === 'ready' && candidates.length > 0) {
    relatedTitle.textContent = `Related code (${candidates.length})`;
    if (relatedCode.message) {
      relatedStatus.textContent = relatedCode.message;
      relatedStatus.hidden = false;
    } else {
      relatedStatus.textContent = '';
      relatedStatus.hidden = true;
    }
    const items = candidates.map((candidate) => {
      const li = element('li', 'related-item');
      li.dataset.candidateId = candidate.id;

      const info = element('div', 'related-item-info');
      const locationText = `${candidate.relativePath}${formatLineRange(candidate.line, candidate.endLine)}`;
      const locEl = element('span', 'related-loc', locationText);
      locEl.title = locationText;
      const reasonEl = element('span', 'related-reason', candidate.reason || candidate.label);
      reasonEl.title = candidate.reason || candidate.label;
      info.append(locEl, reasonEl);

      const pinBtn = element('button', 'related-pin-btn', candidate.pinned ? 'Pinned' : 'Pin');
      pinBtn.type = 'button';
      pinBtn.setAttribute('aria-pressed', String(Boolean(candidate.pinned)));
      pinBtn.setAttribute(
        'aria-label',
        candidate.pinned ? `${locationText} pinned` : `Pin ${locationText}`,
      );
      pinBtn.disabled = busy || Boolean(candidate.pinned);

      li.append(info, pinBtn);
      return li;
    });
    relatedList.replaceChildren(...items);
    relatedList.hidden = false;
    return;
  }

  relatedTitle.textContent = 'Related code';
  relatedList.replaceChildren();
  relatedList.hidden = true;
  if (relatedCode.status === 'unavailable') {
    relatedStatus.textContent =
      relatedCode.message || 'Related code search requires a trusted local workspace.';
  } else if (relatedCode.status === 'error') {
    relatedStatus.textContent = relatedCode.message || 'Could not search related code.';
  } else {
    relatedStatus.textContent = relatedCode.message || 'No related code found.';
  }
  relatedStatus.hidden = false;
}

function renderBudget() {
  if (!budgetContainer || !budgetMeter || !budgetLabel) return;
  if (!hostBudget) {
    budgetContainer.hidden = true;
    return;
  }
  const currentDraft = input.value;
  const draftChanged = currentDraft !== hostDraft;
  const deltaBytes = draftChanged ? utf8ByteLength(currentDraft) - utf8ByteLength(hostDraft) : 0;
  const used = Math.max(0, hostBudget.usedInputTokens + deltaBytes);
  const limit = Math.max(1, hostBudget.inputBudget);
  const exact = hostBudget.exact && !draftChanged;
  const isOverflow = (hostBudget.overflow && !draftChanged) || used > hostBudget.inputBudget;
  const isWarning = !isOverflow && used / limit >= 0.85;

  budgetContainer.hidden = false;
  budgetContainer.classList.toggle('warning', isWarning);
  budgetContainer.classList.toggle('overflow', isOverflow);
  budgetMeter.max = limit;
  budgetMeter.value = Math.min(used, limit);
  budgetMeter.setAttribute('aria-valuemin', '0');
  budgetMeter.setAttribute('aria-valuemax', String(limit));
  budgetMeter.setAttribute('aria-valuenow', String(used));
  budgetMeter.setAttribute('aria-valuetext', `${used} of ${limit} input tokens`);

  let summary = `${exact ? '' : '~'}${used.toLocaleString()} / ${hostBudget.inputBudget.toLocaleString()} input tokens`;
  if (isOverflow) summary += ' · Over budget';
  else if (isWarning) summary += ' · Near limit';
  budgetLabel.textContent = summary;
}

function getSlashQuery(value) {
  const match = value.match(/^\/([^\s]*)$/);
  return match ? match[1].toLowerCase() : null;
}

function isSlashMenuOpen() {
  return Boolean(slashMenu && !slashMenu.hidden && slashMatches.length > 0);
}

function closeSlashMenu() {
  slashMatches = [];
  activeSlashIndex = 0;
  if (slashMenu) {
    slashMenu.hidden = true;
    slashMenu.replaceChildren();
  }
  input.setAttribute('aria-expanded', 'false');
  if (typeof input.removeAttribute === 'function') {
    input.removeAttribute('aria-activedescendant');
  } else {
    input.setAttribute('aria-activedescendant', '');
  }
}

function updateSlashSelection() {
  if (!slashMenu) return;
  const options = slashMenu.querySelectorAll('.slash-option');
  for (let i = 0; i < options.length; i++) {
    options[i].setAttribute('aria-selected', String(i === activeSlashIndex));
  }
  if (options[activeSlashIndex]) {
    input.setAttribute('aria-activedescendant', `slash-opt-${activeSlashIndex}`);
  }
}

function updateSlashMenu() {
  if (!slashMenu || slashDismissed) {
    closeSlashMenu();
    return;
  }
  const query = getSlashQuery(input.value);
  if (query === null) {
    closeSlashMenu();
    return;
  }
  const prefix = [];
  const other = [];
  for (const cmd of slashCommands) {
    const command = cmd.command.toLowerCase();
    const title = cmd.title.toLowerCase();
    if (command.startsWith(query)) prefix.push(cmd);
    else if (command.includes(query) || title.includes(query)) other.push(cmd);
  }
  slashMatches = [...prefix, ...other];
  if (slashMatches.length === 0) {
    closeSlashMenu();
    return;
  }
  if (activeSlashIndex >= slashMatches.length) activeSlashIndex = 0;
  const nodes = slashMatches.map((cmd, index) => {
    const option = element('div', 'slash-option');
    option.id = `slash-opt-${index}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(index === activeSlashIndex));
    option.dataset.command = cmd.command;
    option.append(
      element('span', 'slash-cmd', `/${cmd.command}`),
      element('span', 'slash-title', cmd.title),
      element('span', 'slash-desc', cmd.description),
    );
    return option;
  });
  slashMenu.replaceChildren(...nodes);
  slashMenu.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-activedescendant', `slash-opt-${activeSlashIndex}`);
}

function submitForm() {
  if (input.form && typeof input.form.requestSubmit === 'function') {
    input.form.requestSubmit();
  } else if (form) {
    form.dispatchEvent(new Event('submit', { cancelable: true }));
  }
}

function fillSlashCommand(cmd) {
  input.value = `/${cmd.command} `;
  slashDismissed = true;
  closeSlashMenu();
  if (conversationId) saveDraft();
  renderBudget();
  controls();
  input.focus();
}

function executeSlashCommand(cmd) {
  input.value = `/${cmd.command}`;
  closeSlashMenu();
  submitting = false;
  controls();
  if (!send.disabled) submitForm();
}

function syncTurns(nextTurns, isBusy) {
  let mismatch = 0;
  while (mismatch < turnEntries.length && mismatch < nextTurns.length) {
    const existing = turnEntries[mismatch];
    const incoming = nextTurns[mismatch];
    const incomingId = incoming.id ?? String(mismatch);
    if (
      existing.id !== incomingId ||
      existing.user !== incoming.user ||
      existing.format !== incoming.format
    ) {
      break;
    }
    mismatch++;
  }
  if (mismatch < turnEntries.length) {
    if (mismatch === 0) {
      turns.replaceChildren();
    } else {
      for (let i = mismatch; i < turnEntries.length; i++) {
        turnEntries[i].article.remove();
      }
    }
    turnEntries.length = mismatch;
    latest = turnEntries.at(-1);
  }
  for (let i = turnEntries.length; i < nextTurns.length; i++) {
    const turn = nextTurns[i];
    const entry = appendTurn(turn, String(i));
    turnEntries.push(entry);
    latest = entry;
    updateReply(entry, turn, false);
  }
  if (latest && nextTurns.length > 0 && turnEntries.length === nextTurns.length) {
    updateReply(latest, nextTurns[nextTurns.length - 1], isBusy);
  }
  for (let i = 0; i < turnEntries.length; i++) {
    updateTurnFooter(turnEntries[i], nextTurns[i], i === turnEntries.length - 1, isBusy);
  }
}

function latestNoticeSummary(turn) {
  if (!turn) return '';
  if (turn.notice) return turn.notice;
  if (Array.isArray(turn.notices) && turn.notices.length > 0) {
    return turn.notices
      .map((item) => item.text)
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function render(state) {
  cancelAnimationFrame(frame);
  frame = undefined;
  const reset = conversationId !== state.conversationId;
  const follow = reset || nearEnd();
  const focusPrompt =
    (welcome.contains(document.activeElement) && state.turns.length > 0) ||
    (reset && (conversationId || document.hasFocus())) ||
    (document.activeElement === stop && !state.busy);
  if (reset) {
    cancelDraftSave();
    deferredPaint = false;
    slashDismissed = false;
    inspectedChipId = null;
    conversationId = state.conversationId;
    input.value = state.draft ?? '';
    turns.replaceChildren();
    turnEntries.length = 0;
    latest = undefined;
  }
  slashCommands = Array.isArray(state.slashCommands) ? state.slashCommands : [];
  canInsertOrApply = Boolean(state.canInsertOrApply);
  hasCursorDiagnostic = Boolean(state.hasCursorDiagnostic);
  hasStagedChanges = Boolean(state.hasStagedChanges);
  isTemporary = Boolean(state.temporary);
  hostBudget = state.budget;
  hostDraft = state.draft ?? '';

  const wasBusy = busy;
  busy = state.busy;
  submitting = false;

  syncTurns(state.turns, state.busy);

  welcome.hidden = state.turns.length > 0;
  updateReadiness(state.readiness);

  renderConversations(state.conversations, state.conversationId);
  renderContextChips(state.contextChips);
  renderRelatedCode(state.relatedCode);
  renderBudget();
  updateSlashMenu();

  if (!welcome.hidden) showSelection(state.selectedFile);
  else {
    selectedFile = state.selectedFile;
    controls();
  }
  if (latest) {
    latest.answer.classList.toggle('pending', busy && !latest.text);
    if (busy && !latest.text) latest.answer.textContent = 'Generating…';
    else if (!latest.text) latest.answer.replaceChildren();
  }
  const lastTurn = state.turns.length > 0 ? state.turns[state.turns.length - 1] : undefined;
  if (busy) {
    activity.textContent = latestNoticeSummary(lastTurn) || 'Generating reply';
  } else if (wasBusy && latest) {
    activity.textContent = latestNoticeSummary(lastTurn) || 'Reply complete';
  } else if (reset) {
    activity.textContent = isTemporary ? 'Temporary chat started. Nothing is saved.' : '';
  }
  if (focusPrompt) input.focus();
  if (follow && !deferredPaint) conversation.scrollTop = conversation.scrollHeight;
}

// VS Code's webview host forwards extension messages with postMessage(message, window.origin),
// so genuine messages always come from this frame's own origin. Ignore everything else.
window.addEventListener('message', (event) => {
  if (event.origin !== window.origin) return;
  const { data } = event;
  if (!data || typeof data.type !== 'string') return;
  if (data.type === 'focus') input.focus();
  if (data.type === 'state') render(data);
  if (data.type === 'selection') showSelection(data.file);
  if (data.type === 'readiness') updateReadiness(data.text);
  if (data.type === 'restoreDraft') {
    if (data.conversationId && data.conversationId !== conversationId) return;
    cancelDraftSave();
    if (typeof data.text === 'string') {
      if (!input.value) {
        input.value = data.text;
      } else {
        input.value = `${data.text}\n${input.value}`;
        saveDraft();
      }
    }
    submitting = false;
    renderBudget();
    updateSlashMenu();
    controls();
    input.focus();
  }
  if (data.type === 'delta' && latest) {
    latest.text += data.text;
    schedulePaint();
  }
});

document.addEventListener('selectionchange', () => {
  if (deferredPaint && latest && !hasSelectionInside(latest.answer)) {
    schedulePaint();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushDraftSave();
});

turns.addEventListener('click', (event) => {
  const copyBtn = event.target.closest('button.copy-code');
  if (copyBtn) {
    void copyCode(copyBtn);
    return;
  }
  const insertBtn = event.target.closest('button.insert-code');
  if (insertBtn && !insertBtn.disabled && conversationId) {
    const payload = codeBlockPayload(insertBtn);
    if (payload) {
      api.postMessage({
        type: 'codeAction',
        conversationId,
        operation: 'insert',
        code: payload.code,
        languageId: payload.languageId,
      });
    }
    return;
  }
  const applyBtn = event.target.closest('button.apply-code');
  if (applyBtn && !applyBtn.disabled && conversationId) {
    const payload = codeBlockPayload(applyBtn);
    if (payload) {
      api.postMessage({
        type: 'codeAction',
        conversationId,
        operation: 'applyDiff',
        code: payload.code,
        languageId: payload.languageId,
      });
    }
    return;
  }
  const regenBtn = event.target.closest('button.regenerate-btn');
  if (regenBtn && !regenBtn.disabled && conversationId && !busy && !submitting) {
    submitting = true;
    controls();
    api.postMessage({ type: 'regenerate', conversationId });
    return;
  }
  const followUpBtn = event.target.closest('button.followup-btn');
  if (followUpBtn && !followUpBtn.disabled && conversationId && !busy && !submitting) {
    submitting = true;
    controls();
    api.postMessage({
      type: 'followUp',
      conversationId,
      actionId: followUpBtn.dataset.actionId ?? '',
      workflowId: followUpBtn.dataset.workflowId || undefined,
      prompt: followUpBtn.dataset.prompt || undefined,
    });
  }
});

browseCommands?.addEventListener('click', () => {
  if (!conversationId || input.value || busy) return;
  input.value = '/';
  input.focus();
  input.dispatchEvent(new Event('input'));
});
startTemporary?.addEventListener('click', () => tempChatBtn?.click());

welcome.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled || !conversationId || busy || submitting) return;
  submitting = true;
  controls();
  api.postMessage({ type: 'action', conversationId, action: button.dataset.action });
});

historyToggle?.addEventListener('click', () => {
  if (!historyPanel) return;
  const nextOpen = historyPanel.hidden;
  setHistoryOpen(nextOpen);
  if (nextOpen && conversationSelect && !conversationSelect.disabled) {
    conversationSelect.focus();
  }
});

function syncDraftBeforeLeave() {
  if (isTemporary) cancelDraftSave();
  else flushDraftSave();
}

conversationSelect?.addEventListener('change', () => {
  if (conversationSelect.value && conversationSelect.value !== conversationId) {
    syncDraftBeforeLeave();
    setHistoryOpen(false);
    api.postMessage({ type: 'switchConversation', id: conversationSelect.value });
  }
});

newChatBtn?.addEventListener('click', () => {
  syncDraftBeforeLeave();
  setHistoryOpen(false);
  api.postMessage({ type: 'newConversation' });
});

tempChatBtn?.addEventListener('click', () => {
  if (!conversationId || busy) return;
  syncDraftBeforeLeave();
  setHistoryOpen(false);
  api.postMessage({ type: 'newConversation', temporary: !isTemporary });
});

exitTempChatBtn?.addEventListener('click', () => {
  if (!conversationId || busy) return;
  cancelDraftSave();
  api.postMessage({ type: 'newConversation', temporary: false });
});

deleteChatBtn?.addEventListener('click', () => {
  if (conversationId && !busy && !isTemporary) {
    api.postMessage({ type: 'deleteConversation', id: conversationId });
  }
});

contextBar?.addEventListener('click', (event) => {
  const moreBtn = event.target.closest('button.chips-more-btn');
  if (moreBtn) {
    showDisabledChips = !showDisabledChips;
    renderContextChips(latestContextChips);
    return;
  }
  const inspectBtn = event.target.closest('button.chip-inspect');
  if (inspectBtn) {
    const chipEl = inspectBtn.closest('.context-chip');
    const itemId = chipEl?.dataset.itemId;
    if (itemId) {
      inspectedChipId = inspectedChipId === itemId ? null : itemId;
      renderContextChips(latestContextChips);
    }
    return;
  }
  if (!conversationId || busy) return;
  const removeBtn = event.target.closest('button.chip-remove');
  if (removeBtn) {
    const chipEl = removeBtn.closest('.context-chip');
    const itemId = chipEl?.dataset.itemId;
    if (itemId) api.postMessage({ type: 'removeContext', conversationId, itemId });
    return;
  }
  const toggleBtn = event.target.closest('button.chip-toggle');
  if (toggleBtn) {
    const chipEl = toggleBtn.closest('.context-chip');
    const itemId = chipEl?.dataset.itemId;
    if (itemId) {
      const nextEnabled = toggleBtn.getAttribute('aria-pressed') !== 'true';
      api.postMessage({ type: 'toggleContext', conversationId, itemId, enabled: nextEnabled });
    }
  }
});

closeContextPreviewBtn?.addEventListener('click', () => {
  inspectedChipId = null;
  renderContextChips(latestContextChips);
});

pinContextBtn?.addEventListener('click', () => {
  if (conversationId && !busy) {
    api.postMessage({ type: 'pinContext', conversationId, target: 'pick' });
  }
});

findRelatedBtn?.addEventListener('click', () => {
  if (conversationId && !busy) {
    api.postMessage({ type: 'findRelatedCode', conversationId });
  }
});

dismissRelatedBtn?.addEventListener('click', () => {
  if (conversationId) {
    api.postMessage({ type: 'dismissRelatedCode', conversationId });
  }
  renderRelatedCode(undefined);
});

relatedList?.addEventListener('click', (event) => {
  const pinBtn = event.target.closest('button.related-pin-btn');
  if (!pinBtn || pinBtn.disabled || !conversationId || busy) return;
  const item = pinBtn.closest('.related-item');
  const candidateId = item?.dataset.candidateId;
  if (candidateId) {
    pinBtn.disabled = true;
    api.postMessage({ type: 'pinRelatedCode', conversationId, candidateId });
  }
});

slashMenu?.addEventListener('mousedown', (event) => {
  event.preventDefault();
});

slashMenu?.addEventListener('click', (event) => {
  const option = event.target.closest('.slash-option');
  if (!option) return;
  const command = option.dataset.command;
  const match = slashMatches.find((cmd) => cmd.command === command);
  if (!match) return;
  if (busy) fillSlashCommand(match);
  else executeSlashCommand(match);
});

input.addEventListener('input', () => {
  slashDismissed = false;
  if (conversationId) saveDraft();
  updateSlashMenu();
  renderBudget();
  controls();
});

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (send.disabled) return;
  cancelDraftSave();
  closeSlashMenu();
  submitting = true;
  api.postMessage({ type: 'send', conversationId, text: input.value });
  input.value = '';
  controls();
  renderBudget();
  input.focus();
  conversation.scrollTop = conversation.scrollHeight;
});

document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.target === input && isSlashMenuOpen()) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeSlashIndex = (activeSlashIndex + 1) % slashMatches.length;
      updateSlashSelection();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeSlashIndex = (activeSlashIndex - 1 + slashMatches.length) % slashMatches.length;
      updateSlashSelection();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const chosen = slashMatches[activeSlashIndex];
      if (chosen) fillSlashCommand(chosen);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      slashDismissed = true;
      closeSlashMenu();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (busy) {
        activity.textContent = 'Reply in progress. Press Escape to stop.';
        return;
      }
      event.preventDefault();
      const chosen = slashMatches[activeSlashIndex];
      if (chosen) executeSlashCommand(chosen);
      return;
    }
  }
  if (event.target === input && event.key === 'Enter' && !event.shiftKey) {
    if (busy) {
      activity.textContent = 'Reply in progress. Press Escape to stop.';
      return;
    }
    event.preventDefault();
    if (!send.disabled) submitForm();
  } else if (event.key === 'Escape' && busy) {
    event.preventDefault();
    api.postMessage({ type: 'stop', conversationId });
  } else if (event.key === 'Escape' && historyPanel && !historyPanel.hidden) {
    event.preventDefault();
    setHistoryOpen(false);
    historyToggle?.focus();
  } else if (event.key === 'Escape' && contextPreview && !contextPreview.hidden) {
    event.preventDefault();
    inspectedChipId = null;
    renderContextChips(latestContextChips);
  }
});

stop.addEventListener('click', () => api.postMessage({ type: 'stop', conversationId }));
api.postMessage({ type: 'ready' });
