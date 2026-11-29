import * as vscode from 'vscode';
import type { HelperLogger } from '../native/client';
import {
  MAX_TERMINAL_BYTES,
  MAX_TERMINAL_LINES,
  MAX_TRACKED_TERMINALS,
  type TerminalExecutionSnapshot,
  TerminalRingBuffer,
} from './terminalBuffer';

/**
 * Passive observer using stable VS Code 1.104 shell-integration execution events
 * (`onDidStartTerminalShellExecution`, `onDidEndTerminalShellExecution`,
 * `onDidCloseTerminal`). Never uses proposed APIs or touches the clipboard.
 */
export class TerminalObserver implements vscode.Disposable {
  private readonly buffer: TerminalRingBuffer;
  private readonly terminalIds = new WeakMap<vscode.Terminal, string>();
  private readonly activeSequence = new WeakMap<vscode.Terminal, number>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private nextTerminalSeq = 1;
  private nextExecSeq = 1;
  private disposed = false;

  readonly onDidChange: vscode.Event<void> = this.changeEmitter.event;

  constructor(
    maxBytes = MAX_TERMINAL_BYTES,
    maxLines = MAX_TERMINAL_LINES,
    maxTerminals = MAX_TRACKED_TERMINALS,
    private readonly logger?: HelperLogger,
  ) {
    this.buffer = new TerminalRingBuffer(maxBytes, maxLines, maxTerminals);

    this.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution((event) => {
        this.handleExecutionStart(event);
      }),
      vscode.window.onDidEndTerminalShellExecution((event) => {
        this.handleExecutionEnd(event);
      }),
      vscode.window.onDidCloseTerminal((terminal) => {
        const id = this.terminalIds.get(terminal);
        if (id) {
          this.buffer.remove(id);
          this.terminalIds.delete(terminal);
          this.activeSequence.delete(terminal);
          this.emitChange();
        }
      }),
      vscode.window.onDidChangeActiveTerminal(() => {
        this.emitChange();
      }),
    );
  }

  hasSnapshot(terminal?: vscode.Terminal): boolean {
    return this.getSnapshot(terminal) !== undefined;
  }

  getSnapshot(terminal?: vscode.Terminal): TerminalExecutionSnapshot | undefined {
    const target = terminal ?? vscode.window.activeTerminal;
    if (!target) return undefined;
    const id = this.terminalIds.get(target);
    return id ? this.buffer.get(id) : undefined;
  }

  getLatestSnapshot(): TerminalExecutionSnapshot | undefined {
    return this.buffer.getLatest();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const sub of this.subscriptions) sub.dispose();
    this.subscriptions.length = 0;
    this.changeEmitter.dispose();
    this.buffer.clear();
  }

  private getOrAssignId(terminal: vscode.Terminal): string {
    const existing = this.terminalIds.get(terminal);
    if (existing) return existing;
    const created = `terminal-${this.nextTerminalSeq++}`;
    this.terminalIds.set(terminal, created);
    return created;
  }

  private handleExecutionStart(event: vscode.TerminalShellExecutionStartEvent): void {
    if (this.disposed) return;
    const terminalId = this.getOrAssignId(event.terminal);
    const execSeq = this.nextExecSeq++;
    this.activeSequence.set(event.terminal, execSeq);

    const commandLine = event.execution.commandLine.value;
    const cwd = event.execution.cwd?.fsPath;
    this.buffer.startExecution(terminalId, {
      name: event.terminal.name || 'Terminal',
      commandLine,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    this.emitChange();
    void this.consumeExecution(event.terminal, terminalId, event.execution, execSeq);
  }

  private handleExecutionEnd(event: vscode.TerminalShellExecutionEndEvent): void {
    if (this.disposed) return;
    const id = this.terminalIds.get(event.terminal);
    if (!id) return;
    const commandLine = event.execution.commandLine.value;
    this.buffer.finishExecution(id, event.exitCode, commandLine);
    this.emitChange();
  }

  private async consumeExecution(
    terminal: vscode.Terminal,
    terminalId: string,
    execution: vscode.TerminalShellExecution,
    execSeq: number,
  ): Promise<void> {
    try {
      for await (const chunk of execution.read()) {
        if (this.disposed || this.activeSequence.get(terminal) !== execSeq) break;
        if (chunk) {
          this.buffer.appendOutput(terminalId, chunk);
          this.emitChange();
        }
      }
    } catch (error) {
      if (!this.disposed) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger?.warn(`Terminal shell output stream aborted: ${message}`);
      }
    }
  }

  private emitChange(): void {
    this.changeEmitter.fire();
  }
}
