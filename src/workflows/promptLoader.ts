import * as vscode from 'vscode';
import { parsePromptMarkdown, parseUserPromptEntries } from './promptLibrary';
import type { PromptLibraryEntry } from './types';

export const MAX_WORKSPACE_PROMPT_FILES = 32;
export const MAX_WORKSPACE_PROMPT_BYTES = 16 * 1024;

type ChangeListener = (entries: readonly PromptLibraryEntry[]) => void;

export class PromptLibraryService implements vscode.Disposable {
  private readonly listeners = new Set<ChangeListener>();
  private readonly disposables: vscode.Disposable[] = [];
  private watcher: vscode.Disposable | undefined;
  private currentEntries: readonly PromptLibraryEntry[] = [];
  private reloadSeq = 0;
  private disposed = false;

  readonly onDidChange: vscode.Event<readonly PromptLibraryEntry[]> = (listener, thisArgs) => {
    const bound: ChangeListener = thisArgs
      ? (entries) => listener.call(thisArgs, entries)
      : listener;
    this.listeners.add(bound);
    return {
      dispose: () => {
        this.listeners.delete(bound);
      },
    };
  };

  constructor() {
    // Load user-level settings immediately; workspace .localchat/prompts/*.md loads async when trusted.
    this.currentEntries = this.readUserEntries();

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('appleFoundation.prompts')) {
          void this.reload();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.reload();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.ensureWatcher();
        void this.reload();
      }),
    );

    if (this.isWorkspaceTrusted) {
      this.ensureWatcher();
      void this.reload();
    }
  }

  get entries(): readonly PromptLibraryEntry[] {
    return this.currentEntries;
  }

  get isWorkspaceTrusted(): boolean {
    return vscode.workspace.isTrusted === true;
  }

  get workspacePromptsBlockedByTrust(): boolean {
    return !this.isWorkspaceTrusted;
  }

  getEntry(idOrName: string): PromptLibraryEntry | undefined {
    const byId = this.currentEntries.find((entry) => entry.id === idOrName);
    if (byId) return byId;
    return this.currentEntries.find((entry) => entry.name === idOrName);
  }

  async reload(): Promise<readonly PromptLibraryEntry[]> {
    if (this.disposed) return this.currentEntries;
    const seq = ++this.reloadSeq;
    const userEntries = this.readUserEntries();
    const workspaceEntries = this.isWorkspaceTrusted ? await this.readWorkspaceEntries() : [];
    if (this.disposed || seq !== this.reloadSeq) {
      return this.currentEntries;
    }
    this.currentEntries = [...userEntries, ...workspaceEntries];
    for (const listener of this.listeners) {
      listener(this.currentEntries);
    }
    return this.currentEntries;
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.dispose();
    this.watcher = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.listeners.clear();
  }

  private ensureWatcher(): void {
    if (this.disposed || this.watcher || !this.isWorkspaceTrusted) return;
    const created = vscode.workspace.createFileSystemWatcher('**/.localchat/prompts/*.md');
    const triggerReload = () => {
      void this.reload();
    };
    const subCreate = created.onDidCreate(triggerReload);
    const subChange = created.onDidChange(triggerReload);
    const subDelete = created.onDidDelete(triggerReload);
    this.watcher = {
      dispose: () => {
        subCreate.dispose();
        subChange.dispose();
        subDelete.dispose();
        created.dispose();
      },
    };
  }

  private readUserEntries(): PromptLibraryEntry[] {
    const raw = vscode.workspace.getConfiguration('appleFoundation').get('prompts');
    return parseUserPromptEntries(raw);
  }

  private async readWorkspaceEntries(): Promise<PromptLibraryEntry[]> {
    // Defense in depth: never read workspace files unless workspace trust is explicitly granted.
    if (!this.isWorkspaceTrusted) return [];
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return [];
    }

    const decoder = new TextDecoder('utf-8');
    const results: PromptLibraryEntry[] = [];
    const seenIds = new Set<string>();
    let totalFilesRead = 0;

    for (const folder of folders) {
      if (totalFilesRead >= MAX_WORKSPACE_PROMPT_FILES) break;
      const promptsDir = vscode.Uri.joinPath(folder.uri, '.localchat', 'prompts');
      let dirEntries: [string, vscode.FileType][];
      try {
        dirEntries = await vscode.workspace.fs.readDirectory(promptsDir);
      } catch {
        continue;
      }

      const mdFiles = dirEntries
        .filter(
          ([name, type]) => type === vscode.FileType.File && name.toLowerCase().endsWith('.md'),
        )
        .map(([name]) => name)
        .sort((a, b) => a.localeCompare(b));

      for (const fileName of mdFiles) {
        if (totalFilesRead >= MAX_WORKSPACE_PROMPT_FILES) break;
        totalFilesRead += 1;
        const fileUri = vscode.Uri.joinPath(promptsDir, fileName);
        try {
          const bytes = await vscode.workspace.fs.readFile(fileUri);
          if (bytes.byteLength > MAX_WORKSPACE_PROMPT_BYTES) continue;
          const text = decoder.decode(bytes);
          const entry = parsePromptMarkdown(text, fileName, fileUri.fsPath || fileUri.path);
          if (!entry || seenIds.has(entry.id)) continue;
          seenIds.add(entry.id);
          results.push(entry);
        } catch {
          // Ignore unreadable prompt files rather than breaking prompt loading.
        }
      }
    }

    return results;
  }
}
