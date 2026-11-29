import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  isTrusted: false,
  userConfigPrompts: [] as unknown[],
  files: new Map<string, Uint8Array>(),
  trustListeners: new Set<() => void>(),
  configListeners: new Set<(e: { affectsConfiguration: (section: string) => boolean }) => void>(),
  watcherCreateListeners: new Set<() => void>(),
  watcherDeleteListeners: new Set<() => void>(),
  readDirectoryCalls: 0,
  readFileCalls: 0,
  watcherCreateCalls: 0,
}));

vi.mock('vscode', async () => {
  const actual =
    await vi.importActual<typeof import('../test/mocks/vscode')>('../test/mocks/vscode');
  return {
    ...actual,
    workspace: {
      ...actual.workspace,
      get isTrusted() {
        return state.isTrusted;
      },
      workspaceFolders: [{ uri: actual.Uri.file('/workspace'), name: 'workspace', index: 0 }],
      getConfiguration: () => ({
        get: (key: string) => (key === 'prompts' ? state.userConfigPrompts : undefined),
      }),
      onDidGrantWorkspaceTrust: (cb: () => void) => {
        state.trustListeners.add(cb);
        return { dispose: () => state.trustListeners.delete(cb) };
      },
      onDidChangeConfiguration: (
        cb: (e: { affectsConfiguration: (section: string) => boolean }) => void,
      ) => {
        state.configListeners.add(cb);
        return { dispose: () => state.configListeners.delete(cb) };
      },
      createFileSystemWatcher: () => {
        state.watcherCreateCalls += 1;
        return {
          onDidCreate: (cb: () => void) => {
            state.watcherCreateListeners.add(cb);
            return { dispose: () => state.watcherCreateListeners.delete(cb) };
          },
          onDidChange: () => ({ dispose: () => undefined }),
          onDidDelete: (cb: () => void) => {
            state.watcherDeleteListeners.add(cb);
            return { dispose: () => state.watcherDeleteListeners.delete(cb) };
          },
          dispose: () => undefined,
        };
      },
      fs: {
        ...actual.workspace.fs,
        readDirectory: async (uri: { path: string }) => {
          state.readDirectoryCalls += 1;
          const prefix = `${uri.path}/`;
          const entries: [string, number][] = [];
          for (const key of state.files.keys()) {
            if (key.startsWith(prefix)) {
              const name = key.slice(prefix.length);
              if (!name.includes('/')) entries.push([name, 1]);
            }
          }
          return entries;
        },
        readFile: async (uri: { path: string }) => {
          state.readFileCalls += 1;
          const data = state.files.get(uri.path);
          if (!data) throw new Error('ENOENT');
          return data;
        },
      },
    },
  };
});

import {
  MAX_WORKSPACE_PROMPT_BYTES,
  MAX_WORKSPACE_PROMPT_FILES,
  PromptLibraryService,
} from './promptLoader';

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe('PromptLibraryService', () => {
  beforeEach(() => {
    state.isTrusted = false;
    state.userConfigPrompts = [];
    state.files.clear();
    state.trustListeners.clear();
    state.configListeners.clear();
    state.watcherCreateListeners.clear();
    state.watcherDeleteListeners.clear();
    state.readDirectoryCalls = 0;
    state.readFileCalls = 0;
    state.watcherCreateCalls = 0;
  });

  it('strictly ignores .localchat/prompts/*.md when workspace is untrusted and loads after trust is granted', async () => {
    state.userConfigPrompts = [
      { name: 'user-check', title: 'User check', prompt: 'Check {{input}}' },
    ];
    state.files.set(
      '/workspace/.localchat/prompts/security.md',
      encode('---\ntitle: Security review\ncontext: [selection]\n---\nAudit {{selection}}'),
    );

    const service = new PromptLibraryService();
    expect(service.isWorkspaceTrusted).toBe(false);
    expect(service.workspacePromptsBlockedByTrust).toBe(true);
    expect(service.entries.map((e) => e.id)).toEqual(['user:user-check']);
    expect(state.readDirectoryCalls).toBe(0);
    expect(state.readFileCalls).toBe(0);
    expect(state.watcherCreateCalls).toBe(0);

    const changePromise = new Promise<string[]>((resolve) => {
      service.onDidChange((entries) => resolve(entries.map((e) => e.id)));
    });

    // Simulate user granting workspace trust during the session.
    state.isTrusted = true;
    for (const cb of state.trustListeners) cb();

    const updatedIds = await changePromise;
    expect(updatedIds).toEqual(['user:user-check', 'workspace:security']);
    expect(state.watcherCreateCalls).toBe(1);
    expect(service.getEntry('security')?.contextKinds).toEqual(['selection']);

    service.dispose();
  });

  it('enforces file count and byte size caps and reloads on watcher events when trusted', async () => {
    state.isTrusted = true;
    for (let i = 0; i < MAX_WORKSPACE_PROMPT_FILES + 5; i++) {
      const idx = String(i).padStart(2, '0');
      state.files.set(`/workspace/.localchat/prompts/p${idx}.md`, encode(`Prompt ${idx}`));
    }
    state.files.set(
      '/workspace/.localchat/prompts/00-oversized.md',
      encode('x'.repeat(MAX_WORKSPACE_PROMPT_BYTES + 1)),
    );

    const service = new PromptLibraryService();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const workspaceEntries = service.entries.filter((e) => e.origin === 'workspace-file');
    // 00-oversized.md counts toward the 32 scanned files and is skipped for exceeding 16 KiB.
    expect(workspaceEntries).toHaveLength(MAX_WORKSPACE_PROMPT_FILES - 1);
    expect(service.getEntry('00-oversized')).toBeUndefined();

    // Remove oversized file and add a new prompt, then fire watcher create.
    state.files.delete('/workspace/.localchat/prompts/00-oversized.md');
    state.files.set('/workspace/.localchat/prompts/01-fresh.md', encode('Fresh prompt'));
    const reloaded = new Promise<void>((resolve) => {
      const sub = service.onDidChange(() => {
        sub.dispose();
        resolve();
      });
    });
    for (const cb of state.watcherCreateListeners) cb();
    await reloaded;
    expect(service.getEntry('01-fresh')?.template).toBe('Fresh prompt');

    service.dispose();
  });
});
