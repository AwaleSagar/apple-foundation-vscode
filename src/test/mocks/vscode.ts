/**
 * Minimal stub of the `vscode` module for unit tests.
 *
 * Unit tests cover pure logic only; anything needing real editor behavior
 * belongs in integration tests run inside the Extension Host. Extend this stub
 * only with members that units under test actually touch.
 */

export class Disposable {
  constructor(private readonly onDispose: () => void = () => undefined) {}

  dispose(): void {
    this.onDispose();
  }

  static from(...disposables: { dispose: () => unknown }[]): Disposable {
    return new Disposable(() => {
      for (const item of disposables) {
        item.dispose();
      }
    });
  }
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(e: T) => unknown>();

  readonly event = (listener: (e: T) => unknown): Disposable => {
    this.listeners.add(listener);
    return new Disposable(() => {
      this.listeners.delete(listener);
    });
  };

  fire(data: T): void {
    for (const listener of Array.from(this.listeners)) {
      listener(data);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export class CancellationTokenSource {
  private cancelled = false;
  private readonly emitter = new EventEmitter<void>();
  readonly token = {
    isCancellationRequested: false,
    onCancellationRequested: this.emitter.event,
  };

  constructor() {
    Object.defineProperty(this.token, 'isCancellationRequested', {
      get: () => this.cancelled,
      enumerable: true,
    });
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export interface PositionLike {
  readonly line: number;
  readonly character: number;
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}

  isBefore(other: PositionLike): boolean {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }

  isBeforeOrEqual(other: PositionLike): boolean {
    return (
      this.line < other.line || (this.line === other.line && this.character <= other.character)
    );
  }

  isAfter(other: PositionLike): boolean {
    return !this.isBeforeOrEqual(other);
  }

  isAfterOrEqual(other: PositionLike): boolean {
    return !this.isBefore(other);
  }

  isEqual(other: PositionLike): boolean {
    return this.line === other.line && this.character === other.character;
  }

  translate(lineDelta = 0, characterDelta = 0): Position {
    return new Position(this.line + lineDelta, this.character + characterDelta);
  }

  with(line = this.line, character = this.character): Position {
    return new Position(line, character);
  }
}

function toPosition(pos: PositionLike): Position {
  return pos instanceof Position ? pos : new Position(pos.line, pos.character);
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(start: PositionLike, end: PositionLike);
  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
  constructor(
    startOrLine: number | PositionLike,
    endOrChar: number | PositionLike,
    endLine?: number,
    endChar?: number,
  ) {
    if (typeof startOrLine === 'number' && typeof endOrChar === 'number') {
      const s = new Position(startOrLine, endOrChar);
      const e = new Position(endLine ?? startOrLine, endChar ?? endOrChar);
      if (e.isBefore(s)) {
        this.start = e;
        this.end = s;
      } else {
        this.start = s;
        this.end = e;
      }
    } else if (typeof startOrLine === 'object' && typeof endOrChar === 'object') {
      const s = toPosition(startOrLine);
      const e = toPosition(endOrChar);
      if (e.isBefore(s)) {
        this.start = e;
        this.end = s;
      } else {
        this.start = s;
        this.end = e;
      }
    } else {
      throw new TypeError('Invalid Range arguments');
    }
  }

  get isEmpty(): boolean {
    return this.start.isEqual(this.end);
  }

  get isSingleLine(): boolean {
    return this.start.line === this.end.line;
  }

  contains(positionOrRange: PositionLike | Range): boolean {
    if ('start' in positionOrRange && 'end' in positionOrRange) {
      return (
        this.start.isBeforeOrEqual(positionOrRange.start) &&
        this.end.isAfterOrEqual(positionOrRange.end)
      );
    }
    return this.start.isBeforeOrEqual(positionOrRange) && this.end.isAfterOrEqual(positionOrRange);
  }

  intersection(range: Range): Range | undefined {
    const start = this.start.isAfter(range.start) ? this.start : range.start;
    const end = this.end.isBefore(range.end) ? this.end : range.end;
    return start.isAfter(end) ? undefined : new Range(start, end);
  }

  isEqual(other: Range): boolean {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }
}

export class Selection extends Range {
  readonly anchor: Position;
  readonly active: Position;

  constructor(anchor: PositionLike, active: PositionLike);
  constructor(
    anchorLine: number,
    anchorCharacter: number,
    activeLine: number,
    activeCharacter: number,
  );
  constructor(
    anchorOrLine: number | PositionLike,
    activeOrChar: number | PositionLike,
    activeLine?: number,
    activeCharacter?: number,
  ) {
    if (typeof anchorOrLine === 'number' && typeof activeOrChar === 'number') {
      const anchor = new Position(anchorOrLine, activeOrChar);
      const active = new Position(activeLine ?? anchorOrLine, activeCharacter ?? activeOrChar);
      super(anchor, active);
      this.anchor = anchor;
      this.active = active;
    } else if (typeof anchorOrLine === 'object' && typeof activeOrChar === 'object') {
      const anchor = toPosition(anchorOrLine);
      const active = toPosition(activeOrChar);
      super(anchor, active);
      this.anchor = anchor;
      this.active = active;
    } else {
      throw new TypeError('Invalid Selection arguments');
    }
  }

  get isReversed(): boolean {
    return this.active.isBefore(this.anchor);
  }
}

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly authority: string,
    readonly path: string,
    readonly query: string,
    readonly fragment: string,
  ) {}

  get fsPath(): string {
    return this.path;
  }

  with(change: {
    scheme?: string;
    authority?: string;
    path?: string;
    query?: string;
    fragment?: string;
  }): Uri {
    return new Uri(
      change.scheme ?? this.scheme,
      change.authority ?? this.authority,
      change.path ?? this.path,
      change.query ?? this.query,
      change.fragment ?? this.fragment,
    );
  }

  toString(): string {
    const auth = this.authority ? `//${this.authority}` : this.scheme === 'file' ? '//' : '';
    const q = this.query ? `?${this.query}` : '';
    const f = this.fragment ? `#${this.fragment}` : '';
    return `${this.scheme}:${auth}${this.path}${q}${f}`;
  }

  static file(path: string): Uri {
    return new Uri('file', '', path, '', '');
  }

  static parse(value: string): Uri {
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(value);
    if (!match) {
      return new Uri('file', '', value, '', '');
    }
    return new Uri(
      match[1] ?? 'file',
      (match[2] ?? '').replace(/^\/\//, ''),
      match[3] ?? '',
      (match[4] ?? '').replace(/^\?/, ''),
      (match[5] ?? '').replace(/^#/, ''),
    );
  }

  static from(components: {
    scheme: string;
    authority?: string;
    path?: string;
    query?: string;
    fragment?: string;
  }): Uri {
    return new Uri(
      components.scheme,
      components.authority ?? '',
      components.path ?? '',
      components.query ?? '',
      components.fragment ?? '',
    );
  }

  static joinPath(
    base: { scheme?: string; path: string; with?: (change: { path: string }) => Uri },
    ...pathSegments: string[]
  ): Uri {
    const trimmedBase = base.path.replace(/^\/+|\/+$/g, '');
    const joined = [trimmedBase, ...pathSegments.map((s) => s.replace(/^\/+|\/+$/g, ''))]
      .filter((s) => s.length > 0)
      .join('/');
    const nextPath = base.path.startsWith('/') ? `/${joined}` : joined;
    if (typeof base.with === 'function') {
      return base.with({ path: nextPath });
    }
    return new Uri(base.scheme ?? 'file', '', nextPath, '', '');
  }
}

export class TabInputText {
  constructor(readonly uri: Uri) {}
}

export class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}

export enum CommentMode {
  Editing = 0,
  Preview = 1,
}

export enum CommentThreadCollapsibleState {
  Collapsed = 0,
  Expanded = 1,
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum InlineCompletionTriggerKind {
  Invoke = 0,
  Automatic = 1,
}

export class Location {
  constructor(
    readonly uri: Uri,
    readonly range: Range,
  ) {}
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3,
}

export enum DiagnosticTag {
  Unnecessary = 1,
  Deprecated = 2,
}

export class Diagnostic {
  source?: string;
  code?: string | number | { value: string | number; target: Uri };
  relatedInformation?: unknown[];
  tags?: DiagnosticTag[];

  constructor(
    public range: Range,
    public message: string,
    public severity: DiagnosticSeverity = DiagnosticSeverity.Error,
  ) {}
}

export class CodeActionKind {
  static readonly Empty = new CodeActionKind('');
  static readonly QuickFix = new CodeActionKind('quickfix');
  static readonly Refactor = new CodeActionKind('refactor');
  static readonly RefactorExtract = new CodeActionKind('refactor.extract');
  static readonly RefactorInline = new CodeActionKind('refactor.inline');
  static readonly RefactorMove = new CodeActionKind('refactor.move');
  static readonly RefactorRewrite = new CodeActionKind('refactor.rewrite');
  static readonly Source = new CodeActionKind('source');
  static readonly SourceOrganizeImports = new CodeActionKind('source.organizeImports');
  static readonly SourceFixAll = new CodeActionKind('source.fixAll');
  static readonly Notebook = new CodeActionKind('notebook');

  private constructor(readonly value: string) {}

  append(parts: string): CodeActionKind {
    return new CodeActionKind(this.value ? `${this.value}.${parts}` : parts);
  }

  intersects(other: CodeActionKind): boolean {
    return this.contains(other) || other.contains(this);
  }

  contains(other: CodeActionKind): boolean {
    if (this.value === '') return true;
    return other.value === this.value || other.value.startsWith(`${this.value}.`);
  }
}

export enum CodeActionTriggerKind {
  Invoke = 1,
  Automatic = 2,
}

export class WorkspaceEdit {
  private readonly edits: Array<{ uri: Uri; range: Range; newText: string }> = [];

  replace(uri: Uri, range: Range, newText: string): void {
    this.edits.push({ uri, range, newText });
  }

  insert(uri: Uri, position: Position, newText: string): void {
    this.edits.push({ uri, range: new Range(position, position), newText });
  }

  delete(uri: Uri, range: Range): void {
    this.edits.push({ uri, range, newText: '' });
  }

  entries(): Array<[Uri, Array<{ range: Range; newText: string }>]> {
    const grouped = new Map<
      string,
      { uri: Uri; edits: Array<{ range: Range; newText: string }> }
    >();
    for (const edit of this.edits) {
      const key = edit.uri.toString();
      const existing = grouped.get(key);
      if (existing) {
        existing.edits.push({ range: edit.range, newText: edit.newText });
      } else {
        grouped.set(key, {
          uri: edit.uri,
          edits: [{ range: edit.range, newText: edit.newText }],
        });
      }
    }
    return Array.from(grouped.values()).map((entry) => [entry.uri, entry.edits]);
  }
}

export class CodeAction {
  edit?: WorkspaceEdit;
  diagnostics?: Diagnostic[];
  command?: { command: string; title: string; tooltip?: string; arguments?: unknown[] };
  isPreferred?: boolean;
  disabled?: { readonly reason: string };

  constructor(
    public title: string,
    public kind?: CodeActionKind,
  ) {}
}

export enum SymbolKind {
  File = 0,
  Module = 1,
  Namespace = 2,
  Package = 3,
  Class = 4,
  Method = 5,
  Property = 6,
  Field = 7,
  Constructor = 8,
  Enum = 9,
  Interface = 10,
  Function = 11,
  Variable = 12,
  Constant = 13,
  String = 14,
  Number = 15,
  Boolean = 16,
  Array = 17,
  Object = 18,
  Key = 19,
  Null = 20,
  EnumMember = 21,
  Struct = 22,
  Event = 23,
  Operator = 24,
  TypeParameter = 25,
}

export enum SymbolTag {
  Deprecated = 1,
}

export class DocumentSymbol {
  children: DocumentSymbol[] = [];

  constructor(
    public name: string,
    public detail: string,
    public kind: SymbolKind,
    public range: Range,
    public selectionRange: Range,
  ) {}
}

export class SymbolInformation {
  constructor(
    public name: string,
    public kind: SymbolKind,
    public containerName: string,
    public location: Location,
  ) {}
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
  Two = 2,
  Three = 3,
}

export enum LanguageModelChatMessageRole {
  User = 1,
  Assistant = 2,
}

export class LanguageModelTextPart {
  constructor(readonly value: string) {}
}

export interface LanguageModelChatRequestMessage {
  readonly role: LanguageModelChatMessageRole;
  readonly content: readonly unknown[];
  readonly name: string | undefined;
}

export class MarkdownString {
  constructor(public value: string) {}
}

export class ChatRequestTurn {
  constructor(readonly prompt: string) {}
}

export class ChatResponseMarkdownPart {
  constructor(readonly value: MarkdownString) {}
}

export class ChatResponseTurn {
  constructor(readonly response: readonly ChatResponseMarkdownPart[]) {}
}

export interface ChatContext {
  readonly history: readonly (ChatRequestTurn | ChatResponseTurn)[];
}

export enum EndOfLine {
  LF = 1,
  CRLF = 2,
}

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64,
}

export const workspace = {
  isTrusted: true,
  workspaceFolders: undefined as readonly { uri: Uri; name: string; index: number }[] | undefined,
  onDidGrantWorkspaceTrust: () => new Disposable(),
  onDidChangeWorkspaceFolders: () => new Disposable(),
  onDidChangeConfiguration: () => new Disposable(),
  onDidChangeTextDocument: () => new Disposable(),
  onDidCloseTextDocument: () => new Disposable(),
  onDidOpenTextDocument: () => new Disposable(),
  createFileSystemWatcher: () => ({
    onDidCreate: () => new Disposable(),
    onDidChange: () => new Disposable(),
    onDidDelete: () => new Disposable(),
    dispose: () => undefined,
  }),
  openTextDocument: async () => undefined,
  applyEdit: async () => true,
  asRelativePath: (pathOrUri: string | Uri) =>
    typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath || pathOrUri.path,
  registerTextDocumentContentProvider: () => new Disposable(),
  fs: {
    isWritableFileSystem: () => true,
    readFile: async () => new Uint8Array(),
    readDirectory: async () => [] as [string, FileType][],
  },
  getConfiguration: () => ({
    get: (_key: string, defaultValue?: unknown) => defaultValue,
    inspect: () => undefined,
    has: () => false,
    update: async () => undefined,
  }),
};

export const languages = {
  getDiagnostics: () => [],
  onDidChangeDiagnostics: () => new Disposable(),
  registerCodeActionsProvider: () => new Disposable(),
  registerInlineCompletionItemProvider: () => new Disposable(),
  setTextDocumentLanguage: async (doc: unknown) => doc,
};

export const window = {
  activeTextEditor: undefined,
  visibleTextEditors: [] as readonly unknown[],
  activeTerminal: undefined,
  terminals: [] as readonly unknown[],
  onDidChangeActiveTextEditor: () => new Disposable(),
  onDidChangeTextEditorSelection: () => new Disposable(),
  onDidChangeVisibleTextEditors: () => new Disposable(),
  onDidChangeActiveTerminal: () => new Disposable(),
  onDidCloseTerminal: () => new Disposable(),
  onDidStartTerminalShellExecution: () => new Disposable(),
  onDidEndTerminalShellExecution: () => new Disposable(),
  showInformationMessage: () => Promise.resolve(undefined),
  showWarningMessage: () => Promise.resolve(undefined),
  showErrorMessage: () => Promise.resolve(undefined),
  showQuickPick: () => Promise.resolve(undefined),
  showInputBox: () => Promise.resolve(undefined),
  showOpenDialog: () => Promise.resolve(undefined),
  showTextDocument: () => Promise.resolve(undefined),
  withProgress: async (
    _options: unknown,
    task: (
      progress: { report: (value: unknown) => void },
      token: CancellationTokenSource['token'],
    ) => Promise<unknown>,
  ) => {
    const cts = new CancellationTokenSource();
    try {
      return await task({ report: () => undefined }, cts.token);
    } finally {
      cts.dispose();
    }
  },
  createOutputChannel: () => ({
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    show: () => undefined,
    dispose: () => undefined,
  }),
  createStatusBarItem: () => ({
    text: '',
    command: undefined as string | undefined,
    tooltip: undefined as string | undefined,
    name: undefined as string | undefined,
    show: () => undefined,
    hide: () => undefined,
    dispose: () => undefined,
  }),
  registerWebviewViewProvider: () => new Disposable(),
  tabGroups: {
    activeTabGroup: { activeTab: undefined as unknown },
    all: [] as { tabs: unknown[] }[],
    close: async () => true,
    onDidChangeTabs: () => new Disposable(),
    onDidChangeTabGroups: () => new Disposable(),
  },
};

export const comments = {
  createCommentController: () => ({
    createCommentThread: (uri: Uri, range: Range, threadComments: unknown[]) => ({
      uri,
      range,
      comments: threadComments,
      canReply: true,
      label: undefined as string | undefined,
      collapsibleState: CommentThreadCollapsibleState.Collapsed,
      dispose: () => undefined,
    }),
    dispose: () => undefined,
  }),
};

export const commands = {
  registerCommand: () => new Disposable(),
  executeCommand: () => Promise.resolve(undefined),
  getCommands: async () => [] as string[],
};

export const lm = {
  registerLanguageModelChatProvider: () => new Disposable(),
};

export const chat = {
  createChatParticipant: () => ({
    iconPath: undefined,
    followupProvider: undefined,
    dispose: () => undefined,
  }),
};

export class ThemeIcon {
  constructor(readonly id: string) {}
}

export const extensions = {
  getExtension: () => undefined,
};
