import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ContextCollector } from '../../context';
import {
  DiagnosticCodeActionProvider,
  EXPLAIN_ERROR_COMMAND,
  FIX_DIAGNOSTIC_COMMAND,
} from '../../editor/diagnosticCodeActions';
import { proposalScheme } from '../../inline/proposal';
import { PromptLibraryService } from '../../workflows';

const EXTENSION_ID = 'sagarawale.apple-foundation-vscode';

suite('editor actions and context integration', () => {
  test('registers QuickFix code actions for diagnostics without code lenses', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension);
    await extension.activate();

    // Plain text keeps the built-in TypeScript server out of the request: on a cold
    // runner it can still be starting and cancel the shared code action request.
    const doc = await vscode.workspace.openTextDocument({
      language: 'plaintext',
      content: 'const count: number = "not a number";\nexport { count };\n',
    });
    await vscode.window.showTextDocument(doc);

    const collection = vscode.languages.createDiagnosticCollection('local-chat-test');
    const errorDiag = new vscode.Diagnostic(
      new vscode.Range(0, 22, 0, 36),
      'Type string is not assignable to type number',
      vscode.DiagnosticSeverity.Error,
    );
    const warnDiag = new vscode.Diagnostic(
      new vscode.Range(0, 6, 0, 11),
      'Test warning',
      vscode.DiagnosticSeverity.Warning,
    );
    collection.set(doc.uri, [warnDiag, errorDiag]);

    try {
      const deadline = Date.now() + 10_000;
      let localActions: vscode.CodeAction[] = [];
      while (Date.now() < deadline) {
        let all: vscode.CodeAction[];
        try {
          all = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            doc.uri,
            new vscode.Range(0, 22, 0, 25),
            vscode.CodeActionKind.QuickFix.value,
          );
        } catch (error) {
          // VS Code cancels in-flight provider requests while the editor settles.
          if (!(error instanceof Error && error.message === 'Canceled')) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        localActions = all.filter(
          (action) =>
            action.command?.command === FIX_DIAGNOSTIC_COMMAND ||
            action.command?.command === EXPLAIN_ERROR_COMMAND,
        );
        if (localActions.length === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      assert.equal(localActions.length, 2);
      const fix = localActions.find((a) => a.command?.command === FIX_DIAGNOSTIC_COMMAND);
      const explain = localActions.find((a) => a.command?.command === EXPLAIN_ERROR_COMMAND);
      assert.equal(fix?.title, 'Fix with Local Chat');
      assert.equal(Boolean(fix?.isPreferred), false);
      assert.equal(explain?.title, 'Explain problem with Local Chat');
      assert.equal(Boolean(explain?.isPreferred), false);

      // Proposal scheme documents never receive Local Chat code actions.
      const provider = new DiagnosticCodeActionProvider();
      const proposalActions = provider.provideCodeActions(
        {
          uri: vscode.Uri.from({ scheme: proposalScheme, path: '/id/app.ts' }),
        } as unknown as vscode.TextDocument,
        new vscode.Range(0, 0, 0, 5),
        {
          triggerKind: vscode.CodeActionTriggerKind.Automatic,
          diagnostics: [errorDiag],
          only: undefined,
        },
      );
      assert.deepEqual(proposalActions, []);

      // Zero Local Chat code lenses are registered.
      const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
        'vscode.executeCodeLensProvider',
        doc.uri,
      );
      const localLenses = lenses.filter((lens) =>
        lens.command?.command?.startsWith('appleFoundation.'),
      );
      assert.deepEqual(localLenses, []);
    } finally {
      collection.dispose();
    }
  });

  test('normalizes both DocumentSymbol[] and SymbolInformation[] outlines in VS Code', async () => {
    const doc = await vscode.workspace.openTextDocument({
      language: 'typescript',
      content:
        'export function computeTotal(items: number[]): number {\n  return items.length;\n}\n',
    });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(1, 2, 1, 2);

    const collector = new ContextCollector();

    const docSymbolProvider = vscode.languages.registerDocumentSymbolProvider(
      { scheme: doc.uri.scheme, language: doc.languageId },
      {
        provideDocumentSymbols: () => [
          new vscode.DocumentSymbol(
            'computeTotal',
            '(items: number[])',
            vscode.SymbolKind.Function,
            new vscode.Range(0, 0, 2, 1),
            new vscode.Range(0, 16, 0, 28),
          ),
        ],
      },
    );

    try {
      const snap1 = await collector.collect({ enabledKinds: ['outline'] });
      const outline1 = snap1.items.find((item) => item.kind === 'outline');
      assert.ok(outline1, 'Expected outline item for DocumentSymbol[]');
      assert.equal(outline1.enabled, true);
      assert.match(outline1.content, /computeTotal/);
    } finally {
      docSymbolProvider.dispose();
    }

    const symInfoProvider = vscode.languages.registerDocumentSymbolProvider(
      { scheme: doc.uri.scheme, language: doc.languageId },
      {
        provideDocumentSymbols: (document) => [
          new vscode.SymbolInformation(
            'legacyHelper',
            vscode.SymbolKind.Function,
            '',
            new vscode.Location(document.uri, new vscode.Range(0, 0, 2, 1)),
          ),
        ],
      },
    );

    try {
      const snap2 = await collector.collect({ enabledKinds: ['outline'] });
      const outline2 = snap2.items.find((item) => item.kind === 'outline');
      assert.ok(outline2, 'Expected outline item for SymbolInformation[]');
      assert.equal(outline2.enabled, true);
      assert.match(outline2.content, /legacyHelper/);
    } finally {
      symInfoProvider.dispose();
    }
  });

  test('gates custom prompt schema and workspace prompt files on workspace trust', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension);
    const pkg = extension.packageJSON as {
      capabilities?: { untrustedWorkspaces?: { supported?: boolean } };
      contributes?: {
        configuration?: {
          properties?: Record<string, { type?: string; restricted?: boolean; default?: unknown }>;
        };
        submenus?: Array<{ id: string; label: string }>;
        menus?: Record<string, Array<{ command?: string; submenu?: string; when?: string }>>;
      };
    };

    assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, true);
    const promptsSchema = pkg.contributes?.configuration?.properties?.['appleFoundation.prompts'];
    assert.ok(promptsSchema);
    assert.equal(promptsSchema.type, 'array');
    assert.equal(promptsSchema.restricted, true);
    assert.deepEqual(promptsSchema.default, []);

    const inspected = vscode.workspace
      .getConfiguration('appleFoundation')
      .inspect<unknown[]>('prompts');
    assert.deepEqual(inspected?.defaultValue, []);

    assert.ok(
      pkg.contributes?.submenus?.some((sub) => sub.id === 'appleFoundation.editorSubmenu'),
      'Expected editor submenu contribution',
    );
    const terminalMenu = pkg.contributes?.menus?.['terminal/context'] ?? [];
    assert.ok(
      terminalMenu.some(
        (item) =>
          item.command === 'appleFoundation.explainTerminalOutput' &&
          item.when === 'appleFoundation.hasTerminalOutput',
      ),
      'Expected terminal/context explainTerminalOutput entry gated on appleFoundation.hasTerminalOutput',
    );

    const library = new PromptLibraryService();
    try {
      assert.equal(library.isWorkspaceTrusted, vscode.workspace.isTrusted);
      assert.equal(library.workspacePromptsBlockedByTrust, !vscode.workspace.isTrusted);
      if (!vscode.workspace.isTrusted) {
        assert.equal(
          library.entries.some((entry) => entry.origin === 'workspace-file'),
          false,
        );
      }
    } finally {
      library.dispose();
    }
  });

  test('executes non-inference management commands without rejecting', async () => {
    const cleared = await vscode.commands.executeCommand<boolean>('appleFoundation.clearHistory', {
      confirm: false,
    });
    assert.equal(cleared, true);
  });
});
