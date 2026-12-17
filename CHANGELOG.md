# Changelog

## 0.6.0

### Minor Changes

- [`6341ad6`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/6341ad6cd1e89a887237fa0e57af13e0cefa6d7e) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Redesign the Local Chat sidebar with temporary conversations, context previews, and on-demand related code suggestions. Show skipped review chunks, file truncation, and trimmed chat history separately.

## 0.5.1

### Patch Changes

- [#7](https://github.com/AwaleSagar/apple-foundation-vscode/pull/7) [`216d30e`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/216d30e36cfd08011ccb01537c173f7aa28da128) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Ignore sidebar messages that do not come from the VS Code webview host.

## 0.5.0

### Minor Changes

- [#6](https://github.com/AwaleSagar/apple-foundation-vscode/pull/6) [`946c82c`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/946c82c0bc145a9415a9b00aa968745c04d901ea) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Add everyday coding workflows across the Local Chat sidebar, editor, and `@apple` participant: interactive context chips and token budget meter, pinned context, bounded workspace conversation persistence with history switching and clearing, `/` command palette with custom and workspace-trusted `.localchat/prompts/*.md` prompts, code-block Copy/Insert/Apply diff actions, chunked map-reduce support for large diffs and files, diagnostic QuickFix actions, staged diff reviews, unit test generation, naming suggestions, and terminal output explanation via VS Code shell integration.

### Patch Changes

- [`60f9bc0`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/60f9bc0a8213221641e4af19db8206088b261243) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Keep inline edit drafts when switching files, preserve partial chat replies and indented code examples, and allow supported prompts regardless of the Mac’s region. Improve helper launch diagnostics, sidebar Markdown, draft recovery, and proposal handling.

## 0.4.0

### Minor Changes

- Edit selected text or insert at the cursor with an on-device instruction. Use editor shortcuts to open the inline prompt or Local Chat and to apply or discard a reviewed proposal.

## 0.3.0

### Minor Changes

- [`c8a0ffc`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/c8a0ffc154468d826f8159fbe4a13b49f65b6a45) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Suggest code blocks inline from standalone comments using the active language and Apple’s on-device model.

- [`c8a0ffc`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/c8a0ffc154468d826f8159fbe4a13b49f65b6a45) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Review an on-device implementation of a single comment in a diff, optionally guided by a selected local code example. Apply the proposal as one undoable edit.

## 0.2.2

### Patch Changes

- [`53bbda6`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/53bbda67cd9b28e54aa027b225fc022dcd2efdb4) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Redesign the Local Chat sidebar with selection and commit actions, formatted replies, and a keyboard-accessible composer that remembers unsent drafts in the current window.

- [`53bbda6`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/53bbda67cd9b28e54aa027b225fc022dcd2efdb4) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Speed up long-chat history trimming and streaming. Bound concurrent native work, release the helper after an idle minute, and recover stalled requests.

## 0.2.1

### Patch Changes

- [`9974f78`](https://github.com/AwaleSagar/apple-foundation-vscode/commit/9974f7857c6e04af27a4fd8b4d0caddca4305fec) Thanks [@AwaleSagar](https://github.com/AwaleSagar)! - Introduce Local Chat by AwaleLabs across the sidebar, extension listing, icon, and setup guide.

All notable changes to this project are documented in this file.

This changelog is generated automatically by [Changesets](https://github.com/changesets/changesets)
from the changeset entries merged into `main`. Do not edit released sections by hand — add a
changeset with `pnpm changeset` instead.

## 0.2.0

- Added Apple Local Chat, editor selection actions and a staged commit subject action.
- Bundled a native on-device helper for macOS 26+. Model status, streaming, cancellation and token budgeting now use the Foundation Models framework.
- Removed CLI, port, idle-timeout and offline-mode settings. Explicit token caps, provider IDs, participant commands, and restart shortcuts carry forward.

## 0.1.0

### Minor changes

- Initial scaffold: Language Model Chat Provider contributing Apple's on-device Foundation Model
  to the VS Code chat model picker, `afm` bridge process management with health checks and
  streaming (SSE) responses, status/restart/logs/manage commands, and full project tooling
  (pnpm, Biome, strict TypeScript, esbuild, Vitest, Husky, Commitlint, Changesets, Renovate,
  CodeQL, CI/release workflows).
