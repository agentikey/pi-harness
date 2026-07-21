# pi-harness

A collection of extensions for [pi](https://pi.dev), the coding agent by
Earendil Works. Each extension lives under `extensions/<name>/` with its own
README and is installable independently.

## Extensions

| Extension | What it does |
|-----------|--------------|
| [pi-auto-effort](extensions/pi-auto-effort/) | Classifies each prompt with a fast no-thinking model and sets the main model's thinking effort automatically — `off` / `medium` / `high`. Avoids burning reasoning tokens on trivial prompts and escalates deep work to high. |
| [pi-todos](extensions/pi-todos/) | A global, persistent todo list for pi — footer status count, interactive `/todo` modal, quick `/todo` command, and an LLM-callable `todo` tool. Local-first JSON store, no network. |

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
