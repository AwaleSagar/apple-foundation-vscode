# Local Chat by AwaleLabs

**A second look at your code.**

Use Apple’s on-device model in VS Code to explain code, fix diagnostics, review staged diffs, draft doc comments and commit messages, generate unit tests, suggest names, and explain terminal errors. The sidebar runs on your Mac, works offline once the model is downloaded, and requires no account.

## Get started

You’ll need VS Code 1.104 or later and an Apple Intelligence–eligible Mac running macOS 26.0 or later.

1. Enable **Apple Intelligence** in System Settings and let the model finish downloading.
2. Install the [extension from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=sagarawale.apple-foundation-vscode), or [build the VSIX from source](DEVELOPMENT.md).
3. Open **Local Chat** in the Activity Bar. Type a question (or `/` to browse workflows and custom prompts) and press **Enter**, or select code in the editor and choose an action from the context menu.

## Work with code

- **Chat on your Mac** — Switch between saved conversations or start a temporary chat with the dashed chat icon. Temporary chats disappear when you switch conversations or reload the window.
- **Choose context** — Inspect a selection, diagnostics, terminal output or Git diff before sending. Click **Related** in a trusted local workspace to find definitions, references and tests. You choose what to pin.
- **Run a workflow** — Choose **Browse commands** or type `/` for all nine workflows and custom prompts. Large reviews and summaries show skipped chunks, shortened files and trimmed history separately.
- **Diagnostic QuickFixes** — Choose **Fix with Local Chat** (writable files) or **Explain problem with Local Chat** from the editor lightbulb or **Local Chat** context menu.
- **Edit Inline** — Select code to rewrite, or place the cursor where you want new code. Press **⌘K**, then **⇧E**, and describe the change. **⌘Enter** previews the edit. In the proposal, **⌘Enter** applies it and **Escape** discards it.
- **Open Local Chat** — From the editor, press **⌘K**, then **⇧L** to open the sidebar.
- **Complete a block from a comment** — Inside a Python function, write `# Return the unique names in their original order` and press **Enter**. Review the inline suggestion and press **Tab** to accept or **Escape** to dismiss.
- **Implement This Comment** — Put the cursor in a standalone comment and choose this action from the editor lightbulb. Compare the proposed code in a diff, then apply or discard it. To show the model a project-specific API pattern, first select an example and choose **Use Selection as Implementation Reference**.
- **Source Control actions** — Stage changes, then run **Draft Commit Message** or **Review staged changes** from the Source Control title bar.
- **Terminal error explanation** — When VS Code shell integration captures command output, right-click the terminal and choose **Explain last terminal output**.
- **Generate tests, suggest names & summarize file** — Available under the **Local Chat** editor submenu and the Command Palette.

[Settings and troubleshooting](docs/user-guide.md) · [Compatibility and test results](docs/verification-2026-11-18.md) · [Project documentation](docs/README.md) · [MIT license](LICENSE)
