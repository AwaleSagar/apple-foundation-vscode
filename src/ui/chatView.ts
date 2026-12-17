import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

const paths = {
  code: 'm5.5 4-4 4 4 4m5-8 4 4-4 4',
  note: 'M3 1.5h7l3 3V14.5H3z M9.5 1.5V5H13 M5.5 8h5m-5 3h4',
  fix: 'M10.5 2.5a3 3 0 0 0-3.7 3.7L2.5 10.5 5 13l4.3-4.3a3 3 0 0 0 3.7-3.7l-1.8 1.8-1.5-1.5z',
  review: 'M2.5 3.5h11M2.5 7.5h7M2.5 11.5h5M10.5 10.5l1.5 1.5 2.5-3',
  commit: 'M1 8h4m6 0h4 M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  history: 'M8 3.5V8l2.8 1.6 M13.5 8a5.5 5.5 0 1 1-1.6-3.9',
  temporary:
    'M3.5 3h9A1.5 1.5 0 0 1 14 4.5v6A1.5 1.5 0 0 1 12.5 12H7l-3 2.5V12h-.5A1.5 1.5 0 0 1 2 10.5v-6A1.5 1.5 0 0 1 3.5 3z',
  search: 'M7 11.8a4.8 4.8 0 1 0 0-9.6 4.8 4.8 0 0 0 0 9.6zm3.5-1.3L14 14',
  close: 'M4.5 4.5l7 7m0-7-7 7',
  send: 'M8 13.5v-11m-5 5 5-5 5 5',
  stop: 'M3.5 3.5h9v9h-9z',
  plus: 'M8 3v10M3 8h10',
  commands: 'M2 4h2m3 0h7M2 8h2m3 0h7M2 12h2m3 0h7',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5l.5-8.5',
};

function icon(name: keyof typeof paths) {
  const dashAttr = name === 'temporary' ? ' stroke-dasharray="2.4 1.8"' : '';
  return `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round"${dashAttr} aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

function welcomeMark() {
  return `<svg class="welcome-mark" viewBox="0 0 36 36" fill="none" stroke="currentColor"
    stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
    <path d="M7.5 5.5h21a3.5 3.5 0 0 1 3.5 3.5v14a3.5 3.5 0 0 1-3.5 3.5H15l-5.5 4.5v-4.5h-2A3.5 3.5 0 0 1 4 23V9a3.5 3.5 0 0 1 3.5-3.5z"/>
    <path d="M11.5 13l4 3.5-4 3.5M18 20h6"/>
    <circle cx="26.5" cy="11.5" r="1.4" fill="currentColor" stroke="none"/>
  </svg>`;
}

export function chatView(webview: vscode.Webview, root: vscode.Uri) {
  const media = vscode.Uri.joinPath(root, 'media', 'chat');
  const bundle = vscode.Uri.joinPath(root, 'dist', 'webview');
  webview.options = { enableScripts: true, localResourceRoots: [media, bundle] };
  const asset = (directory: vscode.Uri, file: string) =>
    webview.asWebviewUri(vscode.Uri.joinPath(directory, file));
  const nonce = randomBytes(18).toString('base64');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${asset(media, 'chat.css')}">
  <title>Local Chat</title>
</head>
<body>
  <header class="topbar" aria-label="Local Chat controls">
    <div class="status-pill" title="Apple Intelligence on-device status">
      <span class="status-dot" aria-hidden="true"></span>
      <span id="readiness" role="status">Checking Apple Intelligence…</span>
    </div>
    <div class="topbar-actions" role="toolbar" aria-label="Conversation actions">
      <button id="history-toggle" type="button" class="topbar-btn" title="Conversation history" aria-label="Conversation history" aria-expanded="false" aria-controls="history-panel">${icon('history')}</button>
      <button id="temp-chat" type="button" class="topbar-btn" title="Start temporary chat (not saved)" aria-label="Temporary chat" aria-pressed="false">${icon('temporary')}</button>
      <button id="new-chat" type="button" class="topbar-btn" title="New chat" aria-label="New chat">${icon('plus')}</button>
    </div>
  </header>
  <section id="history-panel" class="history-panel" aria-label="Saved conversations" hidden>
    <div class="history-row">
      <select id="conversation-select" aria-label="Recent conversations"></select>
      <button id="delete-chat" type="button" class="topbar-btn" title="Delete conversation" aria-label="Delete conversation" hidden>${icon('trash')}</button>
    </div>
    <p class="history-note">Saved locally in VS Code workspace storage.</p>
  </section>
  <div id="temp-banner" class="temp-banner" role="status" hidden>
    <span class="temp-banner-text">Temporary · Not saved</span>
    <button id="exit-temp-chat" type="button" class="temp-exit-btn">New saved chat</button>
  </div>
  <main id="conversation" aria-label="Conversation" tabindex="0">
    <section id="welcome" aria-labelledby="welcome-title">
      <div class="welcome-content">
        ${welcomeMark()}
        <h1 id="welcome-title">Ask about your code</h1>
        <p id="context-hint">Select code in the editor or ask a question below.</p>
        <div class="starters" role="group" aria-label="Workspace actions">
          <button type="button" data-action="summarize" disabled hidden>${icon('note')}<span class="starter-label">Summarize file</span><span class="starter-cmd" aria-hidden="true">/summarize</span></button>
          <button type="button" data-action="explain" aria-describedby="context-hint" disabled>${icon('code')}<span class="starter-label">Explain selection</span><span class="starter-cmd" aria-hidden="true">/explain</span></button>
          <button type="button" data-action="doc" aria-describedby="context-hint" disabled>${icon('note')}<span class="starter-label">Document selection</span><span class="starter-cmd" aria-hidden="true">/doc</span></button>
          <button type="button" data-action="fix" disabled>${icon('fix')}<span class="starter-label">Fix problem at cursor</span><span class="starter-cmd" aria-hidden="true">/fix</span></button>
          <button type="button" data-action="review" disabled>${icon('review')}<span class="starter-label">Review staged changes</span><span class="starter-cmd" aria-hidden="true">/review</span></button>
          <button type="button" data-action="commit" disabled>${icon('commit')}<span class="starter-label">Draft commit message</span><span class="starter-cmd" aria-hidden="true">/commit</span></button>
          <button type="button" id="browse-commands">${icon('commands')}<span class="starter-label">Browse commands</span><kbd>/</kbd></button>
          <button type="button" id="start-temporary">${icon('temporary')}<span class="starter-label">Start a temporary chat</span></button>
        </div>
      </div>
    </section>
    <div id="turns"></div>
  </main>
  <form aria-label="Chat message">
    <section id="related-panel" class="related-panel" aria-label="Related code suggestions" hidden>
      <div class="related-header">
        <span id="related-title" class="related-title">Related code</span>
        <button id="dismiss-related" type="button" class="icon-btn" title="Dismiss related code" aria-label="Dismiss related code">${icon('close')}</button>
      </div>
      <p id="related-status" class="related-status" hidden></p>
      <ul id="related-list" class="related-list" hidden></ul>
    </section>
    <section id="context-preview" class="context-preview" aria-label="Context preview" hidden>
      <div class="context-preview-header">
        <span id="context-preview-title" class="context-preview-title"></span>
        <button id="close-context-preview" type="button" class="icon-btn" title="Close preview" aria-label="Close context preview">${icon('close')}</button>
      </div>
      <pre id="context-preview-body" class="context-preview-body"></pre>
    </section>
    <div id="context-strip" class="context-strip">
      <div id="context-bar" class="context-bar" role="list" aria-label="Attached context"></div>
      <div class="context-actions">
        <button id="find-related" type="button" class="context-action-btn" title="Find related definitions, callers, and tests" aria-label="Find related code" aria-expanded="false" aria-controls="related-panel">${icon('search')}<span>Related</span></button>
        <button id="pin-context" type="button" class="chip-pin" title="Pin context" aria-label="Pin context">+ Pin</button>
      </div>
    </div>
    <div id="budget-container" class="budget-container" hidden>
      <div class="budget-row">
        <progress id="budget-meter" class="budget-meter" role="progressbar" aria-label="Input token budget" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" value="0" max="100"></progress>
        <span id="budget-label" class="budget-label"></span>
      </div>
    </div>
    <div class="composer-wrap">
      <div id="slash-menu" class="slash-menu" role="listbox" aria-label="Slash commands" hidden></div>
      <div class="composer">
        <textarea id="prompt" rows="2" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="slash-menu" aria-haspopup="listbox" aria-label="Message Local Chat" aria-describedby="shortcuts"
          placeholder="Ask a question or type /…" spellcheck="false"></textarea>
        <div class="tools">
          <div id="shortcuts"><span><kbd>Enter</kbd> send</span><span><kbd>Shift+Enter</kbd> newline</span></div>
          <div class="send-group">
            <button id="send" type="submit" class="action" title="Send message (Enter)" aria-label="Send message" disabled>${icon('send')}</button>
            <button id="stop" type="button" class="action action-stop" title="Stop reply (Escape)" aria-label="Stop reply" hidden>${icon('stop')}</button>
          </div>
        </div>
      </div>
    </div>
    <div id="activity" role="status" aria-live="polite" class="sr-only"></div>
  </form>
  <script nonce="${nonce}" src="${asset(bundle, 'chat.js')}"></script>
</body>
</html>`;
}
