import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { afterEach, describe, expect, it, vi } from 'vitest';

const WEBVIEW_ORIGIN = 'vscode-webview://local-chat-test';

function createHardenedMarkdown() {
  return new MarkdownIt('default', { html: false, linkify: false }).disable([
    'link',
    'autolink',
    'image',
    'reference',
  ]);
}

class FakeClassList {
  private readonly set = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
  }
  contains(name: string) {
    return this.set.has(name);
  }
  [Symbol.iterator]() {
    return this.set[Symbol.iterator]();
  }
  setFromString(value: string) {
    this.set.clear();
    for (const part of value.split(/\s+/)) {
      if (part) this.set.add(part);
    }
  }
  toString() {
    return Array.from(this.set).join(' ');
  }
}

class FakeNode {
  parentNode: FakeElement | null = null;
  get parentElement(): FakeElement | null {
    return this.parentNode;
  }
  textContent = '';
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly children: FakeNode[] = [];
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
  id = '';
  hidden = false;
  disabled = false;
  selected = false;
  value = '';
  max = 100;
  type = '';
  scrollHeight = 100;
  scrollTop = 100;
  clientHeight = 100;
  form: FakeElement | null = null;
  private rawHtml = '';
  focused = false;

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  get className() {
    return this.classList.toString();
  }
  set className(value: string) {
    this.classList.setFromString(value);
  }

  get childElementCount() {
    return this.children.filter((c): c is FakeElement => c instanceof FakeElement).length;
  }

  get innerHTML() {
    return this.rawHtml;
  }
  set innerHTML(html: string) {
    this.rawHtml = html;
    this.children.length = 0;
    // Minimal parser for <pre><code class="...">...</code></pre> and <table>...</table>
    const preRegex = /<pre>(?:<code(?:\s+class="([^"]*)")?>([\s\S]*?)<\/code>)?<\/pre>/g;
    let match: RegExpExecArray | null = preRegex.exec(html);
    while (match !== null) {
      const pre = new FakeElement('pre');
      if (match[2] !== undefined) {
        const code = new FakeElement('code');
        if (match[1]) code.className = match[1];
        code.textContent = match[2]
          .replaceAll('&lt;', '<')
          .replaceAll('&gt;', '>')
          .replaceAll('&amp;', '&');
        pre.append(code);
      }
      this.append(pre);
      match = preRegex.exec(html);
    }
    if (html.includes('<table>')) {
      const table = new FakeElement('table');
      table.textContent = html;
      this.append(table);
    }
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  remove() {
    if (this.parentNode) {
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    }
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      if (node.parentNode) {
        const index = node.parentNode.children.indexOf(node);
        if (index >= 0) node.parentNode.children.splice(index, 1);
      }
      node.parentNode = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeNode[]) {
    for (const child of this.children) child.parentNode = null;
    this.children.length = 0;
    this.rawHtml = '';
    this.append(...nodes);
  }

  replaceChild(newChild: FakeNode, oldChild: FakeNode) {
    const index = this.children.indexOf(oldChild);
    if (index < 0) return oldChild;
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children[index] = newChild;
    return oldChild;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    let current: FakeNode | null = target;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  matches(selector: string): boolean {
    if (selector === 'button[data-action]') {
      return this.tagName === 'BUTTON' && typeof this.dataset['action'] === 'string';
    }
    const dotIndex = selector.indexOf('.');
    if (dotIndex === 0) {
      return this.classList.contains(selector.slice(1));
    }
    if (dotIndex > 0) {
      const tag = selector.slice(0, dotIndex).toUpperCase();
      const cls = selector.slice(dotIndex + 1);
      return this.tagName === tag && this.classList.contains(cls);
    }
    if (
      selector === 'pre' ||
      selector === 'table' ||
      selector === 'code' ||
      selector === 'button'
    ) {
      return this.tagName === selector.toUpperCase();
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, unknown> = {}) {
    const list = this.listeners.get(type) ?? [];
    for (const listener of list) listener(event);
  }

  focus() {
    this.focused = true;
  }

  requestSubmit() {
    this.dispatch('submit', { preventDefault: () => undefined });
  }
}

describe('markdown hardening', () => {
  it('enables GFM tables and strikethrough while disabling HTML, links, images, autolinks, and references', async () => {
    const md = createHardenedMarkdown();

    const tableHtml = md.render('| Col A | Col B |\n| --- | --- |\n| 1 | 2 |');
    expect(tableHtml).toContain('<table>');
    expect(tableHtml).toContain('<th>Col A</th>');
    expect(tableHtml).toContain('<td>2</td>');

    expect(md.render('~~removed~~')).toContain('<s>removed</s>');

    const unsafe = md.render(
      [
        '<script>alert(1)</script>',
        '[click](https://evil.test)',
        '<https://evil.test>',
        '![img](https://evil.test/x.png)',
        '[ref][id]\n\n[id]: https://evil.test',
        'https://evil.test',
      ].join('\n\n'),
    );
    expect(unsafe).not.toContain('<script');
    expect(unsafe).not.toContain('<a ');
    expect(unsafe).not.toContain('<img');
  });

  it('handles link-reference ReDoS payloads quickly with reference rule disabled', async () => {
    const md = createHardenedMarkdown();
    const payload = `[a]: ${' '.repeat(20_000)}\n`.repeat(5);
    const start = performance.now();
    md.render(payload);
    expect(performance.now() - start).toBeLessThan(250);
  });
});

describe('chat.js webview behavior', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalGlobals = {
    window: globals['window'],
    document: globals['document'],
    navigator: globals['navigator'],
    requestAnimationFrame: globals['requestAnimationFrame'],
    cancelAnimationFrame: globals['cancelAnimationFrame'],
    acquireVsCodeApi: globals['acquireVsCodeApi'],
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    for (const [key, value] of Object.entries(originalGlobals)) {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  });

  async function mountWebview(includeExtendedDom = false) {
    vi.useFakeTimers();
    const posted: Record<string, unknown>[] = [];
    const windowListeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
    const docListeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
    const frames = new Map<number, () => void>();
    let nextFrame = 1;
    let clipboardText = '';
    let activeSelection: {
      isCollapsed: boolean;
      rangeCount: number;
      getRangeAt: (index: number) => { commonAncestorContainer: FakeNode };
    } = {
      isCollapsed: true,
      rangeCount: 0,
      getRangeAt: () => ({ commonAncestorContainer: new FakeText('') }),
    };

    const conversation = new FakeElement('main');
    const welcome = new FakeElement('section');
    const contextHint = new FakeElement('p');
    const explainBtn = new FakeElement('button');
    explainBtn.dataset['action'] = 'explain';
    explainBtn.disabled = true;
    const docBtn = new FakeElement('button');
    docBtn.dataset['action'] = 'doc';
    docBtn.disabled = true;
    const fixBtn = new FakeElement('button');
    fixBtn.dataset['action'] = 'fix';
    fixBtn.disabled = true;
    const reviewBtn = new FakeElement('button');
    reviewBtn.dataset['action'] = 'review';
    reviewBtn.disabled = true;
    const commitBtn = new FakeElement('button');
    commitBtn.dataset['action'] = 'commit';
    commitBtn.disabled = true;
    welcome.append(contextHint, explainBtn, docBtn, fixBtn, reviewBtn, commitBtn);

    const turns = new FakeElement('div');
    const form = new FakeElement('form');
    const input = new FakeElement('textarea');
    input.form = form;
    const send = new FakeElement('button');
    send.disabled = true;
    const stop = new FakeElement('button');
    stop.hidden = true;
    const shortcuts = new FakeElement('div');
    const activity = new FakeElement('div');
    const readiness = new FakeElement('span');

    const conversationSelect = new FakeElement('select');
    const newChatBtn = new FakeElement('button');
    const deleteChatBtn = new FakeElement('button');
    deleteChatBtn.hidden = true;
    const contextBar = new FakeElement('div');
    const pinContextBtn = new FakeElement('button');
    const budgetContainer = new FakeElement('div');
    budgetContainer.hidden = true;
    const budgetMeter = new FakeElement('progress');
    const budgetLabel = new FakeElement('span');
    const slashMenu = new FakeElement('div');
    slashMenu.hidden = true;
    const historyToggleBtn = new FakeElement('button');
    const historyPanel = new FakeElement('div');
    historyPanel.hidden = true;
    const tempChatBtn = new FakeElement('button');
    const tempBanner = new FakeElement('div');
    tempBanner.hidden = true;
    const exitTempChatBtn = new FakeElement('button');
    const findRelatedBtn = new FakeElement('button');
    const relatedPanel = new FakeElement('div');
    relatedPanel.hidden = true;
    const relatedTitle = new FakeElement('span');
    const relatedStatus = new FakeElement('p');
    const relatedList = new FakeElement('div');
    const dismissRelatedBtn = new FakeElement('button');
    const contextPreview = new FakeElement('div');
    contextPreview.hidden = true;
    const contextPreviewTitle = new FakeElement('span');
    const contextPreviewBody = new FakeElement('pre');
    const closeContextPreviewBtn = new FakeElement('button');

    const byId: Record<string, FakeElement> = {
      conversation,
      welcome,
      'context-hint': contextHint,
      turns,
      prompt: input,
      send,
      stop,
      shortcuts,
      activity,
      readiness,
      ...(includeExtendedDom
        ? {
            'conversation-select': conversationSelect,
            'new-chat': newChatBtn,
            'delete-chat': deleteChatBtn,
            'context-bar': contextBar,
            'pin-context': pinContextBtn,
            'budget-container': budgetContainer,
            'budget-meter': budgetMeter,
            'budget-label': budgetLabel,
            'slash-menu': slashMenu,
            'history-toggle': historyToggleBtn,
            'history-panel': historyPanel,
            'temp-chat': tempChatBtn,
            'temp-banner': tempBanner,
            'exit-temp-chat': exitTempChatBtn,
            'find-related': findRelatedBtn,
            'related-panel': relatedPanel,
            'related-title': relatedTitle,
            'related-status': relatedStatus,
            'related-list': relatedList,
            'dismiss-related': dismissRelatedBtn,
            'context-preview': contextPreview,
            'context-preview-title': contextPreviewTitle,
            'context-preview-body': contextPreviewBody,
            'close-context-preview': closeContextPreviewBtn,
          }
        : {}),
    };

    const fakeDoc = {
      activeElement: null as FakeElement | null,
      visibilityState: 'visible',
      hasFocus: () => true,
      getElementById: (id: string) => byId[id] ?? null,
      querySelector: (selector: string) => (selector === 'form' ? form : null),
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => new FakeText(text),
      addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(listener);
        docListeners.set(type, list);
      },
    };

    const fakeWindow = {
      origin: WEBVIEW_ORIGIN,
      addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(listener);
        windowListeners.set(type, list);
      },
      getSelection: () => activeSelection,
    };

    const fakeNavigator = {
      clipboard: {
        writeText: vi.fn(async (text: string) => {
          clipboardText = text;
        }),
      },
    };

    Object.defineProperty(globalThis, 'window', {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: fakeNavigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: () => void) => {
        const id = nextFrame++;
        frames.set(id, cb);
        return id;
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => {
        frames.delete(id);
      },
      configurable: true,
      writable: true,
    });
    (globalThis as Record<string, unknown>)['acquireVsCodeApi'] = () => ({
      postMessage: (message: Record<string, unknown>) => posted.push(message),
    });

    // @ts-expect-error media/chat/chat.js is an untyped webview script bundled by esbuild.
    await import('../../media/chat/chat.js');

    return {
      posted,
      elements: {
        welcome,
        explainBtn,
        docBtn,
        fixBtn,
        reviewBtn,
        commitBtn,
        turns,
        form,
        input,
        send,
        stop,
        shortcuts,
        activity,
        conversationSelect,
        newChatBtn,
        deleteChatBtn,
        contextBar,
        pinContextBtn,
        budgetContainer,
        budgetMeter,
        budgetLabel,
        slashMenu,
        historyToggleBtn,
        historyPanel,
        tempChatBtn,
        tempBanner,
        exitTempChatBtn,
        findRelatedBtn,
        relatedPanel,
        relatedTitle,
        relatedStatus,
        relatedList,
        dismissRelatedBtn,
        contextPreview,
        contextPreviewTitle,
        contextPreviewBody,
        closeContextPreviewBtn,
      },
      clipboard: fakeNavigator.clipboard,
      getClipboardText: () => clipboardText,
      setSelection: (node: FakeNode | null) => {
        if (!node) {
          activeSelection = {
            isCollapsed: true,
            rangeCount: 0,
            getRangeAt: () => ({ commonAncestorContainer: new FakeText('') }),
          };
        } else {
          activeSelection = {
            isCollapsed: false,
            rangeCount: 1,
            getRangeAt: () => ({ commonAncestorContainer: node }),
          };
        }
      },
      sendFromHost: (data: Record<string, unknown>, origin = WEBVIEW_ORIGIN) => {
        for (const listener of windowListeners.get('message') ?? []) listener({ data, origin });
      },
      dispatchDoc: (type: string, event: Record<string, unknown> = {}) => {
        for (const listener of docListeners.get(type) ?? []) listener(event);
      },
      flushFrames: () => {
        const pending = Array.from(frames.entries());
        frames.clear();
        for (const [, cb] of pending) cb();
      },
    };
  }

  it('ignores messages that do not come from the webview host origin', async () => {
    const env = await mountWebview();
    const state = {
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [{ user: 'Hi', assistant: 'Hello from the host', notice: '', format: 'markdown' }],
      busy: false,
      readiness: 'On device',
    };

    env.sendFromHost(state, 'https://attacker.example');
    env.sendFromHost({ ...state, turns: [] }, 'null');
    expect(env.elements.turns.querySelector('.answer')).toBeNull();

    env.sendFromHost(state);
    expect(env.elements.turns.querySelector('.answer')?.innerHTML).toContain('Hello from the host');
  });

  it('debounces draft saves, avoids empty draft overwrite on submit, and restores rejected drafts', async () => {
    const env = await mountWebview();
    expect(env.posted).toEqual([{ type: 'ready' }]);
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [],
      busy: false,
      readiness: 'On device',
    });

    // Rapid typing should debounce draft IPC to a single post after 250ms.
    env.elements.input.value = 'h';
    env.elements.input.dispatch('input');
    env.elements.input.value = 'he';
    env.elements.input.dispatch('input');
    env.elements.input.value = 'hello';
    env.elements.input.dispatch('input');
    expect(env.posted).toEqual([]);

    vi.advanceTimersByTime(250);
    expect(env.posted).toEqual([{ type: 'draft', conversationId: 'conv-1', text: 'hello' }]);
    env.posted.length = 0;

    // Submitting sends 'send' and does NOT post an empty 'draft' message.
    env.elements.input.value = 'hello world';
    env.elements.input.dispatch('input');
    env.elements.form.requestSubmit();
    vi.advanceTimersByTime(500);
    expect(env.posted).toEqual([{ type: 'send', conversationId: 'conv-1', text: 'hello world' }]);
    expect(env.elements.input.value).toBe('');

    // Host rejects send while busy and sends restoreDraft.
    env.elements.input.focused = false;
    env.sendFromHost({
      type: 'restoreDraft',
      conversationId: 'conv-1',
      text: 'hello world',
    });
    expect(env.elements.input.value).toBe('hello world');
    expect(env.elements.input.focused).toBe(true);
    expect(env.elements.send.disabled).toBe(false);
  });

  it('guards starter buttons with submitting state and does not swallow Enter while busy', async () => {
    const env = await mountWebview();
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      hasStagedChanges: true,
      turns: [],
      busy: false,
      readiness: 'On device',
    });

    expect(env.elements.commitBtn.disabled).toBe(false);
    expect(env.elements.explainBtn.disabled).toBe(false);

    // Clicking a starter disables all starters immediately until state syncs back.
    env.elements.welcome.dispatch('click', { target: env.elements.explainBtn });
    expect(env.posted).toEqual([{ type: 'action', conversationId: 'conv-1', action: 'explain' }]);
    expect(env.elements.explainBtn.disabled).toBe(true);
    expect(env.elements.commitBtn.disabled).toBe(true);

    // Second click before state sync is ignored.
    env.elements.welcome.dispatch('click', { target: env.elements.commitBtn });
    expect(env.posted).toHaveLength(1);

    // While busy, pressing Enter does not call preventDefault() and hints status.
    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      turns: [{ user: 'Explain selection', assistant: '', notice: '', format: 'markdown' }],
      busy: true,
      readiness: 'On device',
    });
    const preventDefault = vi.fn();
    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      preventDefault,
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(env.elements.activity.textContent).toContain('Escape');
  });

  it('preserves active user selection during streaming deltas and provides Copy button on code blocks', async () => {
    const env = await mountWebview();

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [{ user: 'show code', assistant: '', notice: '', format: 'markdown' }],
      busy: true,
      readiness: 'On device',
    });

    // First delta paints a fenced code block with a Copy button.
    env.sendFromHost({ type: 'delta', text: '```ts\nconst x = 1;\n```\n' });
    env.flushFrames();

    const copyBtn = env.elements.turns.querySelector('button.copy-code');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy ts code');

    // Simulate active text selection inside latest answer.
    const answerNode = env.elements.turns.querySelector('pre');
    expect(answerNode).not.toBeNull();
    env.setSelection(answerNode);

    const htmlBefore = answerNode?.parentElement?.parentElement?.innerHTML;
    env.sendFromHost({ type: 'delta', text: 'More streaming text' });
    env.flushFrames();
    // Paint was deferred so selection was not wiped.
    expect(answerNode?.parentElement?.parentElement?.innerHTML).toBe(htmlBefore);

    // Clearing selection triggers deferred paint on next animation frame.
    env.setSelection(null);
    env.dispatchDoc('selectionchange');
    env.flushFrames();
    const updatedAnswer = env.elements.turns.querySelector('pre')?.parentElement?.parentElement;
    expect(updatedAnswer?.innerHTML).toContain('More streaming text');

    // Clicking Copy writes code to clipboard and updates button feedback.
    const latestCopyBtn = env.elements.turns.querySelector('button.copy-code');
    expect(latestCopyBtn).not.toBeNull();
    env.elements.turns.dispatch('click', { target: latestCopyBtn });
    await Promise.resolve();
    expect(env.clipboard.writeText).toHaveBeenCalledWith('const x = 1;');
    expect(env.getClipboardText()).toBe('const x = 1;');
    expect(latestCopyBtn?.textContent).toBe('Copied');
    expect(latestCopyBtn?.dataset['copied']).toBe('true');

    vi.advanceTimersByTime(1500);
    expect(latestCopyBtn?.textContent).toBe('Copy');
    expect(latestCopyBtn?.dataset['copied']).toBeUndefined();

    // Literal code replies (format === 'code') also receive a Copy button.
    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [
        {
          user: 'show code',
          assistant: '```ts\nconst x = 1;\n```\nMore streaming text',
          notice: '',
          format: 'markdown',
        },
        {
          user: 'Document selection',
          assistant: '/// Doubles the input.',
          notice: '',
          format: 'code',
        },
      ],
      busy: false,
      readiness: 'On device',
    });
    const allCopyButtons = env.elements.turns.querySelectorAll('button.copy-code');
    expect(allCopyButtons).toHaveLength(2);
    const literalCopyBtn = allCopyButtons[1];
    env.elements.turns.dispatch('click', { target: literalCopyBtn });
    await Promise.resolve();
    expect(env.getClipboardText()).toBe('/// Doubles the input.');
  });

  it('renders context chips, toggles/removes them, pins context, and updates budget bar synchronously', async () => {
    const env = await mountWebview(true);
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      turns: [],
      busy: false,
      readiness: 'On device',
      contextChips: [
        {
          id: 'sel-1',
          kind: 'selection',
          source: 'auto',
          label: 'Selection (app.ts)',
          tokens: 140,
          exact: false,
          pinned: false,
          enabled: true,
        },
        {
          id: 'pin-1',
          kind: 'file',
          source: 'pinned',
          label: 'utils.ts',
          tokens: 300,
          exact: true,
          pinned: true,
          enabled: true,
        },
        {
          id: 'auto:stagedDiff',
          kind: 'stagedDiff',
          source: 'auto',
          label: 'Staged diff',
          detail: '3 files',
          tokens: 0,
          exact: false,
          pinned: false,
          enabled: false,
          lazy: true,
        },
        {
          id: 'auto:outline',
          kind: 'outline',
          source: 'auto',
          label: 'Symbol outline',
          detail: 'app.ts',
          tokens: 0,
          exact: false,
          pinned: false,
          enabled: false,
          lazy: true,
        },
      ],
      budget: {
        usedInputTokens: 2600,
        inputBudget: 3000,
        reservedOutput: 1024,
        totalWindow: 4096,
        exact: false,
        overflow: false,
      },
      slashCommands: [],
      conversations: [{ id: 'conv-1', title: 'New chat', updatedAt: 100, turnCount: 0 }],
      canInsertOrApply: false,
    });

    // Disabled chips are collapsed behind '+2 available' by default.
    const togglesBeforeExpand = env.elements.contextBar.querySelectorAll('button.chip-toggle');
    expect(togglesBeforeExpand).toHaveLength(2);
    expect(togglesBeforeExpand[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(env.elements.contextBar.querySelectorAll('button.chip-remove')).toHaveLength(1);
    const moreBtn = env.elements.contextBar.querySelector('button.chips-more-btn');
    expect(moreBtn).not.toBeNull();
    expect(moreBtn?.textContent).toBe('+2 available');
    expect(moreBtn?.getAttribute('aria-expanded')).toBe('false');

    // Expanding '+2 available' reveals disabled chips with aria-pressed="false" and detail instead of '~0 tok'.
    env.elements.contextBar.dispatch('click', { target: moreBtn });
    const toggles = env.elements.contextBar.querySelectorAll('button.chip-toggle');
    expect(toggles).toHaveLength(4);
    expect(toggles[2]?.getAttribute('aria-pressed')).toBe('false');
    expect(toggles[2]?.querySelector('.chip-tokens')?.textContent).toBe('3 files');
    expect(toggles[2]?.querySelector('.chip-tokens')?.textContent).not.toContain('~0 tok');
    const hideBtn = env.elements.contextBar.querySelector('button.chips-more-btn');
    expect(hideBtn?.textContent).toBe('Hide available');
    expect(hideBtn?.getAttribute('aria-expanded')).toBe('true');

    // Budget bar reflects >= 85% warning state.
    expect(env.elements.budgetContainer.hidden).toBe(false);
    expect(env.elements.budgetContainer.classList.contains('warning')).toBe(true);
    expect(env.elements.budgetMeter.getAttribute('aria-valuenow')).toBe('2600');
    expect(env.elements.budgetLabel.textContent).toContain('Near limit');

    // Typing updates budget bar synchronously into overflow before debounce completes.
    env.elements.input.value = 'x'.repeat(500);
    env.elements.input.dispatch('input');
    expect(env.elements.budgetContainer.classList.contains('overflow')).toBe(true);
    expect(env.elements.budgetLabel.textContent).toContain('Over budget');

    // Toggling auto chip posts toggleContext; removing pinned chip posts removeContext; + Pin posts pinContext.
    env.elements.contextBar.dispatch('click', { target: toggles[0] });
    expect(env.posted).toContainEqual({
      type: 'toggleContext',
      conversationId: 'conv-1',
      itemId: 'sel-1',
      enabled: false,
    });

    env.elements.contextBar.dispatch('click', { target: toggles[2] });
    expect(env.posted).toContainEqual({
      type: 'toggleContext',
      conversationId: 'conv-1',
      itemId: 'auto:stagedDiff',
      enabled: true,
    });

    const removeBtn = env.elements.contextBar.querySelector('button.chip-remove');
    env.elements.contextBar.dispatch('click', { target: removeBtn });
    expect(env.posted).toContainEqual({
      type: 'removeContext',
      conversationId: 'conv-1',
      itemId: 'pin-1',
    });

    env.elements.pinContextBtn.dispatch('click', { target: env.elements.pinContextBtn });
    expect(env.posted).toContainEqual({
      type: 'pinContext',
      conversationId: 'conv-1',
      target: 'pick',
    });
  });

  it('gates welcome fix and review actions on cursor diagnostics and staged changes, and anchors slash popover via CSS', async () => {
    const env = await mountWebview(true);
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [],
      busy: false,
      readiness: 'On device',
      hasCursorDiagnostic: false,
      hasStagedChanges: false,
    });
    expect(env.elements.fixBtn.disabled).toBe(true);
    expect(env.elements.reviewBtn.disabled).toBe(true);
    expect(env.elements.commitBtn.hidden).toBe(true);
    expect(env.elements.explainBtn.hidden).toBe(true);

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [],
      busy: false,
      readiness: 'On device',
      hasCursorDiagnostic: true,
      hasStagedChanges: true,
    });
    expect(env.elements.fixBtn.disabled).toBe(false);
    expect(env.elements.reviewBtn.disabled).toBe(false);
    expect(env.elements.commitBtn.hidden).toBe(false);

    env.elements.welcome.dispatch('click', { target: env.elements.fixBtn });
    expect(env.posted).toContainEqual({ type: 'action', conversationId: 'conv-1', action: 'fix' });

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [],
      busy: false,
      readiness: 'On device',
      hasCursorDiagnostic: false,
      hasStagedChanges: true,
    });
    env.elements.welcome.dispatch('click', { target: env.elements.reviewBtn });
    expect(env.posted).toContainEqual({
      type: 'action',
      conversationId: 'conv-1',
      action: 'review',
    });

    const cssPath = fileURLToPath(new URL('../../media/chat/chat.css', import.meta.url));
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/\.slash-menu\s*\{[^}]*position:\s*absolute/s);
    expect(css).toMatch(/\.slash-menu\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*4px\)/s);
    expect(css).toMatch(/\.context-chip\.disabled\s*\{[^}]*border-style:\s*dashed/s);
  });

  it('supports / command palette keyboard navigation, Tab fill, Escape close, and Enter execution', async () => {
    const env = await mountWebview(true);
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: undefined,
      turns: [],
      busy: false,
      readiness: 'On device',
      slashCommands: [
        {
          id: 'explain',
          command: 'explain',
          title: 'Explain',
          description: 'Explain selected code',
          source: 'builtin',
        },
        {
          id: 'review',
          command: 'review',
          title: 'Review staged',
          description: 'Review staged changes',
          source: 'builtin',
        },
        {
          id: 'tests',
          command: 'tests',
          title: 'Generate tests',
          description: 'Generate unit test skeleton',
          source: 'builtin',
        },
      ],
    });

    env.elements.input.value = '/';
    env.elements.input.dispatch('input');
    expect(env.elements.slashMenu.hidden).toBe(false);
    expect(env.elements.input.getAttribute('aria-expanded')).toBe('true');
    expect(env.elements.input.getAttribute('aria-activedescendant')).toBe('slash-opt-0');

    // ArrowDown moves selection to 'review' (index 1).
    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'ArrowDown',
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
    });
    expect(env.elements.input.getAttribute('aria-activedescendant')).toBe('slash-opt-1');

    // ArrowUp wraps/moves back to index 0; ArrowDown twice returns to index 1.
    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'ArrowUp',
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
    });
    expect(env.elements.input.getAttribute('aria-activedescendant')).toBe('slash-opt-0');

    // Tab fills '/explain ' and closes menu.
    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'Tab',
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
    });
    expect(env.elements.input.value).toBe('/explain ');
    expect(env.elements.slashMenu.hidden).toBe(true);

    // Filter with '/re' -> matches 'review'; Escape closes menu; typing '/rev' reopens and Enter submits.
    env.elements.input.value = '/re';
    env.elements.input.dispatch('input');
    expect(env.elements.slashMenu.querySelectorAll('.slash-option')).toHaveLength(1);

    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'Escape',
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
    });
    expect(env.elements.slashMenu.hidden).toBe(true);
    expect(env.elements.input.getAttribute('aria-expanded')).toBe('false');

    env.elements.input.value = '/rev';
    env.elements.input.dispatch('input');
    expect(env.elements.slashMenu.hidden).toBe(false);
    env.dispatchDoc('keydown', {
      target: env.elements.input,
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
    });
    expect(env.posted).toContainEqual({
      type: 'send',
      conversationId: 'conv-1',
      text: '/review',
    });
  });

  it('provides Insert and Apply diff code-block toolbar actions, reply stats, Regenerate, follow-ups, and switcher', async () => {
    const env = await mountWebview(true);
    env.posted.length = 0;

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      turns: [
        {
          id: 't-1',
          format: 'markdown',
          workflowId: 'fix',
          user: 'Fix bug',
          assistant: '```ts\nconst fixed = 42;\n```',
          notice: '',
          stats: {
            onDevice: true,
            firstTokenMs: 142,
            totalMs: 600,
            tokensPerSec: 28.4,
            chunkCount: 2,
          },
          followUps: [{ id: 'tests', label: 'Generate tests', workflowId: 'tests' }],
        },
      ],
      busy: false,
      readiness: 'On device',
      conversations: [
        { id: 'conv-1', title: 'Fix bug', updatedAt: 200, turnCount: 1 },
        { id: 'conv-2', title: 'Earlier chat', updatedAt: 100, turnCount: 1 },
      ],
      canInsertOrApply: true,
    });

    // Verify parent chain .answer > .code-block > (.code-header + pre).
    const pre = env.elements.turns.querySelector('pre');
    expect(pre?.parentElement?.classList.contains('code-block')).toBe(true);
    expect(pre?.parentElement?.parentElement?.classList.contains('answer')).toBe(true);

    const insertBtn = env.elements.turns.querySelector('button.insert-code');
    const applyBtn = env.elements.turns.querySelector('button.apply-code');
    expect(insertBtn?.disabled).toBe(false);
    expect(applyBtn?.disabled).toBe(false);

    env.elements.turns.dispatch('click', { target: insertBtn });
    expect(env.posted).toContainEqual({
      type: 'codeAction',
      conversationId: 'conv-1',
      operation: 'insert',
      code: 'const fixed = 42;',
      languageId: 'ts',
    });

    env.elements.turns.dispatch('click', { target: applyBtn });
    expect(env.posted).toContainEqual({
      type: 'codeAction',
      conversationId: 'conv-1',
      operation: 'applyDiff',
      code: 'const fixed = 42;',
      languageId: 'ts',
    });

    // Reply stats & Regenerate double-click guard & follow-ups.
    const statsEl = env.elements.turns.querySelector('.reply-stats');
    expect(statsEl?.textContent).toBe('On-device · first token 142 ms · 28.4 tok/s · 2 chunks');

    const regenBtn = env.elements.turns.querySelector('button.regenerate-btn');
    env.elements.turns.dispatch('click', { target: regenBtn });
    expect(regenBtn?.disabled).toBe(true);
    // Second click before state sync is blocked by submitting guard.
    env.elements.turns.dispatch('click', { target: regenBtn });
    expect(env.posted.filter((m) => m['type'] === 'regenerate')).toHaveLength(1);

    // Sync state back to unlock footer actions, then click follow-up.
    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      turns: [
        {
          id: 't-1',
          format: 'markdown',
          workflowId: 'fix',
          user: 'Fix bug',
          assistant: '```ts\nconst fixed = 42;\n```',
          notice: '',
          stats: {
            onDevice: true,
            firstTokenMs: 142,
            totalMs: 600,
            tokensPerSec: 28.4,
            chunkCount: 2,
          },
          followUps: [{ id: 'tests', label: 'Generate tests', workflowId: 'tests' }],
        },
      ],
      busy: false,
      readiness: 'On device',
      conversations: [
        { id: 'conv-1', title: 'Fix bug', updatedAt: 200, turnCount: 1 },
        { id: 'conv-2', title: 'Earlier chat', updatedAt: 100, turnCount: 1 },
      ],
      canInsertOrApply: true,
    });

    const followUpBtn = env.elements.turns.querySelector('button.followup-btn');
    env.elements.turns.dispatch('click', { target: followUpBtn });
    expect(followUpBtn?.disabled).toBe(true);
    env.elements.turns.dispatch('click', { target: followUpBtn });
    expect(env.posted.filter((m) => m['type'] === 'followUp')).toHaveLength(1);
    expect(env.posted).toContainEqual({
      type: 'followUp',
      conversationId: 'conv-1',
      actionId: 'tests',
      workflowId: 'tests',
      prompt: undefined,
    });

    // Conversation switcher & New / Delete buttons.
    expect(env.elements.deleteChatBtn.hidden).toBe(false);
    env.elements.conversationSelect.value = 'conv-2';
    env.elements.conversationSelect.dispatch('change');
    expect(env.posted).toContainEqual({ type: 'switchConversation', id: 'conv-2' });

    env.elements.newChatBtn.dispatch('click');
    expect(env.posted).toContainEqual({ type: 'newConversation' });

    env.elements.deleteChatBtn.dispatch('click');
    expect(env.posted).toContainEqual({ type: 'deleteConversation', id: 'conv-1' });

    // Regenerating turn replaces existing DOM turn cleanly without duplicating.
    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-1',
      draft: '',
      selectedFile: 'app.ts',
      turns: [
        {
          id: 't-1-regen',
          format: 'markdown',
          workflowId: 'fix',
          user: 'Fix bug',
          assistant: 'Regenerated answer',
          notice: '',
        },
      ],
      busy: false,
      readiness: 'On device',
      canInsertOrApply: false,
    });
    expect(env.elements.turns.querySelectorAll('.exchange')).toHaveLength(1);
    expect(env.elements.turns.querySelector('.answer')?.innerHTML).toContain('Regenerated answer');
  });

  it('supports temporary chat controls, structured coverage notices, inspectable chip previews, and Find related code', async () => {
    const env = await mountWebview(true);

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-saved',
      draft: '',
      selectedFile: 'auth.ts',
      temporary: false,
      turns: [
        {
          id: 't-cov',
          format: 'markdown',
          workflowId: 'review',
          user: 'Review staged changes',
          assistant: 'No issues found in the first 8 of 10 reviewed chunks.',
          notice: 'Reviewed 8 of 10 chunks.',
          notices: [
            {
              kind: 'chunkCoverage',
              text: 'Reviewed 8 of 10 chunks (2 omitted).',
              processedChunks: 8,
              availableChunks: 10,
              omittedChunks: 2,
              omittedLabels: ['src/late.ts:1-40'],
            },
            {
              kind: 'fileTruncated',
              text: 'big.ts was truncated to 32 KiB.',
              fileName: 'big.ts',
              originalBytes: 33_792,
              includedBytes: 32_768,
            },
          ],
        },
      ],
      busy: false,
      readiness: 'On device · 4,096 tokens',
      contextChips: [
        {
          id: 'pin:terminal',
          kind: 'terminal',
          source: 'pinned',
          label: 'Terminal: vitest',
          preview: 'FAIL src/auth.test.ts',
          tokens: 40,
          exact: false,
          pinned: true,
          enabled: true,
          truncated: true,
        },
      ],
      relatedCode: {
        status: 'ready',
        candidates: [
          {
            id: 'cand-1',
            label: 'auth.test.ts:10-25',
            relativePath: 'src/auth.test.ts',
            line: 10,
            endLine: 25,
            reason: 'Test file for auth.ts',
            pinned: false,
          },
        ],
      },
      conversations: [{ id: 'conv-saved', title: 'Review', updatedAt: 100, turnCount: 1 }],
      canInsertOrApply: true,
    });

    // Structured notices render distinctly.
    const noticeEls = env.elements.turns.querySelectorAll('.turn-notice');
    expect(noticeEls).toHaveLength(2);
    expect(noticeEls[0]?.dataset['noticeKind']).toBe('chunkCoverage');
    expect(noticeEls[1]?.dataset['noticeKind']).toBe('fileTruncated');

    // Inspectable chip preview opens #context-preview.
    const inspectBtn = env.elements.contextBar.querySelector('button.chip-inspect');
    expect(inspectBtn).not.toBeNull();
    env.elements.contextBar.dispatch('click', { target: inspectBtn });
    expect(env.elements.contextPreview.hidden).toBe(false);
    expect(env.elements.contextPreviewBody.textContent).toContain('FAIL src/auth.test.ts');

    // Find related code trigger, candidate pin, and dismiss.
    env.elements.findRelatedBtn.dispatch('click');
    expect(env.posted).toContainEqual({
      type: 'findRelatedCode',
      conversationId: 'conv-saved',
    });

    expect(env.elements.relatedPanel.hidden).toBe(false);
    const pinCandidateBtn = env.elements.relatedList.querySelector('button.related-pin-btn');
    expect(pinCandidateBtn).not.toBeNull();
    env.elements.relatedList.dispatch('click', { target: pinCandidateBtn });
    expect(env.posted).toContainEqual({
      type: 'pinRelatedCode',
      conversationId: 'conv-saved',
      candidateId: 'cand-1',
    });

    env.elements.dismissRelatedBtn.dispatch('click');
    expect(env.posted).toContainEqual({
      type: 'dismissRelatedCode',
      conversationId: 'conv-saved',
    });

    // Temporary chat button starts a temporary chat; banner appears when temporary: true.
    env.elements.tempChatBtn.dispatch('click');
    expect(env.posted).toContainEqual({ type: 'newConversation', temporary: true });

    env.sendFromHost({
      type: 'state',
      conversationId: 'conv-temp',
      draft: '',
      selectedFile: undefined,
      temporary: true,
      turns: [],
      busy: false,
      readiness: 'On device · 4,096 tokens',
      conversations: [{ id: 'conv-saved', title: 'Review', updatedAt: 100, turnCount: 1 }],
      canInsertOrApply: false,
    });
    expect(env.elements.tempBanner.hidden).toBe(false);
    expect(env.elements.deleteChatBtn.hidden).toBe(true);

    // Exiting temporary chat requests a new saved conversation.
    env.elements.exitTempChatBtn.dispatch('click');
    expect(env.posted).toContainEqual({ type: 'newConversation', temporary: false });
  });
});
