# Pi `dual-agent` Extension (Equal Peer-to-Peer Collaboration)

Spawns two equal, long-lived `pi --mode rpc` subagent processes running two specified models in the same session. Neither peer has a hardcoded writer/reviewer role—both have identical tools and negotiate division of labor, workspace/file ownership, whether to ask the user questions, and when the task is complete via peer-to-peer messages.

## Slash Commands

- `/dual <provider/modelA> <provider/modelB> [--max-messages 30] [--no-save] [--save path.md] <task>`
  - Supports `:thinking` suffix on model specs (e.g. `anthropic/claude-opus-5.5:medium openai/gpt-6.2-sol:high`).
  - Run `/dual` without models/task to pick both models and enter the task interactively.
- **Direct interjection while running**: just type any normal text and press Enter to broadcast to both peers (or prefix `@a ...` / `@b ...` to address one peer). If a peer is waiting on `ask_user`, typing directly answers the question and syncs the answer to both peers.
- `/dual-say [@a|@b] <message>` — explicit interjection command.
- `/dual-reply <answer>` — explicit reply to a pending `ask_user` question.
- `/dual-more [N]` — raise the soft peer-message budget (default `+20`) and resume if paused.
- `/dual-status` — view live peer states, message count, token/cost usage, and transcript path.
- `/dual-stop` — gracefully stop both subagents and record current progress.

## Editable Prompts

Subagent prompts live as plain Markdown files and are read fresh on every `/dual` run (no `/reload` needed after editing). See `prompts/README.md` for full editing instructions:

- `prompts/system.md` — Peer collaboration rules appended to both subagents' system prompts.
- `prompts/opening.md` — Shared initial message sent to both Peer A and Peer B.
- `prompts/README.md` — Guide to placeholders, tool names, and customization tips.

## Optional Defaults in `~/.pi/agent/settings.json`

```json
{
  "dualAgent": {
    "modelA": "anthropic/claude-opus-5.5",
    "modelB": "openai/gpt-6.2-sol",
    "maxMessages": 30,
    "saveLog": true
  }
}
```
