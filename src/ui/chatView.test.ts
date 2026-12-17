import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { chatView } from './chatView';

function makeWebview() {
  const webview = {
    cspSource: 'vscode-webview://test-source',
    options: {} as vscode.WebviewOptions,
    asWebviewUri: (uri: { path: string }) =>
      `https://test.vscode-cdn.net${uri.path}` as unknown as vscode.Uri,
  };
  return webview as unknown as vscode.Webview;
}

describe('chatView', () => {
  it('sets a strict CSP including base-uri none and form-action none', () => {
    const webview = makeWebview();
    const root = vscode.Uri.file('/ext');
    const html = chatView(webview, root);

    const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch?.[1] ?? '';

    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain('img-src vscode-webview://test-source');
    expect(csp).toContain('style-src vscode-webview://test-source');
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
  });

  it('uses a fresh nonce per render and avoids inline handlers or styles', () => {
    const webview = makeWebview();
    const root = vscode.Uri.file('/ext');
    const first = chatView(webview, root);
    const second = chatView(webview, root);

    const firstNonce = first.match(/nonce="([^"]+)"/)?.[1];
    const secondNonce = second.match(/nonce="([^"]+)"/)?.[1];
    expect(firstNonce).toBeTruthy();
    expect(secondNonce).toBeTruthy();
    expect(firstNonce).not.toBe(secondNonce);

    expect(first).not.toMatch(/\son[a-z]+=/i);
    expect(first).not.toMatch(/\sstyle=/i);
    expect(first).toContain('data-action="commit" disabled');
  });

  it('includes accessible controls for switcher, chips, budget meter, and slash command palette', () => {
    const webview = makeWebview();
    const root = vscode.Uri.file('/ext');
    const html = chatView(webview, root);

    expect(html).toContain('id="conversation-select"');
    expect(html).toContain('id="new-chat"');
    expect(html).toContain('id="delete-chat"');
    expect(html).toContain('id="context-bar"');
    expect(html).toContain('id="pin-context"');
    expect(html).toContain('id="budget-meter"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('class="composer-wrap"');
    expect(html).toContain('id="slash-menu"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="slash-menu"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-action="fix" disabled');
    expect(html).toContain('data-action="review" disabled');
    expect(html).toContain('id="browse-commands"');
    expect(html).toContain('id="start-temporary"');
    expect(html).toContain('id="history-toggle"');
    expect(html).toContain('id="history-panel"');
    expect(html).toContain('id="temp-chat"');
    expect(html).toContain('id="temp-banner"');
    expect(html).toContain('id="exit-temp-chat"');
    expect(html).toContain('id="find-related"');
    expect(html).toContain('id="related-panel"');
    expect(html).toContain('id="related-list"');
    expect(html).toContain('id="context-preview"');
    expect(html).toContain('class="welcome-mark"');
  });
});
