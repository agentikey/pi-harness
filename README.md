# pi-harness

A collection of extensions for [pi](https://pi.dev), the coding agent by
Earendil Works, and [Hermes Agent](https://hermes-agent.nousresearch.com)
by Nous Research. Each extension lives under `extensions/<name>/` with its
own README and is installable independently.

## Extensions

| Extension | What it does |
|-----------|--------------|
| [pi-auto-effort](extensions/pi-auto-effort/) | Classifies each prompt with a fast no-thinking model and sets the main model's thinking effort automatically — `off` / `medium` / `high`. Avoids burning reasoning tokens on trivial prompts and escalates deep work to high. |
| [pi-auto-effort-hermes](extensions/pi-auto-effort-hermes/) | Hermes Agent port of pi-auto-effort. Same classifier, same rules, same flash model. Uses Hermes' `pre_llm_call` hook + `llm_request` middleware to set `reasoning_effort` per turn. |
| [pi-todos](extensions/pi-todos/) | A global, persistent todo list for pi — footer status count, interactive `/todo` modal, quick `/todo` command, and an LLM-callable `todo` tool. Local-first JSON store, no network. |
| [pi-cost](extensions/pi-cost/) | Live per-session cost in the footer — pi's estimate plus OpenRouter's *actual* charge and cache savings, reconciled in the background. Includes a `reconcile.mjs` CLI for historical estimate-vs-actual by provider / model / day. |

## Installing an extension

pi auto-discovers extensions in `~/.pi/agent/extensions/*.ts`. To install one
from this repo:

```bash
# Clone anywhere
git clone https://github.com/agentikey/pi-harness.git

# Symlink or copy the extension into pi's global extensions dir
mkdir -p ~/.pi/agent/extensions
cp pi-harness/extensions/pi-auto-effort/auto-effort.ts ~/.pi/agent/extensions/
cp pi-harness/extensions/pi-todos/todos.ts          ~/.pi/agent/extensions/

# Or add it via settings.json:
#   "extensions": ["~/path/to/pi-harness/extensions/pi-auto-effort/auto-effort.ts"]
```

Then `/reload` inside pi, or start a new session. See each extension's README
for requirements and configuration.

## License

MIT. See [LICENSE](LICENSE).
