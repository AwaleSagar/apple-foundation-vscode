import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

const paths = {
  code: 'm5.5 4-4 4 4 4m5-8 4 4-4 4',
  note: 'M3 1.5h7l3 3V14.5H3z M9.5 1.5V5H13 M5.5 8h5m-5 3h4',
  fix: 'M10.5 2.5a3 3 0 0 0-3.7 3.7L2.5 10.5 5 13l4.3-4.3a3 3 0 0 0 3.7-3.7l-1.8 1.8-1.5-1.5z',
  review: 'M2.5 3.5h11M2.5 7.5h7M2.5 11.5h5M10.5 10.5l1.5 1.5 2.5-3',
  commit: 'M1 8h4m6 0h4 M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  device: 'M2.5 2.5h11v8h-11z M1 13h14',
  send: 'M8 13.5v-11m-5 5 5-5 5 5',
  stop: 'M3.5 3.5h9v9h-9z',
  plus: 'M8 3v10M3 8h10',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5l.5-8.5',
};

function icon(name: keyof typeof paths) {
  return `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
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
  <header class="topbar" aria-label="Conversations">
    <select id="conversation-select" aria-label="Recent conversations"></select>
    <div class="topbar-actions">
      <button id="new-chat" type="button" class="topbar-btn" title="New chat" aria-label="New chat">${icon('plus')}</button>
      <button id="delete-chat" type="button" class="topbar-btn" title="Delete conversation" aria-label="Delete conversation" hidden>${icon('trash')}</button>
    </div>
  </header>
  <main id="conversation" aria-label="Conversation" tabindex="0">
    <section id="welcome" aria-labelledby="welcome-title">
      <div class="welcome-content">
        <span class="mark" aria-hidden="true"></span>
        <h1 id="welcome-title">Ask about your code</h1>
        <p id="context-hint">Select code to explain or document it, or stage changes for a commit message.</p>
        <p class="welcome-slash-hint">Type <kbd>/</kbd> for all commands.</p>
        <div class="starters" role="group" aria-label="Workspace actions">
          <button type="button" data-action="explain" aria-describedby="context-hint" disabled>${icon('code')}Explain selection</button>
          <button type="button" data-action="doc" aria-describedby="context-hint" disabled>${icon('note')}Document selection</button>
          <button type="button" data-action="fix" disabled>${icon('fix')}Fix problem at cursor</button>
          <button type="button" data-action="review" disabled>${icon('review')}Review staged changes</button>
          <button type="button" data-action="commit" disabled>${icon('commit')}Draft commit message</button>
        </div>
      </div>
    </section>
    <div id="turns"></div>
  </main>
  <form aria-label="Chat message">
    <div id="context-strip" class="context-strip">
      <div id="context-bar" class="context-bar" role="list" aria-label="Attached context"></div>
      <button id="pin-context" type="button" class="chip-pin" title="Pin context" aria-label="Pin context">+ Pin</button>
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
          placeholder="Ask a coding question or type / for commands…" spellcheck="false"></textarea>
        <div class="tools">
          <span class="model">${icon('device')}<span id="readiness" role="status">Checking Apple Intelligence…</span></span>
          <button id="send" type="submit" class="action" title="Send message (Enter)" aria-label="Send message" disabled>${icon('send')}</button>
          <button id="stop" type="button" class="action" title="Stop reply (Escape)" aria-label="Stop reply" hidden>${icon('stop')}</button>
        </div>
      </div>
    </div>
    <div id="shortcuts"><span><kbd>Enter</kbd> to send</span><span><kbd>Shift+Enter</kbd> for a new line</span></div>
    <div id="activity" role="status" aria-live="polite" class="sr-only"></div>
  </form>
  <script nonce="${nonce}" src="${asset(bundle, 'chat.js')}"></script>
</body>
</html>`;
}
