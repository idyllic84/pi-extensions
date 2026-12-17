# Dual-Agent Prompt Editing Guide

This directory contains the editable prompt templates used by both peer subagents.
Every `/dual` run reads these files fresh from disk, so **changes take effect immediately on the next `/dual` run** (no `/reload` or restart required).

## Files

| File | When it is used | Applies to |
|---|---|---|
| `system.md` | Appended to each subagent's system prompt (alongside Pi's default system prompt and project `AGENTS.md`) | Both Peer A and Peer B |
| `opening.md` | Sent as the first user message to start the collaboration | Both Peer A and Peer B (identical template) |

## Available Placeholders

You can use any of the following `{{variable}}` placeholders in both `system.md` and `opening.md`:

| Placeholder | Example value | Meaning |
|---|---|---|
| `{{selfTag}}` | `Peer A` / `Peer B` | Current subagent's peer label |
| `{{otherTag}}` | `Peer B` / `Peer A` | Collaborator's peer label |
| `{{selfLabel}}` | `anthropic/claude-opus-5.5` | Current subagent's configured model spec |
| `{{otherLabel}}` | `openai/gpt-6.2-sol` | Collaborator's configured model spec |
| `{{task}}` | `Add PKCE support...` | The user's task passed to `/dual` |

Unknown placeholders are left untouched as literal text.

## Guidelines When Editing

1. **Keep the three tool names intact** so both peers know how to talk to the broker:
   - `send_to_peer({ message, urgent? })` — required for the other peer to see your message (plain assistant output is private).
   - `ask_user({ question })` — asks the human user and shares the answer with both peers.
   - `signal_done({ summary })` — votes to finish; the session ends only when **both** peers call `signal_done` with no newer messages.
2. **Keep `{{task}}`** in `opening.md` (and/or `system.md`) so both peers receive the user's request.
3. **Customize collaboration style freely**: you can add language preferences (e.g., always discuss in Chinese), stricter workspace rules (e.g., always use `git worktree`), verification checklists, or custom consensus criteria directly in `system.md`.
4. **Safe fallback**: if a file is deleted or left empty, the extension falls back to a minimal built-in prompt so `/dual` will still run.
