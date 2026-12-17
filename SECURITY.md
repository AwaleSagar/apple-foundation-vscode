# Security Policy

## Supported versions

Only the latest release receives security fixes.

| Version | Supported |
| --- | --- |
| latest 0.x / 1.x release | ✅ |
| anything older | ❌ |

## Reporting a vulnerability

**Do not open a public issue.** Please report privately via
[GitHub Security Advisories](https://github.com/AwaleSagar/apple-foundation-vscode/security/advisories/new).

You can expect an acknowledgement within 72 hours and a fix or mitigation plan within 14 days for
confirmed issues. Credit is given in the release notes unless you prefer otherwise.

## Security model

The extension launches its bundled executable by absolute path and sends requests over inherited pipes. The helper selects Apple’s on-device system model. Settings that control token budgets (`appleFoundation.model.maxContextTokens`, `appleFoundation.model.maxOutputTokens`), automatic inline completions (`appleFoundation.inlineCompletions.enabled`), and custom prompts (`appleFoundation.prompts`) are marked `restricted`, so untrusted workspaces in VS Code Restricted Mode cannot override them. Extension logs record model status without prompts or replies.

### Local storage and retention

Saved sidebar conversations use VS Code workspace storage (`workspaceState`). They include turns, model history, drafts and pins. Limits are 20 conversations per workspace, 40 turns and 64,000 serialized characters per conversation, and 512,000 characters total. Local Chat evicts the oldest inactive conversations first.

File, symbol, diff and diagnostic pins store references. Pinned selections and terminal snapshots can store up to 3 KiB of text each plus metadata such as command lines. The passive terminal buffer holds up to 8 KiB or 120 lines per terminal in memory until it closes. Content you pin or include in an explanation can persist in a saved chat.

Temporary chats keep their turns, drafts, pins and metadata out of `workspaceState`. Use the history picker to delete saved conversations or **Local Chat: Clear Local Chat history** to clear all saved chats in the current workspace.

### Workspace Trust and related-code discovery

Workspace prompt files and **Related** require Workspace Trust. Discovery runs on request in local workspace folders. It calls VS Code search and language providers, which can be supplied by other extensions. Local Chat makes no network calls for discovery. Only candidates you pin are added to chat context.

Discovery checks workspace boundaries, resolved paths, size, common generated and credential filenames, and enabled patterns in `search.exclude` and `files.exclude`. Filename filters cannot detect every secret. Review what you attach, especially terminal output and selections.

### Rendering and edits

The sidebar formats model replies with a local Markdown renderer that escapes raw HTML and disables image and link parsing. Output streamed through the `@apple` VS Code Chat participant is also sanitized to prevent untrusted Markdown and command-URI injection. Document comments and commit subjects render as literal text. Drafting a commit reads staged changes through the built-in Git extension. Users review and apply generated text themselves.
