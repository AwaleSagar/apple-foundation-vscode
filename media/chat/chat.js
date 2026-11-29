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
const turns = document.getElementById('turns');
const input = document.getElementById('prompt');
const send = document.getElementById('send');
const stop = document.getElementById('stop');
const shortcuts = document.getElementById('shortcuts');
const activity = document.getElementById('activity');
const readiness = document.getElementById('readiness');
const conversationSelect = document.getElementById('conversation-select');
const newChatBtn = document.getElementById('new-chat');
const deleteChatBtn = document.getElementById('delete-chat');
const contextBar = document.getElementById('context-bar');
const pinContextBtn = document.getElementById('pin-context');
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
let latestContextChips = [];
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

function nearEnd() {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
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
    shortcuts.replaceChildren(
      shortcutItem('Escape', 'to stop'),
      shortcutItem('Enter', 'for a new line'),
    );
  } else {
    shortcuts.replaceChildren(
      shortcutItem('Enter', 'to send'),
      shortcutItem('Shift+Enter', 'for a new line'),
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

function controls() {
  send.hidden = busy;
  send.disabled = !conversationId || busy || submitting || !input.value.trim();
  stop.hidden = !busy;
  for (const button of starterButtons) {
    const action = button.dataset.action;
    const needsSelection = action === 'explain' || action === 'doc';
    const needsDiag = action === 'fix';
    const needsStaged = action === 'review';
    button.disabled =
      !conversationId ||
      busy ||
      submitting ||
      (needsSelection && !selectedFile) ||
      (needsDiag && !hasCursorDiagnostic) ||
      (needsStaged && !hasStagedChanges);
  }
  if (conversationSelect) {
    conversationSelect.disabled = busy || conversationsList.length === 0;
  }
  if (newChatBtn) {
    newChatBtn.disabled = !conversationId;
  }
  if (deleteChatBtn) {
    const canDelete = conversationsList.length > 1;
    deleteChatBtn.hidden = !canDelete;
    deleteChatBtn.disabled = busy || !canDelete;
  }
  if (pinContextBtn) {
    pinContextBtn.disabled = !conversationId || busy;
  }
  if (contextBar) {
    for (const button of contextBar.querySelectorAll('button.chip-toggle')) {
      button.disabled = busy;
    }
    for (const button of contextBar.querySelectorAll('button.chip-remove')) {
      button.disabled = busy;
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
      ? `Use the selection in ${file}, or draft a message for staged changes.`
      : 'Select code to explain or document it, or stage changes for a commit message.';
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

function appendTurn(turn, fallbackId) {
  const article = element('article', 'exchange');
  const question = element('div', 'question');
  question.append(element('span', 'sr-only', 'You: '), document.createTextNode(turn.user));
  const speaker = element('h2', 'speaker');
  const mark = element('span', 'mark');
  mark.setAttribute('aria-hidden', 'true');
  speaker.append(mark, document.createTextNode('Apple On-Device'));
  const answer = element('div', 'answer');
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
  article.append(question, speaker, answer, notice, footer);
  turns.append(article);
  return {
    id: turn.id ?? fallbackId,
    user: turn.user,
    format: turn.format,
    article,
    answer,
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
  reply.notice.textContent = turn.notice;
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

function createChipElement(chip) {
  const chipEl = element('div', 'context-chip');
  if (!chip.enabled) chipEl.classList.add('disabled');
  if (chip.pinned) chipEl.classList.add('pinned');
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
    `${chip.enabled ? 'Disable' : 'Enable'} ${chip.label}${badgeText ? ` (${badgeText})` : ''}`,
  );
  if (chip.detail) toggle.title = chip.detail;

  const stateDot = element('span', 'chip-state');
  stateDot.setAttribute('aria-hidden', 'true');
  toggle.append(stateDot, element('span', 'chip-label', chip.label));
  if (badgeText) {
    toggle.append(element('span', 'chip-tokens', badgeText));
  }

  if (chip.pinned) {
    const remove = element('button', 'chip-remove', '×');
    remove.type = 'button';
    remove.disabled = busy;
    remove.setAttribute('aria-label', `Remove ${chip.label}`);
    remove.title = `Remove ${chip.label}`;
    chipEl.append(toggle, remove);
  } else {
    chipEl.append(toggle);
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
  hostBudget = state.budget;
  hostDraft = state.draft ?? '';

  syncTurns(state.turns, state.busy);

  welcome.hidden = state.turns.length > 0;
  readiness.textContent = state.readiness;
  const wasBusy = busy;
  busy = state.busy;
  submitting = false;

  renderConversations(state.conversations, state.conversationId);
  renderContextChips(state.contextChips);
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
  if (busy) {
    activity.textContent = latest?.notice.textContent || 'Generating reply';
  } else if (wasBusy && latest) {
    activity.textContent = latest.notice.textContent || 'Reply complete';
  } else if (reset) {
    activity.textContent = '';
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
  if (data.type === 'readiness') readiness.textContent = data.text;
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

welcome.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled || !conversationId || busy || submitting) return;
  submitting = true;
  controls();
  api.postMessage({ type: 'action', conversationId, action: button.dataset.action });
});

conversationSelect?.addEventListener('change', () => {
  if (conversationSelect.value && conversationSelect.value !== conversationId) {
    api.postMessage({ type: 'switchConversation', id: conversationSelect.value });
  }
});

newChatBtn?.addEventListener('click', () => {
  api.postMessage({ type: 'newConversation' });
});

deleteChatBtn?.addEventListener('click', () => {
  if (conversationId && !busy) {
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

pinContextBtn?.addEventListener('click', () => {
  if (conversationId && !busy) {
    api.postMessage({ type: 'pinContext', conversationId, target: 'pick' });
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
  }
});

stop.addEventListener('click', () => api.postMessage({ type: 'stop', conversationId }));
api.postMessage({ type: 'ready' });
