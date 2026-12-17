# Using Local Chat

## Chat in the sidebar

Open **Local Chat** in the Activity Bar, or run **Local Chat: Open Local Chat** from the Command Palette. Press **Enter** to send and **Shift+Enter** to add a line break. Choose **Stop reply** or press **Escape** in the sidebar to interrupt a reply.

An empty chat suggests actions based on your open file, selection, cursor diagnostics and staged changes. Choose **Browse commands** or type `/` to see the nine built-in workflows and your custom prompts.

Each reply shows on-device timing metadata (`On-device`, first-token latency, output throughput, and chunk count when map-reduce ran), a **Regenerate** button, and contextual follow-up actions. Code blocks inside replies include **Copy**, **Insert** (at the active editor cursor or selection), and **Apply diff** (opening a side-by-side proposal diff).

### Conversation persistence, temporary chat, and clearing history

Local Chat saves conversations, drafts and pins in VS Code workspace storage on your Mac. The history button opens saved conversations. The **+** button starts a new saved chat. Run **Local Chat: Clear Local Chat history** to clear the current workspace. See [storage limits and pin contents](../SECURITY.md#local-storage-and-retention).

To work without saving chat history, choose the dashed chat icon in the header. The **Temporary** banner stays visible while you work. Switching conversations or reloading the window discards temporary messages, drafts and pins. Edits you apply to files remain in the editor.

### Choose context and find related code

Free-form chat starts with your active selection and cursor diagnostics. Use the context controls above the composer to inspect an excerpt, enable more sources or pin a snapshot. Workflows automatically include context needed for their task.

In a trusted local workspace, put the cursor on a symbol and click **Related**. Local Chat asks VS Code for definitions, references, symbols and matching tests or implementation files. Results depend on the language tools installed. Review each location and its reason, then click **Pin** to include it. Discovery does not send the chat draft to language providers. See [discovery limits](../SECURITY.md#workspace-trust-and-related-code-discovery).

### Check how much was reviewed

The input meter estimates token use as you type and refines the count using Apple’s tokenizer on macOS 26.4 or later. Check the notices under a reply before relying on it.

- **Partial coverage** shows how many chunks were processed and identifies skipped material. For example, a review of 8 of 10 chunks leaves two unchecked. Stage smaller groups of changes to review the rest. Reviews and commit messages process up to eight chunks, file summaries up to twelve.
- **File truncated** means only part of a file fit. The collector limits individual files to 32 KiB before splitting. Select a smaller section to focus on omitted lines.
- **History trimmed** means earlier conversation turns were left out of the request.

## Editor, Source Control, and Terminal actions

### Diagnostic QuickFixes and error explanations

When a file has diagnostics, the editor lightbulb offers non-preferred QuickFix actions (preserving compiler quick-fix keybindings):

- **Fix with Local Chat** (`appleFoundation.fixDiagnostic`, writable filesystems only) — Proposes a replacement diff around the highest-severity diagnostic using nearby code and symbol outline context.
- **Explain problem with Local Chat** (`appleFoundation.explainError`) — Opens the sidebar and explains the cause, where to look, and how to fix it.

From the Command Palette or editor context menu, **Local Chat: Explain error** falls back in order from cursor/file diagnostics, to the latest non-zero terminal command output, to your active selection, to a manual error input box.

### Editor submenu and Source Control

Right-click in an editor to access **Edit Inline**, **Explain Selection**, **Document Selection**, diagnostic actions (when diagnostics exist), and the **Local Chat** submenu containing:

- **Generate tests** (`appleFoundation.generateTests`) — Writes a draft unit-test skeleton matching your project’s test framework, prepends a reminder comment to verify expected values, and opens it in an untitled editor.
- **Suggest names** (`appleFoundation.suggestNames`) — Suggests five identifier candidates matching the language’s naming conventions.
- **Summarize file** (`appleFoundation.summarizeFile`) — Summarizes the file’s purpose, key symbols, and dependencies/side effects.
- **Use Selection as Implementation Reference** (`appleFoundation.useReference`) — Saves a one-use local example for **Implement This Comment**.
- **Run prompt** (`appleFoundation.runPrompt`) — Picks any built-in workflow or trusted custom prompt.

In the Source Control title bar for Git repositories, **Draft Commit Message** drafts a Conventional Commit subject and **Review staged changes** checks the staged diff for bugs, risks, and edge cases using line-numbered diff hunks.

### Terminal output explanation

VS Code 1.104 does not expose a stable API to read terminal selections without overwriting the clipboard, so Local Chat passively observes commands executed in terminals with VS Code shell integration enabled (storing an ANSI-stripped bounded tail in memory per terminal, purged when the terminal closes).

When output has been captured for the active terminal, right-click the terminal and choose **Explain last terminal output** (`appleFoundation.explainTerminalOutput`). If shell integration was not active when a command ran, the command displays guidance and offers **Open Local Chat** so you can paste the output directly.

## Custom prompts and Workspace Trust

You can define reusable slash prompts in two ways:

1. **User or trusted workspace settings (`appleFoundation.prompts`):** An array of `{ name, title?, description?, prompt, systemPrompt?, format?, context? }`. This setting is marked `restricted`, so VS Code ignores workspace-level overrides in untrusted workspaces while continuing to apply user-level prompts.
2. **Workspace prompt files (`.localchat/prompts/*.md`):** Markdown files with optional YAML front matter (`name`, `title`, `description`, `format`, `system`, and `context` or `contextKinds` as `[selection, diagnostics]` or a `- item` list). These files are **strictly ignored unless the workspace is trusted** (`vscode.workspace.isTrusted`), and load automatically if you grant Workspace Trust later in the session.

Templates support single-pass placeholders: `{{selection}}`, `{{fileName}}`, `{{languageId}}`, `{{diagnostics}}`, `{{diff}}`, `{{terminal}}`, and `{{input}}`.

## Edit inline

Select the text to replace, or place one cursor at the insertion point. Run **Local Chat: Edit Inline** from the Command Palette, the editor context menu, or the shortcut below. Type the change you want into the prompt beneath the code. The local model receives your instruction, the selection, and nearby text from that document.

| Action | Mac shortcut | Where it works |
| --- | --- | --- |
| Edit inline | ⌘K, then ⇧E | Writable text editor with one selection or cursor |
| Open Local Chat | ⌘K, then ⇧L | Text editor |
| Preview the edit | ⌘Enter | Inline prompt |
| Cancel the inline prompt | Escape | Inline prompt |
| Apply the proposal | ⌘Enter | Review diff |
| Discard the proposal | Escape | Review diff, with no selection |

**Preview Edit** opens a diff. **Apply Proposed Edit** makes a single undoable change. **Discard Proposed Edit** closes the diff. If the source changes after you open the prompt, start a new edit against the updated text. The same review shortcuts work for **Implement This Comment**.

When **Comments: Visible** is off, VS Code opens an input box for the instruction. Press **Enter** there to preview. To change a shortcut, open **Keyboard Shortcuts** and search for the command under **Local Chat**.

## Complete code from a comment

Inside a function such as `def unique_names(names):`, write an indented comment like `# Return the unique names in their original order` and press **Enter**. Pause on the blank line to see a suggestion. **Tab** accepts it and **Escape** dismisses it. To request it again, run **Trigger Inline Suggestion** on that line.

The editor’s language mode determines the comment syntax and the language of the generated block. JavaScript, TypeScript (including JSX and TSX), Swift, Go, Rust, Java, C, C++, and C# support standalone `//` comments and closed `/* … */` blocks. Python, Ruby, and shell scripts support `#` comments. Consecutive comment lines form one instruction. The model sees the instruction and nearby code from the current document.

Suggestions are enabled by default. Turn off `appleFoundation.inlineCompletions.enabled` to disable them globally or for an individual language. VS Code’s `editor.inlineSuggest.enabled` setting also applies.

## Review an implementation before inserting it

Put the cursor anywhere inside a standalone comment block and choose **Implement This Comment** from the editor lightbulb or run **Local Chat: Implement This Comment** from the Command Palette. This action also works when automatic inline suggestions are disabled. Separate tasks with a blank line so you can generate and review them individually.

The diff shows the proposed insertion beneath the chosen comment. **Apply Proposed Edit** (check mark) inserts it as a single undoable edit. **Discard Proposed Edit** (close icon) closes the proposal. Editing the source after generation invalidates the proposal. Run the action again against the updated text.

To give the model an example, select a snippet in any text editor and choose **Local Chat: Use Selection as Implementation Reference**. Its filename appears in the status bar. The next **Implement This Comment** request takes that snapshot, up to 4 KiB, as a local example. Click the status item to clear it, or select another example to replace it. The reference stays in window memory and is consumed once generation starts (pre-flight failures such as a read-only file or unavailable model keep it intact). Inline suggestions and sidebar chats use their usual context.

## Use VS Code Chat

In compatible VS Code Chat clients, choose **Apple On-Device** for text conversations or mention `@apple`. The participant exposes `/explain`, `/doc`, `/commit`, `/fix`, `/review`, `/tests`, `/name`, `/explain-error`, and `/summarize`, supports chat references (`#file`, `#selection`), and offers workflow follow-up suggestions. Agent-mode pickers require tool calling and can hide text-only models. You can always open the dedicated sidebar, including when VS Code’s built-in AI features are disabled. [VS Code model guide](https://code.visualstudio.com/docs/agent-customization/language-models)

## Adjust the token budget

The model’s context window is shared by your instructions, conversation, and reply. The available size depends on the Mac and model. **Local Chat: Run Setup Check** shows the size reported by your device when the model is ready.

| VS Code setting | Default | Effect |
| --- | ---: | --- |
| `appleFoundation.model.maxContextTokens` | `0` | Use the device’s context window. Set a positive cap to use a smaller window. |
| `appleFoundation.model.maxOutputTokens` | `1024` | Reserve up to this many tokens for a reply. The helper leaves at least 256 tokens for input. |
| `appleFoundation.inlineCompletions.enabled` | `true` | Enable or disable comment-triggered inline suggestions globally or per language. |
| `appleFoundation.prompts` | `[]` | Custom reusable slash prompts (restricted setting; ignored from workspace settings when untrusted). |

The helper starts on demand and exits after one idle minute. Concurrent replies run in arrival order. When a conversation fills the window, the context packer and helper keep high-priority context and trim oldest complete exchanges first. On macOS 26.4 and later it counts the assembled input with Apple’s tokenizer. On earlier releases it estimates conservatively. [Apple’s context-window guidance](https://developer.apple.com/documentation/technotes/tn3193-managing-the-on-device-foundation-model-s-context-window)

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| The model is unavailable | Run **Local Chat: Run Setup Check** for the reason. If Apple Intelligence is preparing the model, let the download finish and try again. |
| The current request exceeds the input budget | Toggle off unused context chips, shorten the selection or prompt, or lower `appleFoundation.model.maxOutputTokens`. |
| The helper exits during a reply | Retry the request or run **Local Chat: Restart Local Helper**. **Show Logs** opens the output channel with recorded status checks. |
| macOS Gatekeeper blocks `apple-local-helper` after installing a manually downloaded `.vsix` | Manually downloaded archives carry a macOS quarantine attribute. Allow `apple-local-helper` under **System Settings → Privacy & Security**, or clear the quarantine flag with `xattr -d com.apple.quarantine ~/.vscode/extensions/sagarawale.apple-foundation-vscode-*/dist/apple-local-helper` and reload VS Code. |
| Draft Commit Message or Review staged changes reports no staged changes | Stage the changes you want analyzed in the relevant repository, then run the action again. |
| Explain last terminal output reports no captured output | Ensure VS Code terminal shell integration is enabled before running the command, or paste the error into Local Chat directly. |
| Workspace prompts in `.localchat/prompts/*.md` do not appear | Grant **Workspace Trust** to the folder so Local Chat can safely load workspace prompt files. |

## Upgrading from 0.1

Version 0.2 bundles the Swift helper. You can remove `appleFoundation.bridge.*` and `appleFoundation.offlineOnlyMode` from your settings. Inference uses the on-device model on every request. Explicit token caps still apply.

**Restart Local Helper** retains the command ID of **Restart Bridge Server**, so existing keyboard shortcuts continue to work.
