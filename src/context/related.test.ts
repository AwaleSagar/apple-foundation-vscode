import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { PinnedContextStore } from './pins';
import {
  findRelatedCode,
  isExcludedGeneratedPath,
  isSecretPath,
  matchesGlobPattern,
  pinRelatedCandidate,
  type RelatedCodeDependencies,
} from './related';

interface MutableWindow {
  activeTextEditor: unknown;
}

interface MutableCommands {
  executeCommand: (command: string, ...args: unknown[]) => Promise<unknown>;
}

interface MutableWorkspace {
  isTrusted: boolean;
  workspaceFolders: readonly { uri: vscode.Uri; name: string; index: number }[] | undefined;
  getConfiguration: (
    section?: string,
    scope?: unknown,
  ) => {
    get: (key: string, defaultValue?: unknown) => unknown;
  };
  openTextDocument: (uri: vscode.Uri) => Promise<unknown>;
}

const mutableWindow = vscode.window as unknown as MutableWindow;
const mutableCommands = vscode.commands as unknown as MutableCommands;
const mutableWorkspace = vscode.workspace as unknown as MutableWorkspace;

const origWindow = { activeTextEditor: mutableWindow.activeTextEditor };
const origCommands = { executeCommand: mutableCommands.executeCommand };
const origWorkspace = {
  isTrusted: mutableWorkspace.isTrusted,
  workspaceFolders: mutableWorkspace.workspaceFolders,
  getConfiguration: mutableWorkspace.getConfiguration,
  openTextDocument: mutableWorkspace.openTextDocument,
};

const WORKSPACE_ROOT = '/workspace';

function makeEditor(options: {
  text: string;
  uri?: vscode.Uri;
  languageId?: string;
  selection?: vscode.Selection;
}) {
  const lines = options.text.split('\n');
  const uri = options.uri ?? vscode.Uri.file(`${WORKSPACE_ROOT}/src/app.ts`);
  const selection = options.selection ?? new vscode.Selection(0, 0, 0, 0);
  const document = {
    uri,
    fileName: uri.fsPath,
    languageId: options.languageId ?? 'typescript',
    lineCount: lines.length,
    lineAt: (line: number) => ({ text: lines[line] ?? '' }),
    getText: (range?: vscode.Range) => {
      if (!range) return options.text;
      const slice = lines.slice(range.start.line, range.end.line + 1);
      if (slice.length === 1) {
        return (slice[0] ?? '').slice(range.start.character, range.end.character);
      }
      return slice.join('\n');
    },
  };
  return { document, selection };
}

function makeDeps(overrides: Partial<RelatedCodeDependencies> = {}): RelatedCodeDependencies {
  return {
    realpath: async (fsPath: string) => fsPath,
    statFile: async () => ({ size: 1_024 }),
    findFiles: async () => [],
    ...overrides,
  };
}

describe('related code discovery helpers', () => {
  beforeEach(() => {
    mutableWorkspace.isTrusted = true;
    mutableWorkspace.workspaceFolders = [
      { uri: vscode.Uri.file(WORKSPACE_ROOT), name: 'workspace', index: 0 },
    ];
    mutableWorkspace.getConfiguration = origWorkspace.getConfiguration;
    mutableWorkspace.openTextDocument = origWorkspace.openTextDocument;
    mutableWindow.activeTextEditor = undefined;
    mutableCommands.executeCommand = () => Promise.resolve(undefined);
  });

  afterEach(() => {
    mutableWorkspace.isTrusted = origWorkspace.isTrusted;
    mutableWorkspace.workspaceFolders = origWorkspace.workspaceFolders;
    mutableWorkspace.getConfiguration = origWorkspace.getConfiguration;
    mutableWorkspace.openTextDocument = origWorkspace.openTextDocument;
    mutableWindow.activeTextEditor = origWindow.activeTextEditor;
    mutableCommands.executeCommand = origCommands.executeCommand;
  });

  describe('security and exclusion path filters', () => {
    it('identifies secret and credential paths without false-positiving on normal source files', () => {
      expect(isSecretPath('.env')).toBe(true);
      expect(isSecretPath('.env.local')).toBe(true);
      expect(isSecretPath('config/.env.production')).toBe(true);
      expect(isSecretPath('certs/server.pem')).toBe(true);
      expect(isSecretPath('keys/private.key')).toBe(true);
      expect(isSecretPath('config/credentials.json')).toBe(true);
      expect(isSecretPath('secrets/api.yaml')).toBe(true);
      expect(isSecretPath('.ssh/id_rsa')).toBe(true);
      expect(isSecretPath('.aws/config')).toBe(true);
      expect(isSecretPath('.npmrc')).toBe(true);
      expect(isSecretPath('service-account-prod.json')).toBe(true);

      // Legitimate code files should not be rejected.
      expect(isSecretPath('src/context/packer.ts')).toBe(false);
      expect(isSecretPath('src/context/tokenCache.ts')).toBe(false);
      expect(isSecretPath('src/auth/login.test.ts')).toBe(false);
    });

    it('identifies generated, build, vendor, and binary paths', () => {
      expect(isExcludedGeneratedPath('node_modules/pkg/index.js')).toBe(true);
      expect(isExcludedGeneratedPath('dist/extension.js')).toBe(true);
      expect(isExcludedGeneratedPath('out/main.js')).toBe(true);
      expect(isExcludedGeneratedPath('build/output.js')).toBe(true);
      expect(isExcludedGeneratedPath('.git/HEAD')).toBe(true);
      expect(isExcludedGeneratedPath('vendor/lib/foo.go')).toBe(true);
      expect(isExcludedGeneratedPath('target/debug/app')).toBe(true);
      expect(isExcludedGeneratedPath('.next/server/app.js')).toBe(true);
      expect(isExcludedGeneratedPath('coverage/lcov.info')).toBe(true);
      expect(isExcludedGeneratedPath('assets/bundle.min.js')).toBe(true);
      expect(isExcludedGeneratedPath('src/app.js.map')).toBe(true);
      expect(isExcludedGeneratedPath('pnpm-lock.yaml')).toBe(true);

      expect(isExcludedGeneratedPath('src/context/related.ts')).toBe(false);
      expect(isExcludedGeneratedPath('tests/related.test.ts')).toBe(false);
    });

    it('matches VS Code search.exclude and files.exclude glob patterns', () => {
      expect(matchesGlobPattern('generated/schema.ts', '**/generated/**')).toBe(true);
      expect(matchesGlobPattern('src/generated/schema.ts', '**/generated/**')).toBe(true);
      expect(matchesGlobPattern('src/foo.generated.ts', '*.generated.ts')).toBe(true);
      expect(matchesGlobPattern('tmp/cache/a.ts', 'tmp/')).toBe(true);
      expect(matchesGlobPattern('src/app.ts', '**/generated/**')).toBe(false);
    });
  });

  describe('trust, workspace, and target gating', () => {
    it('blocks discovery in untrusted workspaces without invoking providers or findFiles', async () => {
      mutableWorkspace.isTrusted = false;
      const commandSpy = vi.fn().mockResolvedValue([]);
      const findFilesSpy = vi.fn().mockResolvedValue([]);
      mutableCommands.executeCommand = commandSpy;
      mutableWindow.activeTextEditor = makeEditor({
        text: 'const x = computeScore();',
        selection: new vscode.Selection(0, 10, 0, 22),
      });

      const result = await findRelatedCode({}, makeDeps({ findFiles: findFilesSpy }));
      expect(result.status).toBe('unavailable');
      expect(result.unavailableReason).toBe('untrusted');
      expect(result.candidates).toEqual([]);
      expect(result.message).toMatch(/not trusted/i);
      expect(commandSpy).not.toHaveBeenCalled();
      expect(findFilesSpy).not.toHaveBeenCalled();
    });

    it('returns unavailable when no local file workspace folder is open', async () => {
      mutableWorkspace.workspaceFolders = [
        {
          uri: vscode.Uri.from({ scheme: 'vscode-vfs', path: '/remote' }),
          name: 'remote',
          index: 0,
        },
      ];
      const result = await findRelatedCode({ query: 'foo' }, makeDeps());
      expect(result.status).toBe('unavailable');
      expect(result.unavailableReason).toBe('no-workspace');
      expect(result.candidates).toEqual([]);
    });

    it('returns unavailable when no active editor and no query are provided', async () => {
      const result = await findRelatedCode({}, makeDeps());
      expect(result.status).toBe('unavailable');
      expect(result.unavailableReason).toBe('no-target');
      expect(result.candidates).toEqual([]);
    });

    it('disallows excluded, secret, outside-root, or remote editor targets before querying providers', async () => {
      const commandSpy = vi.fn().mockResolvedValue([]);
      const findFilesSpy = vi.fn().mockResolvedValue([]);
      mutableCommands.executeCommand = commandSpy;

      const blockedTargets = [
        vscode.Uri.file(`${WORKSPACE_ROOT}/.env.local`),
        vscode.Uri.file(`${WORKSPACE_ROOT}/node_modules/pkg/index.ts`),
        vscode.Uri.file('/etc/passwd'),
        vscode.Uri.from({ scheme: 'vscode-vfs', path: '/remote/app.ts' }),
      ];

      for (const uri of blockedTargets) {
        mutableWindow.activeTextEditor = makeEditor({
          uri,
          text: 'SECRET_KEY=123',
          selection: new vscode.Selection(0, 0, 0, 10),
        });
        const result = await findRelatedCode({}, makeDeps({ findFiles: findFilesSpy }));
        expect(result.status).toBe('unavailable');
        expect(result.unavailableReason).toBe('excluded-target');
        expect(result.candidates).toEqual([]);
      }

      expect(commandSpy).not.toHaveBeenCalled();
      expect(findFilesSpy).not.toHaveBeenCalled();
    });
  });

  describe('discovery, ranking, reasons, deduplication, and bounds', () => {
    it('discovers definitions, references, workspace symbols, and matching test files with clear reasons', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/math.ts`);
      const defUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/core/calc.ts`);
      const refUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/cli/runner.ts`);
      const symUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/utils/calcHelper.ts`);
      const testUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/math.test.ts`);

      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'import { computeTotal } from "./core/calc";\nconst total = computeTotal(items);',
        selection: new vscode.Selection(1, 14, 1, 26),
      });

      mutableCommands.executeCommand = vi.fn(async (cmd: string) => {
        if (cmd === 'vscode.executeDefinitionProvider') {
          return [
            {
              targetUri: defUri,
              targetRange: new vscode.Range(9, 0, 20, 1),
              targetSelectionRange: new vscode.Range(9, 16, 9, 28),
            },
          ];
        }
        if (cmd === 'vscode.executeReferenceProvider') {
          return [
            new vscode.Location(activeUri, new vscode.Range(1, 14, 1, 26)),
            new vscode.Location(defUri, new vscode.Range(9, 16, 9, 28)),
            new vscode.Location(refUri, new vscode.Range(41, 4, 41, 16)),
          ];
        }
        if (cmd === 'vscode.executeWorkspaceSymbolProvider') {
          return [
            new vscode.SymbolInformation(
              'computeTotalHelper',
              vscode.SymbolKind.Function,
              '',
              new vscode.Location(symUri, new vscode.Range(3, 0, 12, 1)),
            ),
          ];
        }
        return undefined;
      });

      const findFiles = vi.fn().mockResolvedValue([testUri, activeUri]);

      const result = await findRelatedCode({}, makeDeps({ findFiles }));

      expect(result.status).toBe('ready');
      expect(result.query).toBe('computeTotal');
      expect(result.truncated).toBe(false);
      expect(result.candidates).toHaveLength(4);

      expect(result.candidates[0]).toMatchObject({
        category: 'definition',
        kind: 'symbol',
        relativePath: 'src/core/calc.ts',
        line: 10,
        reason: 'Definition of computeTotal',
        symbolName: 'computeTotal',
      });
      expect(result.candidates[1]).toMatchObject({
        category: 'test',
        kind: 'file',
        relativePath: 'src/math.test.ts',
        reason: 'Test file for math.ts',
      });
      expect(result.candidates[2]).toMatchObject({
        category: 'reference',
        kind: 'symbol',
        relativePath: 'src/cli/runner.ts',
        line: 42,
        reason: 'Reference to computeTotal',
      });
      expect(result.candidates[3]).toMatchObject({
        category: 'symbol',
        kind: 'symbol',
        relativePath: 'src/utils/calcHelper.ts',
        line: 4,
        reason: 'Workspace symbol computeTotalHelper',
      });
    });

    it('matches implementation file when invoked from a test file', async () => {
      const testUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/parser.test.ts`);
      const implUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/parser.ts`);
      const otherTestUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/parser.spec.ts`);

      mutableWindow.activeTextEditor = makeEditor({
        uri: testUri,
        text: 'describe("parser", () => {});',
        selection: new vscode.Selection(0, 0, 0, 0),
      });

      const findFiles = vi.fn().mockResolvedValue([implUri, otherTestUri, testUri]);

      const result = await findRelatedCode({}, makeDeps({ findFiles }));
      expect(result.status).toBe('ready');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        category: 'implementation',
        relativePath: 'src/parser.ts',
        reason: 'Implementation for parser.test.ts',
      });
    });

    it('caps provider candidates before stat calls and enforces maxCandidates + per-file cap', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/app.ts`);
      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'runTask();',
        selection: new vscode.Selection(0, 0, 0, 7),
      });

      const noisyFile = vscode.Uri.file(`${WORKSPACE_ROOT}/src/noisy.ts`);
      const refs = [
        ...Array.from(
          { length: 5 },
          (_, i) => new vscode.Location(noisyFile, new vscode.Range(i * 5, 0, i * 5, 7)),
        ),
        ...Array.from(
          { length: 60 },
          (_, i) =>
            new vscode.Location(
              vscode.Uri.file(`${WORKSPACE_ROOT}/src/caller${i}.ts`),
              new vscode.Range(2, 0, 2, 7),
            ),
        ),
      ];

      mutableCommands.executeCommand = vi.fn(async (cmd: string) =>
        cmd === 'vscode.executeReferenceProvider' ? refs : undefined,
      );

      const statFile = vi.fn(async () => ({ size: 512 }));
      const result = await findRelatedCode({ maxCandidates: 4 }, makeDeps({ statFile }));

      expect(result.status).toBe('ready');
      expect(result.candidates).toHaveLength(4);
      expect(result.truncated).toBe(true);
      const noisyCount = result.candidates.filter((c) => c.relativePath === 'src/noisy.ts').length;
      expect(noisyCount).toBeLessThanOrEqual(2);
      // 1 stat for targetUri + at most 5 stats (maxCandidates + 1) instead of 65!
      expect(statFile.mock.calls.length).toBeLessThanOrEqual(6);
    });

    it('excludes files exceeding maxFileBytes and fails closed on stat/realpath errors', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/app.ts`);
      const smallUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/small.ts`);
      const hugeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/huge.ts`);
      const missingUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/missing.ts`);
      const statFailUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/statfail.ts`);

      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'foo();',
        selection: new vscode.Selection(0, 0, 0, 3),
      });

      mutableCommands.executeCommand = vi.fn(async (cmd: string) => {
        if (cmd === 'vscode.executeReferenceProvider') {
          return [
            new vscode.Location(smallUri, new vscode.Range(1, 0, 1, 3)),
            new vscode.Location(hugeUri, new vscode.Range(1, 0, 1, 3)),
            new vscode.Location(missingUri, new vscode.Range(1, 0, 1, 3)),
            new vscode.Location(statFailUri, new vscode.Range(1, 0, 1, 3)),
          ];
        }
        return undefined;
      });

      const realpath = vi.fn(async (fsPath: string) => {
        if (fsPath.endsWith('missing.ts')) {
          const err = new Error('ENOENT') as Error & { code: string };
          err.code = 'ENOENT';
          throw err;
        }
        return fsPath;
      });

      const statFile = vi.fn(async (uri: vscode.Uri) => {
        if (uri.fsPath.endsWith('huge.ts')) return { size: 500_000 };
        if (uri.fsPath.endsWith('statfail.ts')) throw new Error('EACCES');
        return { size: 1_024 };
      });

      const result = await findRelatedCode(
        { maxFileBytes: 64 * 1024 },
        makeDeps({ realpath, statFile }),
      );

      expect(result.status).toBe('ready');
      expect(result.candidates.map((c) => c.relativePath)).toEqual(['src/small.ts']);
      expect(result.excludedCount).toBe(3);
    });
  });

  describe('security filtering in findRelatedCode', () => {
    it('filters secrets, generated/vendor dirs, outside-workspace paths, symlink escapes, symlink-to-secret, and search.exclude', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/app.ts`);
      const validUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/valid.ts`);
      const envUri = vscode.Uri.file(`${WORKSPACE_ROOT}/.env.local`);
      const keyUri = vscode.Uri.file(`${WORKSPACE_ROOT}/certs/prod.pem`);
      const nodeModUri = vscode.Uri.file(`${WORKSPACE_ROOT}/node_modules/lib/index.ts`);
      const distUri = vscode.Uri.file(`${WORKSPACE_ROOT}/dist/bundle.js`);
      const outsideUri = vscode.Uri.file('/etc/passwd');
      const traversalUri = vscode.Uri.file(`${WORKSPACE_ROOT}/../secret-repo/leak.ts`);
      const symlinkOutsideUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/linkedOutside.ts`);
      const symlinkToSecretUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/linkedSecret.ts`);
      const symlinkToExcludedUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/linkedVendor.ts`);
      const excludedBySettingUri = vscode.Uri.file(`${WORKSPACE_ROOT}/custom-gen/foo.ts`);
      const untitledUri = vscode.Uri.from({ scheme: 'untitled', path: 'Untitled-1' });

      mutableWorkspace.getConfiguration = (section?: string) => ({
        get: (key: string) => {
          if (section === 'search' && key === 'exclude') {
            return { '**/custom-gen/**': true, '**/not-excluded/**': false };
          }
          return undefined;
        },
      });

      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'loadConfig();',
        selection: new vscode.Selection(0, 0, 0, 10),
      });

      mutableCommands.executeCommand = vi.fn(async (cmd: string) => {
        if (cmd === 'vscode.executeReferenceProvider') {
          return [
            new vscode.Location(validUri, new vscode.Range(3, 0, 3, 10)),
            new vscode.Location(envUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(keyUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(nodeModUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(distUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(outsideUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(traversalUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(symlinkOutsideUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(symlinkToSecretUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(symlinkToExcludedUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(excludedBySettingUri, new vscode.Range(0, 0, 0, 5)),
            new vscode.Location(untitledUri, new vscode.Range(0, 0, 0, 5)),
          ];
        }
        return undefined;
      });

      const realpath = vi.fn(async (fsPath: string) => {
        if (fsPath === `${WORKSPACE_ROOT}/src/linkedOutside.ts`) {
          return '/outside/real-secret.ts';
        }
        if (fsPath === `${WORKSPACE_ROOT}/src/linkedSecret.ts`) {
          return `${WORKSPACE_ROOT}/.env`;
        }
        if (fsPath === `${WORKSPACE_ROOT}/src/linkedVendor.ts`) {
          return `${WORKSPACE_ROOT}/node_modules/pkg/index.ts`;
        }
        return fsPath;
      });

      const result = await findRelatedCode({}, makeDeps({ realpath }));

      expect(result.status).toBe('ready');
      expect(result.candidates.map((c) => c.relativePath)).toEqual(['src/valid.ts']);
      expect(result.excludedCount).toBe(11);
    });
  });

  describe('graceful degradation, cancellation, empty results, and pin-time revalidation', () => {
    it('handles throwing language providers gracefully and still returns filename matches', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/worker.ts`);
      const testUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/worker.test.ts`);

      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'export function runWorker() {}',
        selection: new vscode.Selection(0, 16, 0, 25),
      });

      mutableCommands.executeCommand = vi.fn().mockRejectedValue(new Error('LS not ready'));
      const findFiles = vi.fn().mockResolvedValue([testUri]);

      const result = await findRelatedCode({}, makeDeps({ findFiles }));

      expect(result.status).toBe('ready');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]?.relativePath).toBe('src/worker.test.ts');
      expect(result.warnings.length).toBeGreaterThan(0);
    });

    it('returns empty honestly when no providers or file searches match', async () => {
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/orphan.ts`);
      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'const uniqueVal = 1;',
        selection: new vscode.Selection(0, 6, 0, 15),
      });
      mutableCommands.executeCommand = vi.fn().mockResolvedValue([]);

      const result = await findRelatedCode({}, makeDeps());

      expect(result.status).toBe('empty');
      expect(result.candidates).toEqual([]);
      expect(result.message).toMatch(/no related code/i);
    });

    it('honors cancellation before and during execution', async () => {
      const cts = new vscode.CancellationTokenSource();
      cts.cancel();

      const preCancelled = await findRelatedCode({ query: 'foo', token: cts.token }, makeDeps());
      expect(preCancelled.status).toBe('unavailable');
      expect(preCancelled.unavailableReason).toBe('cancelled');
      expect(preCancelled.candidates).toEqual([]);
      cts.dispose();

      const cts2 = new vscode.CancellationTokenSource();
      const activeUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/app.ts`);
      mutableWindow.activeTextEditor = makeEditor({
        uri: activeUri,
        text: 'foo();',
        selection: new vscode.Selection(0, 0, 0, 3),
      });
      mutableCommands.executeCommand = vi.fn(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve([]), 5_000);
          }),
      );

      const pending = findRelatedCode({ token: cts2.token, timeoutMs: 2_000 }, makeDeps());
      cts2.cancel();
      const midCancelled = await pending;
      expect(midCancelled.status).toBe('unavailable');
      expect(midCancelled.unavailableReason).toBe('cancelled');
      cts2.dispose();
    });

    it('revalidates candidates at pin time and pins valid user-selected candidates via PinnedContextStore', async () => {
      const pins = new PinnedContextStore();
      const defUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/calc.ts`);
      const testUri = vscode.Uri.file(`${WORKSPACE_ROOT}/src/calc.test.ts`);
      const deps = makeDeps();

      const symbolPin = await pinRelatedCandidate(
        pins,
        'conv-1',
        {
          id: 'related:definition:abc',
          kind: 'symbol',
          category: 'definition',
          label: 'add · calc.ts',
          uri: defUri.toString(),
          relativePath: 'src/calc.ts',
          line: 5,
          endLine: 10,
          range: { startLine: 5, endLine: 10 },
          symbolName: 'add',
          reason: 'Definition of add',
          score: 100,
        },
        deps,
      );

      const filePin = await pinRelatedCandidate(
        pins,
        'conv-1',
        {
          id: 'related:test:def',
          kind: 'file',
          category: 'test',
          label: 'calc.test.ts',
          uri: testUri.toString(),
          relativePath: 'src/calc.test.ts',
          reason: 'Test file for calc.ts',
          score: 90,
        },
        deps,
      );

      expect(symbolPin?.kind).toBe('symbol');
      expect(filePin?.kind).toBe('file');
      expect(pins.list('conv-1')).toHaveLength(2);

      // Refuses to pin if the file was replaced with a symlink to a secret at pin time.
      const blockedSymlinkPin = await pinRelatedCandidate(
        pins,
        'conv-1',
        {
          id: 'related:test:evil',
          kind: 'file',
          category: 'test',
          label: 'calc.test.ts',
          uri: testUri.toString(),
          relativePath: 'src/calc.test.ts',
          reason: 'Test file for calc.ts',
          score: 90,
        },
        makeDeps({
          realpath: async (p) => (p.endsWith('calc.test.ts') ? `${WORKSPACE_ROOT}/.env` : p),
        }),
      );
      expect(blockedSymlinkPin).toBeUndefined();

      // Refuses to pin if workspace became untrusted.
      mutableWorkspace.isTrusted = false;
      const blockedUntrustedPin = await pinRelatedCandidate(
        pins,
        'conv-1',
        {
          id: 'related:test:untrusted',
          kind: 'file',
          category: 'test',
          label: 'calc.test.ts',
          uri: testUri.toString(),
          relativePath: 'src/calc.test.ts',
          reason: 'Test file for calc.ts',
          score: 90,
        },
        deps,
      );
      expect(blockedUntrustedPin).toBeUndefined();
    });
  });
});
