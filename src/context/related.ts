import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import * as vscode from 'vscode';
import type { HelperLogger } from '../native/client';
import { hashContent } from './packer';
import type { PinDescriptor, PinnedContextStore } from './pins';
import type { LineRange } from './types';

export const DEFAULT_MAX_RELATED_CANDIDATES = 8;
export const MAX_RELATED_CANDIDATES = 12;
export const DEFAULT_RELATED_TIMEOUT_MS = 2_000;
export const DEFAULT_MAX_RELATED_FILE_BYTES = 256 * 1024;
const MAX_FIND_FILES_RESULTS = 20;
const MAX_RAW_PER_PROVIDER = 40;
const MAX_STAT_SHORTLIST_MULTIPLIER = 3;
const MAX_STAT_SHORTLIST = 24;
const MAX_LOCATIONS_PER_FILE = 2;

export type RelatedCodeCategory = 'definition' | 'reference' | 'symbol' | 'test' | 'implementation';
export type RelatedCodePinKind = 'file' | 'symbol';
export type RelatedCodeStatus = 'ready' | 'empty' | 'unavailable' | 'error';
export type RelatedCodeUnavailableReason =
  | 'untrusted'
  | 'no-workspace'
  | 'no-target'
  | 'excluded-target'
  | 'cancelled';

export interface RelatedCodeCandidate {
  readonly id: string;
  readonly kind: RelatedCodePinKind;
  readonly category: RelatedCodeCategory;
  readonly label: string;
  readonly uri: string;
  readonly relativePath: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly range?: LineRange | undefined;
  readonly symbolName?: string | undefined;
  readonly reason: string;
  readonly score: number;
}

export interface RelatedCodeResult {
  readonly status: RelatedCodeStatus;
  readonly unavailableReason?: RelatedCodeUnavailableReason | undefined;
  readonly query?: string | undefined;
  readonly candidates: readonly RelatedCodeCandidate[];
  readonly excludedCount: number;
  readonly truncated: boolean;
  readonly warnings: readonly string[];
  readonly message?: string | undefined;
}

export interface FindRelatedCodeOptions {
  readonly uri?: vscode.Uri | undefined;
  readonly position?: vscode.Position | undefined;
  readonly query?: string | undefined;
  readonly maxCandidates?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly token?: vscode.CancellationToken | undefined;
}

export interface RelatedCodeDependencies {
  readonly realpath?: ((fsPath: string) => Promise<string>) | undefined;
  readonly statFile?:
    | ((uri: vscode.Uri) => Promise<{ readonly size: number } | undefined>)
    | undefined;
  readonly findFiles?:
    | ((
        include: string,
        exclude?: string | null,
        maxResults?: number,
        token?: vscode.CancellationToken,
      ) => Promise<readonly vscode.Uri[]>)
    | undefined;
  readonly logger?: HelperLogger | undefined;
}

interface PositionLike {
  readonly line: number;
  readonly character: number;
}

interface RangeLike {
  readonly start: PositionLike;
  readonly end: PositionLike;
}

interface LocationLike {
  readonly uri: vscode.Uri;
  readonly range: RangeLike;
}

interface LocationLinkLike {
  readonly targetUri: vscode.Uri;
  readonly targetRange: RangeLike;
  readonly targetSelectionRange?: RangeLike | undefined;
}

interface WorkspaceSymbolLike {
  readonly name: string;
  readonly containerName?: string | undefined;
  readonly location?: LocationLike | undefined;
}

interface RawCandidate {
  readonly uri: vscode.Uri;
  readonly range?: LineRange | undefined;
  readonly category: RelatedCodeCategory;
  readonly symbolName?: string | undefined;
  readonly reason: string;
  readonly score: number;
}

interface PreFilteredCandidate {
  readonly raw: RawCandidate;
  readonly root: WorkspaceRoot;
  readonly resolvedCandidate: string;
  readonly logicalRelPath: string;
}

interface WorkspaceRoot {
  readonly uri: vscode.Uri;
  readonly resolvedPath: string;
  readonly realPath: string;
  readonly excludePatterns: readonly string[];
}

const EXCLUDED_DIRS = new Set<string>([
  'node_modules',
  'dist',
  'out',
  'build',
  '.git',
  'vendor',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  'coverage',
  '.nyc_output',
  '.gradle',
  '.idea',
  '.vs',
  'pods',
  '.build',
  'deriveddata',
  'bower_components',
  'jspm_packages',
  '.terraform',
  '.yarn',
]);

const SECRET_DIRS = new Set<string>(['.aws', '.ssh', '.gnupg', '.kube', 'secrets', '.secrets']);

const SECRET_EXTENSIONS = new Set<string>([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
  '.crt',
  '.cer',
  '.der',
  '.env',
]);

const SECRET_EXACT_NAMES = new Set<string>([
  '.env',
  '.envrc',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
  '.pgpass',
  '.dockercfg',
  '.secret',
  '.secrets',
  'credentials',
  'secrets',
  'kubeconfig',
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
]);

const SECRET_CONFIG_RE =
  /^(?:.*[-_.])?(?:credentials?|secrets?|service[-_]account|kubeconfig)(?:[-_.].*)?\.(?:json|ya?ml|toml|ini|cfg|conf|txt|xml|plist|properties|env)$/i;

const EXCLUDED_BINARY_OR_LOCK_EXTENSIONS = new Set<string>([
  '.map',
  '.lock',
  '.wasm',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.vsix',
  '.dylib',
  '.so',
  '.dll',
  '.exe',
  '.o',
  '.a',
  '.pyc',
  '.class',
]);

const EXCLUDED_LOCK_NAMES = new Set<string>(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);

const DEFAULT_FIND_EXCLUDE_GLOB =
  '{**/node_modules/**,**/dist/**,**/out/**,**/build/**,**/.git/**,**/vendor/**,**/target/**,**/.next/**,**/coverage/**,**/.venv/**,**/__pycache__/**,**/.env,**/.env.*,**/*.pem,**/*.key}';

function toPosixPath(pathStr: string): string {
  return pathStr.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** Returns true when a workspace-relative path looks like a secret or credential file. */
export function isSecretPath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath);
  if (!normalized) return false;
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return false;

  for (let i = 0; i < segments.length - 1; i++) {
    const dir = segments[i]?.toLowerCase();
    if (dir && SECRET_DIRS.has(dir)) return true;
  }

  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!base) return false;
  if (SECRET_EXACT_NAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (
    base.startsWith('id_rsa.') ||
    base.startsWith('id_ed25519.') ||
    base.startsWith('id_dsa.') ||
    base.startsWith('id_ecdsa.')
  ) {
    return true;
  }

  const ext = extname(base);
  if (ext && SECRET_EXTENSIONS.has(ext)) return true;
  if (SECRET_CONFIG_RE.test(base)) return true;
  return false;
}

/** Returns true when a workspace-relative path is in a generated/vendor/build directory or binary/lock file. */
export function isExcludedGeneratedPath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath);
  if (!normalized) return false;
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return false;

  for (let i = 0; i < segments.length - 1; i++) {
    const dir = segments[i]?.toLowerCase();
    if (dir && EXCLUDED_DIRS.has(dir)) return true;
  }

  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!base) return false;
  if (EXCLUDED_DIRS.has(base)) return true;
  if (EXCLUDED_LOCK_NAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css')) return true;

  const ext = extname(base);
  if (ext && EXCLUDED_BINARY_OR_LOCK_EXTENSIONS.has(ext)) return true;
  return false;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileGlob(pattern: string): RegExp | undefined {
  let cleaned = pattern.trim().replace(/\\/g, '/');
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(/^\.\//, '');
  if (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!cleaned) return undefined;

  let regex = '';
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === '*') {
      if (cleaned[i + 1] === '*') {
        if (cleaned[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const closeIdx = cleaned.indexOf('}', i + 1);
      if (closeIdx > i + 1) {
        const inner = cleaned.slice(i + 1, closeIdx);
        const parts = inner.split(',').map((part) =>
          part
            .split('')
            .map((c) => escapeRegexChar(c))
            .join(''),
        );
        regex += `(?:${parts.join('|')})`;
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch !== undefined) {
      regex += escapeRegexChar(ch);
    }
    i += 1;
  }

  const hasSlash = cleaned.includes('/');
  const prefix = hasSlash ? '^' : '(?:^|/)';
  return new RegExp(`${prefix}${regex}(?:/.*)?$`, 'i');
}

/** Matches a workspace-relative path against a VS Code glob pattern (`search.exclude` / `files.exclude`). */
export function matchesGlobPattern(relativePath: string, pattern: string): boolean {
  const normalized = toPosixPath(relativePath);
  if (!normalized) return false;
  const compiled = compileGlob(pattern);
  if (!compiled) return false;
  return compiled.test(normalized);
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function isRelativePathAllowed(relPath: string, excludePatterns: readonly string[]): boolean {
  if (!relPath || relPath.startsWith('..')) return false;
  if (isSecretPath(relPath) || isExcludedGeneratedPath(relPath)) return false;
  for (const pattern of excludePatterns) {
    if (matchesGlobPattern(relPath, pattern)) return false;
  }
  return true;
}

function getWorkspaceExcludePatterns(folderUri?: vscode.Uri): string[] {
  const patterns: string[] = [];
  const seen = new Set<string>();

  for (const section of ['search', 'files'] as const) {
    const config = vscode.workspace.getConfiguration(section, folderUri);
    const excludeMap = config.get<Record<string, unknown>>('exclude');
    if (!excludeMap || typeof excludeMap !== 'object') continue;
    for (const [pattern, value] of Object.entries(excludeMap)) {
      if (value === true && pattern.trim() && !seen.has(pattern)) {
        seen.add(pattern);
        patterns.push(pattern);
      }
    }
  }
  return patterns;
}

async function resolveWorkspaceRoots(
  realpathFn: (fsPath: string) => Promise<string>,
): Promise<WorkspaceRoot[]> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return [];

  const roots: WorkspaceRoot[] = [];
  for (const folder of folders) {
    if (folder.uri.scheme !== 'file') continue;
    const rawPath = folder.uri.fsPath || folder.uri.path;
    if (!rawPath) continue;
    const resolvedPath = resolve(rawPath);
    let realPath: string;
    try {
      realPath = resolve(await realpathFn(resolvedPath));
    } catch {
      // Fail closed if a workspace root cannot be resolved on disk.
      continue;
    }
    roots.push({
      uri: folder.uri,
      resolvedPath,
      realPath,
      excludePatterns: getWorkspaceExcludePatterns(folder.uri),
    });
  }
  return roots;
}

function prefilterUriLexical(
  uri: vscode.Uri,
  roots: readonly WorkspaceRoot[],
):
  | {
      readonly root: WorkspaceRoot;
      readonly resolvedCandidate: string;
      readonly logicalRelPath: string;
    }
  | undefined {
  if (uri.scheme !== 'file') return undefined;
  const rawPath = uri.fsPath || uri.path;
  if (!rawPath) return undefined;
  const resolvedCandidate = resolve(rawPath);

  for (const root of roots) {
    if (!isPathInsideRoot(resolvedCandidate, root.resolvedPath)) continue;
    const logicalRelPath = toPosixPath(relative(root.resolvedPath, resolvedCandidate));
    if (!isRelativePathAllowed(logicalRelPath, root.excludePatterns)) {
      return undefined;
    }
    return { root, resolvedCandidate, logicalRelPath };
  }
  return undefined;
}

/**
 * Full fail-closed validation: checks lexical containment, logical path filters,
 * realpath symlink containment, resolved path filters, and file size cap.
 */
async function validateUriFailClosed(
  uri: vscode.Uri,
  roots: readonly WorkspaceRoot[],
  maxFileBytes: number,
  realpathFn: (fsPath: string) => Promise<string>,
  statFn: (uri: vscode.Uri) => Promise<{ readonly size: number } | undefined>,
  prefiltered?: {
    readonly root: WorkspaceRoot;
    readonly resolvedCandidate: string;
    readonly logicalRelPath: string;
  },
): Promise<{ readonly relativePath: string } | undefined> {
  const lexical = prefiltered ?? prefilterUriLexical(uri, roots);
  if (!lexical) return undefined;

  // Fail closed on realpath errors, and validate BOTH logical and resolved relative paths.
  let realCandidate: string;
  try {
    realCandidate = resolve(await realpathFn(lexical.resolvedCandidate));
  } catch {
    return undefined;
  }

  if (!isPathInsideRoot(realCandidate, lexical.root.realPath)) {
    return undefined;
  }

  const resolvedRelPath = toPosixPath(relative(lexical.root.realPath, realCandidate));
  if (!isRelativePathAllowed(resolvedRelPath, lexical.root.excludePatterns)) {
    return undefined;
  }

  // Fail closed on stat errors or missing stat results.
  let stat: { readonly size: number } | undefined;
  try {
    stat = await statFn(uri);
  } catch {
    return undefined;
  }
  if (!stat || typeof stat.size !== 'number' || stat.size < 0 || stat.size > maxFileBytes) {
    return undefined;
  }

  return { relativePath: lexical.logicalRelPath };
}

function toLineRange(range: RangeLike): LineRange {
  const startLine = Math.max(1, Math.floor(range.start.line) + 1);
  const endLine = Math.max(startLine, Math.floor(range.end.line) + 1);
  return { startLine, endLine };
}

function isLocationLike(value: unknown): value is LocationLike {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { readonly uri?: unknown; readonly range?: unknown };
  return (
    typeof rec.uri === 'object' &&
    rec.uri !== null &&
    typeof rec.range === 'object' &&
    rec.range !== null
  );
}

function isLocationLinkLike(value: unknown): value is LocationLinkLike {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { readonly targetUri?: unknown; readonly targetRange?: unknown };
  return (
    typeof rec.targetUri === 'object' &&
    rec.targetUri !== null &&
    typeof rec.targetRange === 'object' &&
    rec.targetRange !== null
  );
}

function extractIdentifierAtPosition(lineText: string, character: number): string | undefined {
  if (!lineText) return undefined;
  const clamped = Math.max(0, Math.min(lineText.length, character));
  const isIdentChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

  let pos = clamped;
  if (!isIdentChar(lineText[pos]) && pos > 0 && isIdentChar(lineText[pos - 1])) {
    pos -= 1;
  }
  if (!isIdentChar(lineText[pos])) return undefined;

  let start = pos;
  while (start > 0 && isIdentChar(lineText[start - 1])) start -= 1;
  let end = pos + 1;
  while (end < lineText.length && isIdentChar(lineText[end])) end += 1;

  const ident = lineText.slice(start, end);
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(ident) ? ident : undefined;
}

function extractQueryFromEditor(
  editor: vscode.TextEditor | undefined,
  uri: vscode.Uri | undefined,
  position: vscode.Position | undefined,
): string | undefined {
  if (!editor || !uri || editor.document.uri.toString() !== uri.toString()) {
    return undefined;
  }

  if (!editor.selection.isEmpty && editor.selection.isSingleLine) {
    const selected = editor.document.getText(editor.selection).trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(selected)) {
      return selected;
    }
  }

  const pos = position ?? editor.selection.active;
  if (pos.line < 0 || pos.line >= editor.document.lineCount) return undefined;
  return extractIdentifierAtPosition(editor.document.lineAt(pos.line).text, pos.character);
}

interface RelatedFileSearchPlan {
  readonly category: 'test' | 'implementation';
  readonly includeGlob: string;
  readonly reason: string;
}

function buildRelatedFileSearchPlan(uri: vscode.Uri): RelatedFileSearchPlan | undefined {
  const fileName = basename(uri.fsPath || uri.path);
  if (!fileName) return undefined;
  const ext = extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  if (!stem || stem.length < 2) return undefined;

  const testSuffixMatch = /^(.+?)(?:\.(?:test|spec)|_test|Tests?|Spec)$/i.exec(stem);
  const testPrefixMatch = /^test_(.+)$/i.exec(stem);
  const normalizedPath = toPosixPath(uri.fsPath || uri.path);
  const inTestsDir = /(?:^|\/)__tests__\//i.test(normalizedPath);

  if (testSuffixMatch?.[1]) {
    const implStem = testSuffixMatch[1];
    return {
      category: 'implementation',
      includeGlob: `**/${implStem}.*`,
      reason: `Implementation for ${fileName}`,
    };
  }
  if (testPrefixMatch?.[1]) {
    const implStem = testPrefixMatch[1];
    return {
      category: 'implementation',
      includeGlob: `**/${implStem}.*`,
      reason: `Implementation for ${fileName}`,
    };
  }
  if (inTestsDir) {
    return {
      category: 'implementation',
      includeGlob: `**/${stem}.*`,
      reason: `Implementation for ${fileName}`,
    };
  }

  return {
    category: 'test',
    includeGlob: `{**/${stem}.test.*,**/${stem}.spec.*,**/${stem}_test.*,**/test_${stem}.*,**/${stem}Tests.*,**/${stem}Test.*,**/__tests__/${stem}.*}`,
    reason: `Test file for ${fileName}`,
  };
}

function isLikelyTestFileName(fileName: string): boolean {
  const ext = extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return /(?:\.(?:test|spec)|_test|Tests?|Spec)$/i.test(stem) || /^test_/i.test(stem);
}

function buildExcludeGlob(roots: readonly WorkspaceRoot[]): string {
  const extra: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const pat of root.excludePatterns) {
      if (!seen.has(pat)) {
        seen.add(pat);
        extra.push(pat);
      }
    }
  }
  if (extra.length === 0) return DEFAULT_FIND_EXCLUDE_GLOB;
  const inner = DEFAULT_FIND_EXCLUDE_GLOB.slice(1, -1);
  return `{${inner},${extra.join(',')}}`;
}

async function runBounded<T>(
  task: () => Promise<T>,
  remainingMs: number,
  token: vscode.CancellationToken | undefined,
  onError: (error: unknown) => void,
  onTimeout: () => void,
): Promise<T | undefined> {
  if (token?.isCancellationRequested || remainingMs <= 0) return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelSub: vscode.Disposable | undefined;
  let timedOut = false;

  try {
    const work = Promise.resolve()
      .then(task)
      .catch((error) => {
        onError(error);
        return undefined;
      });

    const guard = new Promise<undefined>((resolveGuard) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolveGuard(undefined);
      }, remainingMs);
      cancelSub = token?.onCancellationRequested(() => resolveGuard(undefined));
    });

    const result = await Promise.race([work, guard]);
    if (timedOut && !token?.isCancellationRequested) {
      onTimeout();
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    cancelSub?.dispose();
  }
}

async function defaultStatFile(uri: vscode.Uri): Promise<{ readonly size: number } | undefined> {
  const fsApi = vscode.workspace.fs as {
    readonly stat?: (target: vscode.Uri) => Thenable<{ readonly size: number }>;
  };
  if (typeof fsApi.stat === 'function') {
    return await fsApi.stat(uri);
  }
  const fsPath = uri.fsPath || uri.path;
  if (!fsPath) return undefined;
  const info = await fsStat(fsPath);
  return { size: info.size };
}

async function defaultFindFiles(
  include: string,
  exclude?: string | null,
  maxResults?: number,
  token?: vscode.CancellationToken,
): Promise<readonly vscode.Uri[]> {
  const ws = vscode.workspace as {
    readonly findFiles?: (
      inc: string,
      exc?: string | null,
      max?: number,
      tok?: vscode.CancellationToken,
    ) => Thenable<vscode.Uri[]>;
  };
  if (typeof ws.findFiles !== 'function') {
    return [];
  }
  return await ws.findFiles(include, exclude, maxResults, token);
}

/**
 * Bounded, user-initiated local discovery of related code (definitions, references,
 * workspace symbols, and matching test/implementation files).
 *
 * Never runs passively, never performs network requests, never reads whole repositories,
 * and never auto-includes results into prompts.
 */
export async function findRelatedCode(
  options: FindRelatedCodeOptions = {},
  deps: RelatedCodeDependencies = {},
): Promise<RelatedCodeResult> {
  const token = options.token;
  if (token?.isCancellationRequested) {
    return {
      status: 'unavailable',
      unavailableReason: 'cancelled',
      candidates: [],
      excludedCount: 0,
      truncated: false,
      warnings: [],
      message: 'Related code search was cancelled.',
    };
  }

  if (!vscode.workspace.isTrusted) {
    return {
      status: 'unavailable',
      unavailableReason: 'untrusted',
      candidates: [],
      excludedCount: 0,
      truncated: false,
      warnings: [],
      message: 'Workspace is not trusted. Trust this workspace to search for related code.',
    };
  }

  const realpathFn = deps.realpath ?? fsRealpath;
  const statFn = deps.statFile ?? defaultStatFile;
  const findFilesFn = deps.findFiles ?? defaultFindFiles;
  const logger = deps.logger;

  const roots = await resolveWorkspaceRoots(realpathFn);
  if (roots.length === 0) {
    return {
      status: 'unavailable',
      unavailableReason: 'no-workspace',
      candidates: [],
      excludedCount: 0,
      truncated: false,
      warnings: [],
      message: 'Open a local workspace folder to find related code.',
    };
  }

  const editor = vscode.window.activeTextEditor;
  const targetUri = options.uri ?? editor?.document.uri;
  const targetPosition =
    options.position ??
    (editor && targetUri && editor.document.uri.toString() === targetUri.toString()
      ? editor.selection.active
      : undefined);

  const explicitQuery = options.query?.trim();
  const query =
    explicitQuery && explicitQuery.length > 0
      ? explicitQuery
      : extractQueryFromEditor(editor, targetUri, targetPosition);

  if (!targetUri && !query) {
    return {
      status: 'unavailable',
      unavailableReason: 'no-target',
      candidates: [],
      excludedCount: 0,
      truncated: false,
      warnings: [],
      message: 'Open a file or select a symbol to find related code.',
    };
  }

  const maxCandidates = Math.max(
    1,
    Math.min(MAX_RELATED_CANDIDATES, options.maxCandidates ?? DEFAULT_MAX_RELATED_CANDIDATES),
  );
  const maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_MAX_RELATED_FILE_BYTES);

  // Disallow excluded, secret, symlink-escaped, or remote editor targets BEFORE querying providers.
  if (targetUri) {
    const validTarget = await validateUriFailClosed(
      targetUri,
      roots,
      maxFileBytes,
      realpathFn,
      statFn,
    );
    if (!validTarget) {
      return {
        status: 'unavailable',
        unavailableReason: 'excluded-target',
        candidates: [],
        excludedCount: 0,
        truncated: false,
        warnings: [],
        message: 'Active file is excluded or outside the local workspace.',
      };
    }
  }

  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_RELATED_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const remainingMs = (): number => Math.max(0, deadline - Date.now());

  const warnings: string[] = [];
  const rawCandidates: RawCandidate[] = [];
  const targetUriStr = targetUri?.toString();
  const cursorLineOne = targetPosition ? targetPosition.line + 1 : undefined;

  const isCursorSelf = (uri: vscode.Uri, range: LineRange | undefined): boolean => {
    if (!targetUriStr || uri.toString() !== targetUriStr) return false;
    if (cursorLineOne === undefined || !range) return true;
    return Math.abs(range.startLine - cursorLineOne) <= 1;
  };

  const tasks: Promise<void>[] = [];

  if (targetUri && targetPosition) {
    // 1. Definition provider.
    tasks.push(
      runBounded(
        () =>
          Promise.resolve(
            vscode.commands.executeCommand<unknown>(
              'vscode.executeDefinitionProvider',
              targetUri,
              targetPosition,
            ),
          ),
        remainingMs(),
        token,
        (error) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger?.warn(`Definition provider failed: ${detail}`);
          warnings.push('Definition provider unavailable.');
        },
        () => {
          warnings.push('Definition lookup timed out.');
        },
      ).then((result) => {
        if (!result) return;
        const list = (Array.isArray(result) ? result : [result]).slice(0, MAX_RAW_PER_PROVIDER);
        for (const item of list) {
          if (isLocationLinkLike(item)) {
            const range = toLineRange(item.targetSelectionRange ?? item.targetRange);
            if (isCursorSelf(item.targetUri, range)) continue;
            rawCandidates.push({
              uri: item.targetUri,
              range,
              category: 'definition',
              ...(query ? { symbolName: query } : {}),
              reason: query ? `Definition of ${query}` : 'Definition',
              score: 100,
            });
          } else if (isLocationLike(item)) {
            const range = toLineRange(item.range);
            if (isCursorSelf(item.uri, range)) continue;
            rawCandidates.push({
              uri: item.uri,
              range,
              category: 'definition',
              ...(query ? { symbolName: query } : {}),
              reason: query ? `Definition of ${query}` : 'Definition',
              score: 100,
            });
          }
        }
      }),
    );

    // 2. Reference provider (callers / usages).
    tasks.push(
      runBounded(
        () =>
          Promise.resolve(
            vscode.commands.executeCommand<unknown>(
              'vscode.executeReferenceProvider',
              targetUri,
              targetPosition,
            ),
          ),
        remainingMs(),
        token,
        (error) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger?.warn(`Reference provider failed: ${detail}`);
          warnings.push('Reference provider unavailable.');
        },
        () => {
          warnings.push('Reference lookup timed out.');
        },
      ).then((result) => {
        if (!Array.isArray(result)) return;
        for (const item of result.slice(0, MAX_RAW_PER_PROVIDER)) {
          if (!isLocationLike(item)) continue;
          const range = toLineRange(item.range);
          if (isCursorSelf(item.uri, range)) continue;
          const crossFile = targetUriStr !== undefined && item.uri.toString() !== targetUriStr;
          rawCandidates.push({
            uri: item.uri,
            range,
            category: 'reference',
            ...(query ? { symbolName: query } : {}),
            reason: query ? `Reference to ${query}` : 'Reference',
            score: crossFile ? 75 : 65,
          });
        }
      }),
    );
  }

  // 3. Matching test / implementation file via bounded `findFiles`.
  if (targetUri) {
    const plan = buildRelatedFileSearchPlan(targetUri);
    if (plan) {
      const excludeGlob = buildExcludeGlob(roots);
      tasks.push(
        runBounded(
          () => findFilesFn(plan.includeGlob, excludeGlob, MAX_FIND_FILES_RESULTS, token),
          remainingMs(),
          token,
          (error) => {
            const detail = error instanceof Error ? error.message : String(error);
            logger?.warn(`Related file search failed: ${detail}`);
            warnings.push('Workspace file search unavailable.');
          },
          () => {
            warnings.push('Related file search timed out.');
          },
        ).then((uris) => {
          if (!uris) return;
          for (const foundUri of uris.slice(0, MAX_FIND_FILES_RESULTS)) {
            if (targetUriStr && foundUri.toString() === targetUriStr) continue;
            if (
              plan.category === 'implementation' &&
              isLikelyTestFileName(basename(foundUri.fsPath || foundUri.path))
            ) {
              continue;
            }
            rawCandidates.push({
              uri: foundUri,
              category: plan.category,
              reason: plan.reason,
              score: 90,
            });
          }
        }),
      );
    }
  }

  // 4. Workspace symbol provider (when we have a meaningful query/identifier).
  if (query && query.length >= 2) {
    tasks.push(
      runBounded(
        () =>
          Promise.resolve(
            vscode.commands.executeCommand<unknown>('vscode.executeWorkspaceSymbolProvider', query),
          ),
        remainingMs(),
        token,
        (error) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger?.warn(`Workspace symbol provider failed: ${detail}`);
          warnings.push('Workspace symbol provider unavailable.');
        },
        () => {
          warnings.push('Workspace symbol lookup timed out.');
        },
      ).then((result) => {
        if (!Array.isArray(result)) return;
        const lowerQuery = query.toLowerCase();
        for (const entry of result.slice(0, MAX_RAW_PER_PROVIDER)) {
          if (typeof entry !== 'object' || entry === null) continue;
          const sym = entry as WorkspaceSymbolLike;
          if (typeof sym.name !== 'string' || !sym.name || !isLocationLike(sym.location)) {
            continue;
          }
          const lowerName = sym.name.toLowerCase();
          if (!lowerName.includes(lowerQuery)) continue;
          const range = toLineRange(sym.location.range);
          if (isCursorSelf(sym.location.uri, range)) continue;
          const exact = lowerName === lowerQuery;
          rawCandidates.push({
            uri: sym.location.uri,
            range,
            category: 'symbol',
            symbolName: sym.name,
            reason: `Workspace symbol ${sym.name}`,
            score: exact ? 68 : 55,
          });
        }
      }),
    );
  }

  await Promise.all(tasks);

  if (token?.isCancellationRequested) {
    return {
      status: 'unavailable',
      unavailableReason: 'cancelled',
      ...(query ? { query } : {}),
      candidates: [],
      excludedCount: 0,
      truncated: false,
      warnings,
      message: 'Related code search was cancelled.',
    };
  }

  // Phase 1 (zero I/O): lexical filtering, deduplication, sorting, per-file cap, and shortlist cap
  // BEFORE performing any realpath/stat calls.
  let excludedCount = 0;
  const dedupedPre = new Map<string, PreFilteredCandidate>();

  for (const raw of rawCandidates) {
    const lexical = prefilterUriLexical(raw.uri, roots);
    if (!lexical) {
      excludedCount += 1;
      continue;
    }
    const dedupeKey = `${raw.uri.toString()}:${raw.range?.startLine ?? 0}`;
    const existing = dedupedPre.get(dedupeKey);
    if (!existing || raw.score > existing.raw.score) {
      dedupedPre.set(dedupeKey, {
        raw,
        root: lexical.root,
        resolvedCandidate: lexical.resolvedCandidate,
        logicalRelPath: lexical.logicalRelPath,
      });
    }
  }

  const sortedPre = [...dedupedPre.values()].sort((a, b) => {
    if (b.raw.score !== a.raw.score) return b.raw.score - a.raw.score;
    const pathDiff = a.logicalRelPath.localeCompare(b.logicalRelPath);
    if (pathDiff !== 0) return pathDiff;
    return (a.raw.range?.startLine ?? 0) - (b.raw.range?.startLine ?? 0);
  });

  const perFilePreCounts = new Map<string, number>();
  const shortlist: PreFilteredCandidate[] = [];
  const shortlistCap = Math.min(MAX_STAT_SHORTLIST, maxCandidates * MAX_STAT_SHORTLIST_MULTIPLIER);
  let preTruncated = false;

  for (const item of sortedPre) {
    const uriStr = item.raw.uri.toString();
    const count = perFilePreCounts.get(uriStr) ?? 0;
    if (count >= MAX_LOCATIONS_PER_FILE) continue;
    perFilePreCounts.set(uriStr, count + 1);
    if (shortlist.length < shortlistCap) {
      shortlist.push(item);
    } else {
      preTruncated = true;
    }
  }

  // Phase 2 (bounded I/O): fail-closed realpath + resolved-path filter + stat size check
  // only on the bounded shortlist, stopping as soon as maxCandidates + 1 valid items are found.
  const validated: RelatedCodeCandidate[] = [];

  for (const item of shortlist) {
    if (token?.isCancellationRequested) {
      return {
        status: 'unavailable',
        unavailableReason: 'cancelled',
        ...(query ? { query } : {}),
        candidates: [],
        excludedCount,
        truncated: false,
        warnings,
        message: 'Related code search was cancelled.',
      };
    }

    const valid = await validateUriFailClosed(
      item.raw.uri,
      roots,
      maxFileBytes,
      realpathFn,
      statFn,
      {
        root: item.root,
        resolvedCandidate: item.resolvedCandidate,
        logicalRelPath: item.logicalRelPath,
      },
    );
    if (!valid) {
      excludedCount += 1;
      continue;
    }

    const uriStr = item.raw.uri.toString();
    const line = item.raw.range?.startLine;
    const endLine = item.raw.range?.endLine;
    const kind: RelatedCodePinKind = item.raw.range && item.raw.symbolName ? 'symbol' : 'file';
    const fileLabel = basename(valid.relativePath) || valid.relativePath;
    const label =
      item.raw.symbolName && item.raw.category !== 'test' && item.raw.category !== 'implementation'
        ? `${item.raw.symbolName} · ${fileLabel}`
        : fileLabel;

    validated.push({
      id: `related:${item.raw.category}:${hashContent(`${uriStr}:${line ?? 0}:${item.raw.symbolName ?? ''}`).slice(0, 8)}`,
      kind,
      category: item.raw.category,
      label,
      uri: uriStr,
      relativePath: valid.relativePath,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(item.raw.range !== undefined ? { range: item.raw.range } : {}),
      ...(item.raw.symbolName !== undefined ? { symbolName: item.raw.symbolName } : {}),
      reason: item.raw.reason,
      score: item.raw.score,
    });

    if (validated.length > maxCandidates) {
      break;
    }
  }

  const truncated = preTruncated || validated.length > maxCandidates;
  const finalCandidates = validated.slice(0, maxCandidates);

  if (finalCandidates.length === 0) {
    return {
      status: 'empty',
      ...(query ? { query } : {}),
      candidates: [],
      excludedCount,
      truncated: false,
      warnings,
      message: 'No related code found in this workspace.',
    };
  }

  return {
    status: 'ready',
    ...(query ? { query } : {}),
    candidates: finalCandidates,
    excludedCount,
    truncated,
    warnings,
  };
}

/**
 * Pin a user-selected `RelatedCodeCandidate` into `PinnedContextStore`,
 * revalidating trust, workspace containment, symlink/secret/exclude rules,
 * and file size at pin time before storing.
 */
export async function pinRelatedCandidate(
  pins: PinnedContextStore,
  conversationId: string,
  candidate: RelatedCodeCandidate,
  deps: Pick<RelatedCodeDependencies, 'realpath' | 'statFile'> & {
    readonly maxFileBytes?: number | undefined;
  } = {},
): Promise<PinDescriptor | undefined> {
  if (!vscode.workspace.isTrusted) return undefined;

  const realpathFn = deps.realpath ?? fsRealpath;
  const statFn = deps.statFile ?? defaultStatFile;
  const maxFileBytes = Math.max(1, deps.maxFileBytes ?? DEFAULT_MAX_RELATED_FILE_BYTES);

  const roots = await resolveWorkspaceRoots(realpathFn);
  if (roots.length === 0) return undefined;

  const uri = vscode.Uri.parse(candidate.uri);
  const valid = await validateUriFailClosed(uri, roots, maxFileBytes, realpathFn, statFn);
  if (!valid) return undefined;

  if (candidate.kind === 'symbol' && candidate.range && candidate.symbolName) {
    return pins.pinSymbol(conversationId, {
      name: candidate.symbolName,
      uri,
      filePath: valid.relativePath,
      range: candidate.range,
    });
  }
  return pins.pinFile(conversationId, uri, candidate.range);
}
