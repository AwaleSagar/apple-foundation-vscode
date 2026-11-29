import * as vscode from 'vscode';

/** The subset of the built-in Git extension API (version 1) this extension uses. */
export interface Repository {
  rootUri: vscode.Uri;
  inputBox: { value: string };
  diff(cached: boolean): Promise<string>;
  ui?: { selected: boolean };
}

interface GitAPI {
  state?: 'uninitialized' | 'initialized';
  onDidChangeState?: vscode.Event<'uninitialized' | 'initialized'>;
  repositories: readonly Repository[];
  getRepository(uri: vscode.Uri): Repository | null;
}

interface Git {
  getAPI(version: 1): GitAPI;
}

export const REPOSITORY_SELECTION_CANCELLED = 'Repository selection cancelled.';

async function waitForGitInit(api: GitAPI, timeoutMs = 5_000): Promise<void> {
  if (api.state !== 'uninitialized' || api.repositories.length > 0 || !api.onDidChangeState) {
    return;
  }
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const listener = api.onDidChangeState?.((state) => {
      if (state === 'initialized') finish();
    }) ?? { dispose: () => undefined };
  });
}

/**
 * Resolve the repository for a Git action: the Source Control provider that
 * invoked it, the single selected repository, the active editor's repository,
 * or a quick pick when several are open.
 */
export async function resolveRepository(source?: {
  rootUri?: vscode.Uri | undefined;
}): Promise<Repository> {
  const extension = vscode.extensions.getExtension<Git>('vscode.git');
  if (!extension) throw new Error('Enable the built-in Git extension to use Git context.');
  const api = (await extension.activate()).getAPI(1);
  await waitForGitInit(api);
  const active = vscode.window.activeTextEditor?.document.uri;
  const selected = api.repositories.filter((repo) => repo.ui?.selected);
  let repo = source?.rootUri
    ? api.getRepository(source.rootUri)
    : ((selected.length === 1 ? selected[0] : undefined) ?? (active && api.getRepository(active)));
  if (!repo && !source?.rootUri && api.repositories.length > 1) {
    const choice = await vscode.window.showQuickPick(
      api.repositories.map((repo) => ({ label: repo.rootUri.fsPath, repo })),
      { placeHolder: 'Choose a repository' },
    );
    if (!choice) throw new Error(REPOSITORY_SELECTION_CANCELLED);
    repo = choice.repo;
  }
  if (!repo && !source?.rootUri) repo = api.repositories[0];
  if (!repo) throw new Error('Open a Git repository first.');
  return repo;
}

/** Staged (`staged`) or unstaged tracked (`working`) changes. Empty string when there are none. */
export async function readDiff(repo: Repository, kind: 'staged' | 'working'): Promise<string> {
  return repo.diff(kind === 'staged');
}

export async function getStagedDiff(source?: {
  rootUri?: vscode.Uri | undefined;
}): Promise<string> {
  const repo = await resolveRepository(source);
  const diff = await readDiff(repo, 'staged');
  if (!diff.trim())
    throw new Error('No staged changes. Stage the changes to summarize and try again.');
  return diff;
}
