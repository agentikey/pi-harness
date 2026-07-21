# pi-auto-effort

Automatically set pi's thinking effort per prompt using a fast, no-thinking
classifier model. Trivial prompts (`list files`, `grep`, `install`) run at
`off` (no reasoning tokens); deep work (`draft a strategy memo`, `review our
backend`, `architect a rate limiter`) escalates to `high`. You stop manually
flipping effort levels and stop paying for reasoning on prompts that didn't
need it.

> **Status:** validated at 88% accuracy on a 100-case synthetic set, ~450ms
> median latency, ~$0.00006 per classification. Ships **live** by default —
> it sets the thinking level on every prompt. Set `APPLY = false` in the file
> (or run without `--apply-effort`) to validate in dry-run first.

## How it works

```
YOU TYPE A PROMPT
       │
       ▼
pi fires before_agent_start
       │
       ▼
EXTENSION calls z-ai/glm-4.7-flash  (effort: none — no thinking)
  • system prompt = classification rules (see system-prompt.md)
  • user   = your prompt verbatim
  • max_tokens = 1024
       │
       ▼
Flash returns ONE word:  off | medium | high
  (parse fail / timeout → fallback to medium)
       │
       ▼
EXTENSION calls pi.setThinkingLevel(level)
  + status line shows:  effort:high 450ms
       │
       ▼
pi sends the REAL request to your main model at the chosen effort
```

### Why the classifier runs at *no thinking*

Classification looks like a reasoning task, but for this model the
**system-prompt rules carry the reasoning** — they spell out object-over-verb,
comprehension-raises-the-floor, keyword immunity, etc. Turning thinking *on*
for the classifier was tested and made it worse: 62–77% accuracy (vs 88% at
none) with 12–46s latency and frequent self-sabotage (reasoning tokens exhausted
the output budget before the one-word answer landed, or the model tied itself
in knots about whether the prompt was an instruction *to it*). The rules do the
thinking; Flash applies them. See [`test/`](test/) for the harness that
produced these numbers.

### Why the labels are `off | medium | high`

They match pi's thinking-level vocabulary directly, so the classifier's output
is passed straight to `pi.setThinkingLevel()` with no translation layer.

## Requirements

- **pi** (the coding agent) — get it from [pi.dev](https://pi.dev).
- An **OpenRouter** API key with access to `z-ai/glm-4.7-flash` (~$0.06/$0.40
  per 1M tokens). The extension reads the key from pi's standard auth file at
  `~/.pi/agent/auth.json` under `openrouter.key` — so if you already use
  OpenRouter as a pi provider, there's nothing extra to configure.
- A reasoning-capable main model (e.g. `z-ai/glm-5.2`) for the effort levels to
  mean anything. The classifier sets `off | medium | high`; `xhigh`/`max` are
  reachable only via the manual `/effort` pin (see below).

## Installation

```bash
mkdir -p ~/.pi/agent/extensions
cp auto-effort.ts ~/.pi/agent/extensions/
```

Or add it via `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["~/path/to/pi-auto-effort/auto-effort.ts"]
}
```

Then `/reload` in pi (or start a new session).

## Configuration

All config is at the top of `auto-effort.ts`:

```ts
const MODEL = "z-ai/glm-4.7-flash";
const EFFORT = "none";            // classifier's own thinking — keep "none"
const MAX_TOKENS = 1024;
const TIMEOUT_MS = 8000;          // fail fast → fallback to medium
const FALLBACK = "medium";        // safe middle on any error
const APPLY = false;              // false = dry-run, true = live
```

**Dry-run vs live:**
- `APPLY = true` (default): classifies and applies the level via `pi.setThinkingLevel()`.
- `APPLY = false`: classifies, shows the decision in the status line and a
  toast, but does **not** change your thinking level. Your
  `defaultThinkingLevel` stays in effect. Use this to validate the classifier
  against your real prompts before trusting it.
- You can also toggle without editing the file: `pi --apply-effort` forces
  live; there's no flag to force dry-run, so flip the const for that.

## Usage

### Commands

| Command | Action |
|---------|--------|
| `/effort auto` | Classifier on (default) |
| `/effort off\|medium\|high\|xhigh\|max` | Sticky manual pin — every prompt runs at this level, **classifier skipped** (no latency/cost) |
| `/effort` | Show current mode, last classification, tally |
| `/effort-stats` | Show running tally and last classification |

The manual pin **survives `/resume`** (persisted per-session in the session
log) and **clears on `/new`** (fresh session starts at auto). This is for
focused work where you know the effort you want — e.g. pin `xhigh` for an
architecture session.

### Hotkeys (auto-mode only)

| Hotkey | Action |
|--------|--------|
| `Ctrl+Shift+E` | Cycle a one-shot override: `off → medium → high → off` (does NOT re-send) |
| `Ctrl+Shift+Enter` | Re-send your last prompt at the queued override level |

Use these when the classifier misreads — e.g. it said `medium` on a deep task.
Press `E` to cycle to the level you want, then `Enter` (Ctrl+Shift+Enter) to
re-send. The override is one-shot: it applies to the re-sent prompt only, then
the next prompt goes back to automatic.

While a manual pin is active, both hotkeys are inert and notify you to use
`/effort` instead.

> **Note for macOS / Ghostty users:** the re-send key is `Ctrl+Shift+Enter`,
> not `Ctrl+Shift+R` — the latter did not reliably reach the handler on macOS.

### Precedence

```
manual pin  >  one-shot override  >  classifier  >  defaultThinkingLevel
```

### Status line

- Auto (classifier): `effort:high 450ms`
- Manual pin: `effort:xhigh 📌`
- One-shot queued: `⚡override: high (Ctrl+Shift+Enter to re-send)`
- Error/timeout: `effort:medium ⚠` (fell back to safe middle)

## Validation

See [`test/`](test/) for a runnable harness and the 100-case prompt set.
Results on the frozen v2 rules (`effort: none`):

| Metric | Value |
|--------|-------|
| Accuracy | 88 / 100 (88%) |
| `off` recall | 26 / 31 |
| `medium` recall | 33 / 35 |
| `high` recall | 29 / 34 |
| Median latency | ~450ms |
| Cost per call | ~$0.00006 |
| `high → off` failures (the bad case) | **0 / 100** |

The safety-critical result: the classifier **never** sent a deep task to
no-thinking in 100 cases. The main weakness is the reverse bias — open-ended
audit/critique/strategy prompts sometimes get read as bounded (`high → medium`,
5/100). That's recoverable via the override or pin.

## Limitations & honest caveats

- **Synthetic accuracy ≠ your accuracy.** The 88% is on a test set, not your
  real prompts. Run it in dry-run against your own work for a session or two
  before going live. Misjudged prompts are the best test cases for tuning.
- **Current-message only.** The classifier sees only the latest prompt, not
  conversation history. "Now do the same for the claims section" can't be
  assessed without the prior turn — it falls to `medium`. Feeding history was
  deliberately avoided (cost/complexity); revisit if you see it misfiring on
  follow-ups.
- **High-tier under-rating** is the most likely real-world failure. Watch the
  status line; use `/effort high` or the override hotkeys to recover.
- **`session_start` pin restore** mirrors pi's shipped `preset.ts` pattern but
  isn't end-to-end tested across all session lifecycle paths. If `/resume`
  doesn't restore your pin, that's the first thing to check.
- **Cost/latency tax on every request.** ~450ms is added to *every* prompt
  before the real model starts, including trivial ones where you save the
  least. Acceptable for most workflows; if it bothers you, pin a level with
  `/effort` (which skips the classifier entirely).

## Tuning the rules

The classification rules are the system prompt inlined in `auto-effort.ts`
(kept in sync with [`system-prompt.md`](system-prompt.md), the source of truth).
To tune:

1. Edit `system-prompt.md`.
2. Copy the new rules into the `SYSTEM_PROMPT` const in `auto-effort.ts`.
3. Re-run `python3 test/classify.py none 1024 prompts-100.json` to re-validate.
4. Add your own misjudged prompts to `prompts-100.json` as new test cases.

Beware overfitting — each rule fix tends to fix N cases and break M others.
Stop tuning when accuracy oscillates rather than climbs.

## License

MIT. See the [repo LICENSE](../../LICENSE).
