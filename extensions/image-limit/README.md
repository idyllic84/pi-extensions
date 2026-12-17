# Pi `image-limit` Extension

Limits the number of images sent in a single outgoing LLM request without deleting images from saved `.jsonl` session history.

Uses **hysteresis batch eviction** (`maxImages` high watermark, `keepImages` low watermark) so prompt-cache prefixes stay intact across turns instead of being invalidated on every new image.

## Configuration (highest precedence first)

1. **Session command**:
   - `/image-limit` — show active policy and omitted count
   - `/image-limit <max> [keep]` — set session limit (e.g. `/image-limit 10 5`, `/image-limit 1`, `/image-limit 0`)
   - `/image-limit off` — disable pruning for this session
   - `/image-limit reset` — clear session override
2. **CLI flags**:
   - `--max-images <N>`
   - `--keep-images <K>`
3. **`~/.pi/agent/settings.json`** (opt-in by model via `modelOverrides`, or globally via `maxImages`):
   ```json
   {
     "images": {
       "modelOverrides": {
         "github-copilot/gpt-6.2-sol": { "maxImages": 10, "keepImages": 5 }
       }
     }
   }
   ```
4. **Default**: disabled (no pruning unless explicitly enabled above).
