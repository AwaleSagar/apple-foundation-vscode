# ADR-0007 — Budgeted context and task-shaped workflows for a small local model

Accepted November 29, 2026. Builds on ADR-0006.

## Context

The on-device model is fast, private, free per token, and available offline, but it is small. Its context window starts at 4,096 tokens on macOS 26 and the reply shares that window. It follows short, specific instructions well and open-ended reasoning poorly. Version 0.4 sent only the editor selection with each sidebar message, stored the full fenced selection in history, and returned replies that the developer had to copy by hand. Nothing persisted across a window reload.

To be useful every day, the extension has to make three things easy:

1. **Show the model the right few hundred lines.** Context is the scarcest resource. Each token spent on irrelevant code or repeated history displaces conversation memory and reply room.
2. **Ask narrow questions.** A tuned prompt for a known task (fix this diagnostic, write tests for this function, review this diff, explain this failed command) beats free-form chat with a 3B-parameter model.
3. **Act on the answer without leaving the editor.** Insert or apply code through the existing diff review, write commit messages straight into Source Control, and keep conversations available after a reload.

## Decision

### 1. Context engine (`src/context/`)

Context is a list of **attachments**: descriptors such as the editor selection, a file, current-file problems, staged changes, unstaged changes, or the last terminal command. The host resolves each attachment to a `ContextItem` at send time, so content is always current. Every item carries a truncation strategy and an allocation weight.

`fitContext` divides the token budget with weighted max-min fairness. Each item receives an equal weighted share up to its need, and the surplus is redistributed. Items that cannot receive a useful minimum are dropped in reverse priority order and reported. Truncation is kind-aware:

| Kind | Default weight | Keeps |
| --- | ---: | --- |
| Selection | 4 | Head and tail (`middle`) |
| Problems | 3 | First diagnostics (`head`) |
| Staged / unstaged diff | 3 | First hunks (`head`) |
| Last terminal command | 2 | Latest output (`tail`) |
| File | 1 | Lines around the cursor (`around`) |

The token estimate is deliberately conservative (`ceil(utf8Bytes / 3)`). When Apple's tokenizer is available (macOS 26.4 and later), the host checks the assembled turn with `count` and shrinks the context budget proportionally if the estimate was low. The helper still trims history by exact count as before.

The budget for one turn is:

```text
input   = deviceContext − outputReserve − 96 framing tokens
context = input − tokens(system + prompt) − min(tokens(history), 25% of input)
```

History therefore keeps at least a quarter of the input when it exists, and a long attachment cannot erase conversation memory.

**History stays light.** A completed exchange is stored as the developer's prompt plus a one-line note of what was attached, for example `[Context: auth.ts lines 10–24, Problems (2)]`. Context content is not duplicated into history, so follow-up turns spend their budget on fresh context.

### 2. Task-shaped commands (`src/chat/commands.ts`, `src/chat/prompts.ts`)

Built-in slash commands, each with a dedicated prompt, output format, and default context:

| Command | Default context | Output |
| --- | --- | --- |
| `/explain` | Selection (required) | Markdown |
| `/doc` | Selection (required) | Literal comment |
| `/fix` | Selection or file, plus problems | Markdown with a replacement code block |
| `/tests` | Selection (required) | Markdown with a test code block |
| `/review` | Staged changes, or selection | Markdown findings list |
| `/commit` | Staged changes (required) | Literal commit message |

Developers can add their own commands with `appleFoundation.chat.customCommands` and append short project or personal guidance with `appleFoundation.chat.customInstructions`. Both are restricted settings, so an untrusted workspace cannot inject them.

### 3. Actionable replies

Each code block in a reply offers **Copy**, **Insert at Cursor**, and **Apply to Selection** (through the existing `ProposalReview` diff, which the developer must accept). Commit replies offer **Use as Commit Message**, which writes into the repository's Source Control input box. The latest reply offers **Retry**.

### 4. Editor and terminal entry points

- **Quick fixes on diagnostics.** *Fix with Local Chat* proposes a reviewed edit for the diagnostic's lines. *Explain with Local Chat* opens the sidebar with the problem and nearby code.
- **Source Control.** *Generate Commit Message* streams a Conventional Commit into the input box with Source Control progress. It uses staged changes, or unstaged changes when nothing is staged.
- **Terminal.** With shell integration, the extension keeps a bounded tail of each terminal's most recent command output (up to 64 KiB). *Explain Last Terminal Command* and the context picker use it. Output never leaves the Mac.

### 5. Persistence

Conversations persist in VS Code workspace storage (`workspaceState`). The limits are 30 sessions and the existing per-session history bounds. **Show Chat History** restores or deletes a session. **Export Chat as Markdown** opens the transcript in an untitled editor. `appleFoundation.chat.persistHistory` set to `false` keeps chat in memory only.

### Host–webview contract

The message protocol lives in [`src/ui/protocol.ts`](../../src/ui/protocol.ts). The webview never receives file paths beyond display labels and tooltips, never renders HTML from a reply, and never builds navigable links. Code sent back for insertion is plain text that the developer chose to act on, and **Apply** always goes through the diff review.

## Alternatives considered

- **Embedding-based workspace retrieval.** Apple's framework has no embedding API, and a second local model would add download size and memory. Explicit, visible attachments are predictable and cheap. Revisit when an on-device embedding API ships.
- **Tool calling (let the model fetch context).** Tool calling is available on macOS 26.4 and later, but each round trip spends scarce context on tool schemas and results, and a small model chooses tools unreliably. Deterministic collection lets the developer see exactly what the model saw.
- **Store full context in history.** Simple, but a single attached file then appears in every later turn and crowds out the conversation within two or three exchanges.
- **Automatically attach the active file.** Helpful for code questions, but it adds noise to general questions and costs most of the 4K window. The active file appears as a one-click suggestion instead.

## Consequences

- No change to the native helper or wire protocol. Every feature uses the existing `generate`, `count`, and `status` operations.
- Prompt quality for the new commands depends on the OS model version. `scripts/evaluate.mjs` should gain fixtures for `/fix`, `/tests`, and `/review` before the release is verified on hardware.
- The sidebar becomes stateful across reloads. Persisted chats contain code and are stored unencrypted in VS Code's local workspace storage, the same place VS Code keeps other workspace state. The setting above disables persistence.
