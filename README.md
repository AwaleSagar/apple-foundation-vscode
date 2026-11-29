# Local Chat by AwaleLabs

**A second look at your code.**

Use Apple’s on-device model in VS Code to explain code, fix diagnostics, review staged diffs, draft doc comments and commit messages, generate unit tests, suggest names, and explain terminal errors. The sidebar runs on your Mac, works offline once the model is downloaded, and requires no account.

## Get started

You’ll need VS Code 1.104 or later and an Apple Intelligence–eligible Mac running macOS 26.0 or later.

1. Enable **Apple Intelligence** in System Settings and let the model finish downloading.
2. Install the [extension from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=sagarawale.apple-foundation-vscode), or [build the VSIX from source](DEVELOPMENT.md).
3. Open **Local Chat** in the Activity Bar. Type a question (or `/` to browse workflows and custom prompts) and press **Enter**, or select code in the editor and choose an action from the context menu.

## Work with code

- **Sidebar chat & context controls** — Toggle or pin context chips (selection, cursor excerpt, symbol outline, diagnostics, terminal output, and staged/unstaged diffs), inspect the live input budget meter, switch between saved workspace conversations, insert or apply diff previews directly from code blocks, and regenerate replies. Conversations are stored locally in VS Code workspace storage and can be wiped at any time with **Local Chat: Clear Local Chat history**.
- **Slash workflows & custom prompts** — Use `/explain`, `/doc`, `/commit`, `/fix`, `/review`, `/tests`, `/name`, `/explain-error`, and `/summarize` in the sidebar or `@apple` in VS Code Chat, or define reusable prompts via `appleFoundation.prompts` and `.localchat/prompts/*.md` in trusted workspaces. Large diffs and files are summarized sequentially via bounded chunked map-reduce.
- **Diagnostic QuickFixes** — Choose **Fix with Local Chat** (writable files) or **Explain problem with Local Chat** from the editor lightbulb or **Local Chat** context menu.
- **Edit Inline** — Select code to rewrite, or place the cursor where you want new code. Press **⌘K**, then **⇧E**, and describe the change. **⌘Enter** previews the edit. In the proposal, **⌘Enter** applies it and **Escape** discards it.
- **Open Local Chat** — From the editor, press **⌘K**, then **⇧L** to open the sidebar.
- **Complete a block from a comment** — Inside a Python function, write `# Return the unique names in their original order` and press **Enter**. Review the inline suggestion and press **Tab** to accept or **Escape** to dismiss.
- **Implement This Comment** — Put the cursor in a standalone comment and choose this action from the editor lightbulb. Compare the proposed code in a diff, then apply or discard it. To show the model a project-specific API pattern, first select an example and choose **Use Selection as Implementation Reference**.
- **Source Control actions** — Stage changes, then run **Draft Commit Message** or **Review staged changes** from the Source Control title bar.
- **Terminal error explanation** — When VS Code shell integration captures command output, right-click the terminal and choose **Explain last terminal output**.
- **Generate tests, suggest names & summarize file** — Available under the **Local Chat** editor submenu and the Command Palette.

[Settings and troubleshooting](docs/user-guide.md) · [Compatibility and test results](docs/verification-2026-11-18.md) · [Project documentation](docs/README.md) · [MIT license](LICENSE)
