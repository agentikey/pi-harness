# pi-todos

A global, persistent todo list for [pi](https://pi.dev) — the coding agent by
Earendil Works. Todos survive across sessions and projects, live in a single
local JSON file, and surface four ways: a footer status count, an interactive
full-screen modal, a quick typed command, and an LLM-callable tool.

> **Status:** ships live by default. The footer slot, `/todo` modal, `/todo`
> command, and `todo` tool are all registered on load. Nothing leaves your
> machine — the store is a plain JSON file under `~/.pi/agent/`.

## How it works

Four surfaces, one store:

```
~/.pi/agent/todos.json        ← single source of truth (atomic writes)
       │
       ├─ footer status       "todos: 3 open"  (or "todos: clear")
       ├─ /todo modal          full-screen viewer: filter, search, add,
       │                       toggle, remove, clear — all keyboard
       ├─ /todo command        /todo buy milk · /todo done 4 · /todo rm 7
       └─ todo tool            LLM-callable: add/list/toggle/remove/clear
                               (the agent uses this when you say
                                "remind me to..." or "track this")
```

The store is read fresh on every action and written with a temp-file + rename
(atomic), so a killed process won't corrupt your list. Override the file
location with `PI_TODOS_FILE=/path/to/todos.json`.

## Requirements

- **pi** (the coding agent) — get it from [pi.dev](https://pi.dev).
- A TUI session for the interactive modal. In a non-TUI (e.g. headless) session,
  `/todo` falls back to printing the list as a notification; the tool and
  typed command still work.

No external API keys. No network calls. No dependencies beyond pi's own
packages.

## Installation

```bash
mkdir -p ~/.pi/agent/extensions
cp todos.ts ~/.pi/agent/extensions/
```

Or add it via `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["~/path/to/pi-todos/todos.ts"]
}
```

Then `/reload` in pi (or start a new session).

## Configuration

One environment variable:

```bash
PI_TODOS_FILE=/path/to/todos.json   # default: ~/.pi/agent/todos.json
```

Useful for keeping a separate list per machine, or pointing at a synced folder.

## Usage

### `/todo` command (quick typed entry)

| Command | Action |
|---------|--------|
| `/todo buy milk` | Add a todo from the typed text |
| `/todo` | Open the interactive viewer |
| `/todo list` | Open the interactive viewer |
| `/todo done 4` | Toggle #4 done/open |
| `/todo rm 7` | Remove #7 |
| `/todo clear` | Clear all todos |

### `/todo` modal (interactive viewer)

| Key | Action |
|-----|--------|
| `↑` `↓` | Move selection |
| `Enter` | Toggle selected done/open |
| `x` | Remove selected |
| `c` | Clear all completed |
| `/` | Enter search (type to filter; `Enter` keeps, `Esc` clears) |
| `a` | Enter add mode (type, `Enter` adds, `Esc` cancels) |
| `Tab` / `→` | Cycle filter: open → all → done |
| `Shift+Tab` / `←` | Cycle filter backwards |
| `Esc` / `Ctrl+C` | Close modal |

### `todo` tool (LLM-callable)

The agent can call this directly. Actions: `add` (text), `list`, `toggle` (id),
`remove` (id), `clear`. Use it when you say things like "add X to my todos",
"what's on my list", or "mark #3 done" — the agent picks the action and args.

### Footer status

A compact slot in the status bar: `todos: 3 open` (or `todos: clear` when
empty). Refreshed on every session start and after every mutation.

## Storage & privacy

- **Local-first.** The entire store is a JSON file on disk. No telemetry, no
  sync, no network calls — by design, since todo lists often contain
  half-formed thoughts you wouldn't want leaving your machine.
- **Atomic writes.** Every save goes to a temp file then renames into place,
  so a crash mid-write can't truncate your list.
- **Tolerant reads.** A missing file or malformed JSON starts you off empty
  rather than throwing — the read path never clobbers.
- **Portable.** The file is plain JSON; back it up, version it, or move it
  between machines with `cp`.

## Limitations & honest caveats

- **Single global list.** There's one list per `PI_TODOS_FILE`, not per
  project. If you want project-scoped lists, point `PI_TODOS_FILE` at a
  project-local path (e.g. via a shell alias or wrapper) — the extension
  doesn't switch files automatically.
- **No due dates, priorities, or tags.** This is a quick-capture scratchpad,
  not a task manager. If you need GTD features, use a real tool and keep this
  for in-the-moment capture.
- **Modal render caching is width-keyed.** The viewer caches its rendered
  lines by terminal width; a resize invalidates correctly, but if you spot a
  stale line on an exotic resize sequence, that's where to look.
- **`session_start` is the only auto-refresh hook.** The footer count updates
  on session start and after each mutation through this extension. If you
  hand-edit `todos.json` from another process mid-session, the footer won't
  reflect it until the next mutation or restart.

## License

MIT. See the [repo LICENSE](../../LICENSE).
