# pi-auto-effort-hermes

Hermes Agent port of the [pi-auto-effort](../pi-auto-effort/) extension.
Automatically set Hermes' reasoning effort per prompt using a fast,
no-thinking classifier model. Trivial prompts (`list files`, `grep`,
`install`) run at `none` (no reasoning tokens); deep work (`draft a
strategy memo`, `review our backend`, `architect a rate limiter`)
escalates to `high`. You stop manually flipping effort levels and stop
paying for reasoning on prompts that didn't need it.

> **Status:** ports the frozen v2 classification rules from the Pi
> extension. Same classifier model (`z-ai/glm-4.7-flash`), same system
> prompt, same fallback behavior. Verified 6/6 on a synthetic test set
> (~600ms median, ~$0.00006 per call). Ships **live** by default.

## How it works

```
YOU TYPE A PROMPT
       │
       ▼
Hermes fires pre_llm_call hook
       │
       ▼
PLUGIN calls z-ai/glm-4.7-flash  (effort: none — no thinking)
  • system prompt = classification rules (see system-prompt.md)
  • user   = your prompt verbatim
  • max_tokens = 1024
       │
       ▼
Flash returns ONE word:  none | medium | high
  (parse fail / timeout → fallback to medium)
       │
       ▼
PLUGIN stashes the level in thread-safe state
       │
       ▼
Hermes fires llm_request middleware
       │
       ▼
PLUGIN rewrites extra_body.reasoning.effort in the API payload
  + /effort command shows:  last: "your prompt…" → high (560ms)
       │
       ▼
Hermes sends the REAL request to your main model at the chosen effort
```

### Pi vs Hermes: mechanism mapping

The classification logic is identical. The integration points differ
because the two agents have different extension APIs:

| Pi | Hermes |
|---|---|
| `before_agent_start` event | `pre_llm_call` hook (fires once per turn with `user_message`) |
| `pi.setThinkingLevel(level)` | `llm_request` middleware (rewrites `extra_body.reasoning` in the API kwargs) |
| `/effort` command via `pi.registerCommand()` | `/effort` command via `ctx.register_command()` |
| `~/.pi/agent/auth.json` → `openrouter.key` | `OPENROUTER_API_KEY` env var |
| `off / medium / high` | `none / medium / high` (Hermes uses `none` for disabled reasoning) |
| `pi.setThinkingLevel()` sets a session-level toggle | Middleware rewrites the per-request payload (one classification = one API call) |

The key architectural difference: Pi's `setThinkingLevel()` is a sticky
session-level setting that persists across tool-loop iterations within a
turn. Hermes' middleware is per-request: the classification applies to
the first API call of a turn, and subsequent tool-loop calls fall back
to the config default (`agent.reasoning_effort`). This is deliberate:
tool-loop follow-ups are typically mechanical (run this command, read
that file) and don't need the same effort as the initial reasoning.

### Why the classifier runs at *no thinking*

Same rationale as the Pi extension: the system-prompt rules carry the
reasoning. Turning thinking on for the classifier was tested on Pi and
made it worse: 62-77% accuracy (vs 88% at none) with 12-46s latency and
frequent self-sabotage. The rules do the thinking; Flash applies them.

### Why the labels are `none | medium | high`

They match Hermes' `parse_reasoning_effort` vocabulary. In Hermes,
`none` maps to `{"enabled": False}` (reasoning disabled), while
`medium` and `high` map to `{"enabled": True, "effort": "<level>"}`.
The classifier outputs only these three; the full range
(`minimal`, `low`, `xhigh`, `max`, `ultra`) is reachable via the
manual `/effort` pin.

## Requirements

- **Hermes Agent** by Nous Research. Install:
  ```bash
  curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
  ```
- An **OpenRouter** API key with access to `z-ai/glm-4.7-flash`
  (~$0.06/$0.40 per 1M tokens). The plugin reads the key from the
  `OPENROUTER_API_KEY` environment variable, which Hermes already uses
  for its own LLM calls. If you use OpenRouter as your Hermes provider,
  there's nothing extra to configure.
- A reasoning-capable main model (e.g. `z-ai/glm-5.2`) for the effort
  levels to mean anything. The classifier sets `none | medium | high`;
  `xhigh`/`max`/`ultra` are reachable only via the manual `/effort` pin.

## Installation

```bash
# Create the plugins directory if it doesn't exist
mkdir -p ~/.hermes/plugins

# Copy the plugin folder
cp -r extensions/pi-auto-effort-hermes ~/.hermes/plugins/auto-effort
```

Then enable it:

```bash
hermes plugins enable auto-effort
```

Start a new session (`/new`) or restart Hermes. The plugin takes effect
on the next session.

## Configuration

All config is at the top of `__init__.py`:

```python
MODEL = "z-ai/glm-4.7-flash"
MAX_TOKENS = 1024
TIMEOUT_MS = 8000          # fail fast → fallback to medium
FALLBACK = "medium"        # safe middle on any error
ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
```

Unlike the Pi extension, there is no dry-run toggle. The plugin is
always live when enabled. If the classifier fails (timeout, parse error,
missing API key), it falls back to `medium` silently and the main model
runs at the config default. Use `/effort` to check status and tally.

## Usage

### Commands

| Command | Action |
|---------|--------|
| `/effort auto` | Classifier on (default) |
| `/effort none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra` | Sticky manual pin — every prompt runs at this level, **classifier skipped** (no latency/cost) |
| `/effort` | Show current mode, last classification, tally |

The manual pin is per-process: it persists across turns within a session
but resets to `auto` on `/new` or restart. Use it for focused work
where you know the effort you want, e.g. pin `xhigh` for an
architecture session.

### Precedence

```
manual pin  >  classifier  >  config default (agent.reasoning_effort)
```

### No hotkeys

Unlike the Pi extension, there are no override hotkeys
(`Ctrl+Shift+E` / `Ctrl+Shift+Enter`). Hermes' plugin API does not
expose keyboard shortcuts. Use `/effort <level>` to pin a level, then
`/effort auto` to return to classification.

### Status

Run `/effort` to see:

```
[auto-effort] mode: auto
last: "design the architecture for a distributed rate…" → high (760ms)
tally: none=2 med=1 high=3 err=0
```

## Validation

The classification rules are the same frozen v2 rules from the Pi
extension, with `off` renamed to `none` to match Hermes' vocabulary.
Validated on a 6-case synthetic set:

| Prompt | Expected | Got | ms |
|--------|----------|-----|----|
| list files in the current directory | none | none | 693 |
| run npm install | none | none | 561 |
| explain what a closure is in JavaScript | medium | medium | 984 |
| summarize this article and compare it to the other one | medium | medium | 544 |
| design the architecture for a distributed rate limiter | high | high | 760 |
| draft a postmortem for the production incident | high | high | 533 |

The original Pi extension was validated on a 100-case set at 88%
accuracy. See [../pi-auto-effort/test/](../pi-auto-effort/test/) for
that harness and prompt set.

## Differences from the Pi extension

- **No dry-run mode.** The plugin is always live when enabled. The
  fallback to `medium` on any error serves the same safety function.
- **No hotkeys.** Hermes' plugin API does not expose keyboard shortcuts.
  Use `/effort <level>` instead.
- **No `/effort-stats` command.** `/effort` with no args shows the same
  information (mode, last classification, tally).
- **No session persistence.** The manual pin resets to `auto` on new
  session. The Pi extension persists the pin across `/resume` via the
  session log; Hermes' plugin API does not have an equivalent hook.
- **Per-request, not per-session.** Pi's `setThinkingLevel()` is a
  sticky session-level toggle. Hermes' middleware rewrites the
  per-request payload, so the classification applies to the first API
  call of a turn only. Tool-loop follow-ups use the config default.
- **Standard library only.** Uses `urllib.request` instead of `fetch`.
  No external dependencies beyond Hermes itself.
- **Thread-safe state.** Uses a `threading.Lock` to protect the
  classification state, since Hermes may call hooks and middleware from
  different threads.
- **Core fix required.** The TUI gateway (desktop app / dashboard) had a
  hardcoded redirect: `/effort` returned "Use /reasoning" before the
  plugin could fire. Fixed by moving plugin command dispatch above the
  live-direct redirect layer in `tui_gateway/server.py` (commit
  `0fe3dfa00` on the Hermes repo). The CLI was unaffected — it already
  checked plugin commands before built-in prefix matching.

## Tuning the rules

The classification rules are the system prompt inlined in `__init__.py`
(kept in sync with [`system-prompt.md`](system-prompt.md), the source of
truth). To tune:

1. Edit `system-prompt.md`.
2. Copy the new rules into the `SYSTEM_PROMPT` constant in `__init__.py`.
3. Re-run the [Pi test harness](../pi-auto-effort/test/) (the rules are
   compatible, just rename `none` back to `off` for the Pi harness).
4. Add your own misjudged prompts to `prompts-100.json` as new test cases.

## License

MIT. See the [repo LICENSE](../../LICENSE).
