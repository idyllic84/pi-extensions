# pi-extensions

Personal extension collection for [Pi Coding Agent](https://pi.dev), loaded globally via `~/.pi/agent/settings.json` (`packages`).

## Included Extensions

1. **`extensions/dual-agent/`** — Equal peer-to-peer dual-model collaboration (`/dual`, `/dual-say`, `/dual-reply`, `/dual-more`, `/dual-status`, `/dual-stop`).
   - Editable prompts: `extensions/dual-agent/prompts/system.md`, `extensions/dual-agent/prompts/opening.md` (guide in `extensions/dual-agent/prompts/README.md`).
2. **`extensions/image-limit/`** — Hysteresis batch-eviction image cap per request (`/image-limit`, `--max-images`, `--keep-images`, `settings.json` `images.maxImages` / `images.keepImages` / `images.modelOverrides`) that preserves prompt-cache prefixes.
3. **`extensions/tps.ts`** — Per-run token throughput (TPS) and cache breakdown notice after each `agent_end` (auto-skips when the current project already provides `.pi/extensions/tps.ts`).

## Installation

Install directly from GitHub:

```bash
pi install https://github.com/idyllic84/pi-extensions
```

Or add a local checkout path to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "/path/to/pi-extensions"
  ]
}
```

## Tests

```bash
npm test
```
