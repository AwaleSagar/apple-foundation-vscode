import * as vscode from 'vscode';
import type { HelperLogger } from '../native/client';

interface GitChange {
  readonly uri: vscode.Uri;
}

interface RepositoryState {
  readonly indexChanges?: readonly GitChange[] | undefined;
  readonly workingTreeChanges?: readonly GitChange[] | undefined;
  readonly onDidChange?: vscode.Event<void> | undefined;
}

interface Repository {
  readonly rootUri: vscode.Uri;
  readonly state?: RepositoryState | undefined;
  readonly ui?: { readonly selected: boolean } | undefined;
  diff(cached: boolean): Promise<string>;
}

interface GitAPI {
  readonly state?: 'uninitialized' | 'initialized' | undefined;
  readonly onDidChangeState?: vscode.Event<'uninitialized' | 'initialized'> | undefined;
  readonly onDidOpenRepository?: vscode.Event<Repository> | undefined;
  readonly onDidCloseRepository?: vscode.Event<Repository> | undefined;
  readonly repositories: readonly Repository[];
  getRepository(uri: vscode.Uri): Repository | null;
}

interface GitExtensionExports {
  getAPI(version: 1): GitAPI;
}

export interface GitSourceRef {
  readonly rootUri?: vscode.Uri | undefined;
}

export interface RepoChangeSummary {
  readonly repoRoot: string;
  readonly rootUri: vscode.Uri;
  readonly stagedCount: number;
  readonly unstagedCount: number;
}

export interface GitDiffResult {
  readonly repoRoot: string;
  readonly diff: string;
}

export interface GitQueryOptions {
  readonly logger?: HelperLogger | undefined;
  readonly onWarning?: ((warning: string) => void) | undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

async function getGitApi(
  activateIfInactive: boolean,
  options?: GitQueryOptions,
): Promise<GitAPI | undefined> {
  const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!extension) return undefined;
  if (!activateIfInactive && !extension.isActive) return undefined;

  try {
    const exports = extension.isActive ? extension.exports : await extension.activate();
    return exports.getAPI(1);
  } catch (error) {
    const detail = errorMessage(error);
    options?.logger?.warn(`Git extension unavailable: ${detail}`);
    options?.onWarning?.(`Git extension unavailable: ${detail}`);
    return undefined;
  }
}

function pickRepositoryPassive(api: GitAPI, source?: GitSourceRef): Repository | undefined {
  if (source?.rootUri) {
    return api.getRepository(source.rootUri) ?? undefined;
  }
  const selected = api.repositories.filter((repo) => repo.ui?.selected);
  if (selected.length === 1) return selected[0];
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const match = api.getRepository(active);
    if (match) return match;
  }
  return api.repositories[0];
}

async function resolveRepositoryForDiff(
  api: GitAPI,
  source: GitSourceRef | undefined,
  allowQuickPick: boolean,
): Promise<Repository | undefined> {
  await waitForGitInit(api);
  const direct = pickRepositoryPassive(api, source);
  if (source?.rootUri) return direct;

  const selected = api.repositories.filter((repo) => repo.ui?.selected);
  const active = vscode.window.activeTextEditor?.document.uri;
  let repo: Repository | undefined =
    (selected.length === 1 ? selected[0] : undefined) ??
    (active ? (api.getRepository(active) ?? undefined) : undefined);

  if (!repo && allowQuickPick && api.repositories.length > 1) {
    const choice = await vscode.window.showQuickPick(
      api.repositories.map((entry) => ({ label: entry.rootUri.fsPath, repo: entry })),
      { placeHolder: 'Choose a repository for the git diff' },
    );
    if (!choice) throw new Error('Repository selection cancelled.');
    repo = choice.repo;
  }

  return repo ?? api.repositories[0];
}

/**
 * Inspect cheap `repo.state` arrays (`indexChanges` / `workingTreeChanges`)
 * without invoking `repo.diff()` or forcing `vscode.git` activation when inactive.
 */
export async function getRepoChangeSummary(
  source?: GitSourceRef,
  options?: GitQueryOptions,
): Promise<RepoChangeSummary | undefined> {
  const api = await getGitApi(false, options);
  if (!api) return undefined;
  if (api.state === 'uninitialized' && api.repositories.length === 0) return undefined;
  const repo = pickRepositoryPassive(api, source);
  if (!repo) return undefined;

  return {
    repoRoot: repo.rootUri.fsPath,
    rootUri: repo.rootUri,
    stagedCount: repo.state?.indexChanges?.length ?? 0,
    unstagedCount: repo.state?.workingTreeChanges?.length ?? 0,
  };
}

/**
 * Fetch staged or unstaged diff non-destructively (returns `undefined` when
 * Git is unavailable, no repo is open, or there are no matching changes).
 */
export async function tryGetGitDiff(
  staged: boolean,
  source?: GitSourceRef,
  options?: GitQueryOptions,
): Promise<GitDiffResult | undefined> {
  const api = await getGitApi(true, options);
  if (!api) return undefined;
  const repo = await resolveRepositoryForDiff(api, source, false);
  if (!repo) return undefined;

  try {
    const diff = await repo.diff(staged);
    if (!diff.trim()) return undefined;
    return { repoRoot: repo.rootUri.fsPath, diff };
  } catch (error) {
    const detail = errorMessage(error);
    options?.logger?.warn(`Failed to read git diff: ${detail}`);
    options?.onWarning?.(`Git diff unavailable: ${detail}`);
    return undefined;
  }
}

/** Fetch the staged diff, throwing user-actionable messages if unavailable/empty. */
export async function getStagedDiff(source?: GitSourceRef): Promise<string> {
  const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!extension) throw new Error('Enable the built-in Git extension to draft a commit.');
  const api = (extension.isActive ? extension.exports : await extension.activate()).getAPI(1);
  const repo = await resolveRepositoryForDiff(api, source, true);
  if (!repo) throw new Error('Open a Git repository to draft a commit.');
  const diff = await repo.diff(true);
  if (!diff.trim()) {
    throw new Error('No staged changes. Stage the changes to summarize and try again.');
  }
  return diff;
}

/** Fetch the unstaged working-tree diff, throwing user-actionable messages if unavailable/empty. */
export async function getUnstagedDiff(source?: GitSourceRef): Promise<string> {
  const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!extension) throw new Error('Enable the built-in Git extension to read working changes.');
  const api = (extension.isActive ? extension.exports : await extension.activate()).getAPI(1);
  const repo = await resolveRepositoryForDiff(api, source, true);
  if (!repo) throw new Error('Open a Git repository to read working changes.');
  const diff = await repo.diff(false);
  if (!diff.trim()) {
    throw new Error('No unstaged changes in the working tree.');
  }
  return diff;
}

/** Subscribe to repository state changes if `vscode.git` is already active. */
export function onDidChangeGitState(
  listener: () => void,
  logger?: HelperLogger,
): vscode.Disposable {
  const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!extension?.isActive) {
    return { dispose: () => undefined };
  }
  let api: GitAPI;
  try {
    api = extension.exports.getAPI(1);
  } catch (error) {
    logger?.warn(`Unable to subscribe to git state: ${errorMessage(error)}`);
    return { dispose: () => undefined };
  }

  const repoSubs = new Map<Repository, vscode.Disposable>();
  const subscribeRepo = (repo: Repository) => {
    if (repoSubs.has(repo)) return;
    const sub = repo.state?.onDidChange?.(() => listener()) ?? { dispose: () => undefined };
    repoSubs.set(repo, sub);
  };

  for (const repo of api.repositories) {
    subscribeRepo(repo);
  }

  const openSub = api.onDidOpenRepository?.((repo) => {
    subscribeRepo(repo);
    listener();
  }) ?? { dispose: () => undefined };

  const closeSub = api.onDidCloseRepository?.((repo) => {
    repoSubs.get(repo)?.dispose();
    repoSubs.delete(repo);
    listener();
  }) ?? { dispose: () => undefined };

  return {
    dispose: () => {
      openSub.dispose();
      closeSub.dispose();
      for (const sub of repoSubs.values()) sub.dispose();
      repoSubs.clear();
    },
  };
}
