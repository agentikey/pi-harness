/**
 * Global Todos
 *
 * Surfacing strategy (no always-on editor widget):
 *   - Footer status:   a compact "todos: N open" slot in the status bar.
 *   - /todo modal:      interactive full-screen overlay (filter open/all/done,
 *                       live text search, inline add, toggle, remove,
 *                       clear completed).
 *   - todo tool:        LLM-callable add/list/toggle/remove/clear.
 *   - /todo command:    quick typed entry (no LLM round-trip).
 *
 * Store: ~/.pi/agent/todos.json (survives restarts, all projects).
 *        Override with PI_TODOS_FILE=/path/to/todos.json.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface Todo {
  id: number;
  text: string;
  done: boolean;
  createdAt: number;
}

interface TodoState {
  todos: Todo[];
  nextId: number;
}

const EMPTY_STATE: TodoState = { todos: [], nextId: 1 };

type Filter = "open" | "all" | "done";
const FILTERS: Filter[] = ["open", "all", "done"];

interface TuiLike {
  requestRender: () => void;
}

// --- Store -----------------------------------------------------------------

function storePath(): string {
  return process.env.PI_TODOS_FILE || join(homedir(), ".pi", "agent", "todos.json");
}

async function loadTodos(): Promise<TodoState> {
  try {
    const raw = await readFile(storePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<TodoState>;
    const todos = Array.isArray(parsed.todos) ? parsed.todos : [];
    const nextId = Number.isFinite(parsed.nextId) && parsed.nextId! >= 1 ? parsed.nextId! : 1;
    return { todos, nextId };
  } catch {
    // Missing file or unreadable JSON -> start empty. Don't clobber on a read error.
    return { ...EMPTY_STATE };
  }
}

// Atomic write: temp file + rename. Cheap insurance against a killed process.
async function saveTodos(state: TodoState): Promise<void> {
  const file = storePath();
  await mkdir(join(file, ".."), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await rename(tmp, file);
}

// --- Status helpers --------------------------------------------------------

function openCount(state: TodoState): number {
  return state.todos.filter((t) => !t.done).length;
}

function statusText(state: TodoState): string {
  const open = openCount(state);
  return open === 0 ? "todos: clear" : `todos: ${open} open`;
}

async function refreshStatus(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) return;
  const state = await loadTodos();
  ctx.ui.setStatus("todos", statusText(state));
}

function formatList(state: TodoState): string {
  if (state.todos.length === 0) return "No todos.";
  return state.todos.map((t) => `[${t.done ? "x" : " "}] #${t.id}  ${t.text}`).join("\n");
}

// --- /todo interactive modal ----------------------------------------------

// True for printable graphic input (letters, digits, punctuation, unicode),
// excluding escape sequences and control chars (Enter, Tab, Backspace, Esc).
function isPrintable(data: string): boolean {
  if (!data || data[0] === "\x1b") return false;
  const cp = data.codePointAt(0)!;
  return cp >= 0x20 && cp !== 0x7f;
}

// Drop the last Unicode code point from a string (safe backspace).
function dropLast(s: string): string {
  const arr = Array.from(s);
  arr.pop();
  return arr.join("");
}

class TodoModal {
  private state: TodoState;
  private theme: Theme;
  private tui: TuiLike;
  private ctx: ExtensionContext;
  private onClose: () => void;

  private filter: Filter = "open";
  private sel = 0;
  private mode: null | "search" | "add" = null;
  private query = "";
  private addBuf = "";
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    state: TodoState,
    theme: Theme,
    tui: TuiLike,
    ctx: ExtensionContext,
    onClose: () => void,
  ) {
    this.state = state;
    this.theme = theme;
    this.tui = tui;
    this.ctx = ctx;
    this.onClose = onClose;
    this.clampSel();
  }

  private visible(): Todo[] {
    const q = this.query.trim().toLowerCase();
    return this.state.todos.filter((t) => {
      if (this.filter === "open" ? t.done : this.filter === "done" ? !t.done : false) return false;
      if (q && !t.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  private clampSel(): void {
    const n = this.visible().length;
    if (n === 0) this.sel = 0;
    else if (this.sel >= n) this.sel = n - 1;
    else if (this.sel < 0) this.sel = 0;
  }

  private invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private refresh(): void {
    this.invalidate();
    this.tui.requestRender();
  }

  // Persist (fire-and-forget), sync footer, clamp selection, re-render.
  private async commit(): Promise<void> {
    void saveTodos(this.state);
    this.clampSel();
    if (this.ctx.hasUI) {
      this.ctx.ui.setStatus("todos", statusText(this.state));
    }
    this.refresh();
  }

  private submitAdd(): void {
    const text = this.addBuf.trim();
    this.addBuf = "";
    this.mode = null;
    if (!text) return;
    this.state.todos.push({ id: this.state.nextId, text, done: false, createdAt: Date.now() });
    this.state.nextId += 1;
    // Reveal the new item: jump to open filter, clear any search.
    this.filter = "open";
    this.query = "";
    void this.commit();
  }

  private clearCompleted(): void {
    this.state.todos = this.state.todos.filter((t) => !t.done);
    void this.commit();
  }

  handleInput(data: string): void {
    // --- Text input modes (search / add) take over the keyboard ---
    if (this.mode !== null) {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        if (this.mode === "search") this.query = ""; // Esc clears the filter
        this.mode = null;
        this.refresh();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        if (this.mode === "add") this.submitAdd();
        else this.mode = null; // search: keep query, exit input mode
        this.refresh();
        return;
      }
      if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
        if (this.mode === "search") this.query = dropLast(this.query);
        else this.addBuf = dropLast(this.addBuf);
        this.clampSel();
        this.refresh();
        return;
      }
      if (isPrintable(data)) {
        if (this.mode === "search") this.query += data;
        else this.addBuf += data;
        this.clampSel();
        this.refresh();
        return;
      }
      return; // ignore other keys while typing
    }

    // --- Browse mode ---
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.onClose();
      return;
    }

    // Enter text modes
    if (data === "/" || data === "?") {
      this.mode = "search";
      this.refresh();
      return;
    }
    if (data === "a" || data === "A") {
      this.mode = "add";
      this.addBuf = "";
      this.refresh();
      return;
    }

    // Clear completed (targets done items regardless of active filter)
    if (data === "c" || data === "C") {
      this.clearCompleted();
      return;
    }

    // Filter cycling: Tab / →  and  Shift+Tab / ←
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.filter = FILTERS[(FILTERS.indexOf(this.filter) + 1) % FILTERS.length];
      this.sel = 0;
      this.refresh();
      return;
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.filter = FILTERS[(FILTERS.indexOf(this.filter) + FILTERS.length - 1) % FILTERS.length];
      this.sel = 0;
      this.refresh();
      return;
    }

    const view = this.visible();

    // Selection
    if (matchesKey(data, Key.up)) {
      this.sel = Math.max(0, this.sel - 1);
      this.refresh();
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.sel = Math.min(view.length - 1, this.sel + 1);
      this.refresh();
      return;
    }

    // Toggle
    if (matchesKey(data, Key.enter)) {
      const t = view[this.sel];
      if (t) {
        t.done = !t.done;
        void this.commit();
      }
      return;
    }

    // Remove
    if (data === "x" || data === "X") {
      const t = view[this.sel];
      if (t) {
        const idx = this.state.todos.indexOf(t);
        if (idx !== -1) this.state.todos.splice(idx, 1);
        void this.commit();
      }
      return;
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const th = this.theme;
    const w = Math.max(1, width);
    const lines: string[] = [];
    const rule = th.fg("borderMuted", "─".repeat(w));

    const open = openCount(this.state);
    const done = this.state.todos.length - open;

    lines.push("");
    lines.push(truncateToWidth(` ${th.fg("accent", th.bold("Todos"))}   ${th.fg("muted", `${open} open, ${done} done`)}`, w));
    lines.push(rule);

    // Filter bar
    const filterParts = FILTERS.map((f) => {
      const label = f === "open" ? "open" : f === "all" ? "all" : "done";
      return f === this.filter
        ? th.bg("selectedBg", th.fg("text", ` ${label} `))
        : th.fg("dim", ` ${label} `);
    });
    lines.push(truncateToWidth(` Filters: ${filterParts.join(" ")}   ${th.fg("dim", "Tab/←→")}`, w));
    if (this.query.trim()) {
      lines.push(truncateToWidth(`   ${th.fg("dim", "filter:")} ${th.fg("muted", this.query)}`, w));
    }
    lines.push(rule);

    // Input line for search / add modes
    if (this.mode === "search") {
      lines.push(truncateToWidth(` ${th.fg("accent", "Search:")} ${this.query}${th.fg("accent", "▏")}`, w));
      lines.push(rule);
    } else if (this.mode === "add") {
      lines.push(truncateToWidth(` ${th.fg("accent", "Add:")} ${this.addBuf}${th.fg("accent", "▏")}`, w));
      lines.push(rule);
    }

    const view = this.visible();
    if (view.length === 0) {
      const msg =
        this.filter === "open"
          ? "No open todos. 🎉"
          : this.filter === "done"
            ? "No completed todos."
            : "No todos.";
      lines.push(truncateToWidth(`  ${th.fg("dim", msg)}`, w));
    } else {
      for (let i = 0; i < view.length; i++) {
        const t = view[i];
        const selected = i === this.sel;
        const prefix = selected ? th.fg("accent", "> ") : "  ";
        const check = t.done ? th.fg("success", "✓") : th.fg("dim", "○");
        const id = th.fg("accent", `#${t.id}`);
        const text = t.done ? th.fg("dim", t.text) : th.fg("text", t.text);
        lines.push(truncateToWidth(` ${prefix}${check} ${id} ${text}`, w));
      }
    }

    lines.push(rule);
    const help =
      this.mode === "search"
        ? "type to filter · Enter keep · Esc clear"
        : this.mode === "add"
          ? "type todo · Enter add · Esc cancel"
          : "↑↓ move · Enter toggle · x rm · c clear-done · / find · a add · Tab filter · Esc close";
    lines.push(truncateToWidth(` ${th.fg("dim", help)}`, w));
    lines.push("");

    this.cachedWidth = w;
    this.cachedLines = lines;
    return lines;
  }
}

async function openTodoModal(ctx: ExtensionContext): Promise<void> {
  if (ctx.mode !== "tui") {
    // Non-interactive fallback: print the list as a notification.
    const state = await loadTodos();
    ctx.ui.notify(formatList(state), "info");
    return;
  }
  const state = await loadTodos();
  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    return new TodoModal(state, theme, tui, ctx, () => done());
  });
  await refreshStatus(ctx);
}

// --- Extension -------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // Keep the footer status slot in sync on every session lifecycle event.
  pi.on("session_start", async (_event, ctx) => {
    await refreshStatus(ctx);
  });

  // LLM-callable tool
  pi.registerTool({
    name: "todo",
    label: "Todo",
    description:
      "Manage your global todo/note list (persists across sessions and projects). Actions: add (text), list, toggle (id), remove (id), clear.",
    promptSnippet: "Add, list, complete, or remove items in your global todo list",
    promptGuidelines: [
      "Use todo when the user mentions a task to track, a reminder, or a quick note to capture.",
    ],
    parameters: Type.Object({
      action: StringEnum(["add", "list", "toggle", "remove", "clear"] as const),
      text: Type.Optional(Type.String({ description: "Todo text (required for add)" })),
      id: Type.Optional(Type.Number({ description: "Todo id (for toggle / remove)" })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const state = await loadTodos();

      switch (params.action) {
        case "list":
          return {
            content: [{ type: "text", text: formatList(state) }],
            details: { action: "list", todos: state.todos },
          };

        case "add": {
          if (!params.text?.trim()) {
            throw new Error("todo add requires `text`");
          }
          const todo: Todo = {
            id: state.nextId,
            text: params.text.trim(),
            done: false,
            createdAt: Date.now(),
          };
          state.todos.push(todo);
          state.nextId += 1;
          await saveTodos(state);
          await refreshStatus(ctx);
          return {
            content: [{ type: "text", text: `Added todo #${todo.id}: ${todo.text}` }],
            details: { action: "add", todos: state.todos },
          };
        }

        case "toggle": {
          const todo = state.todos.find((t) => t.id === params.id);
          if (!todo) throw new Error(`todo #${params.id} not found`);
          todo.done = !todo.done;
          await saveTodos(state);
          await refreshStatus(ctx);
          return {
            content: [{ type: "text", text: `Todo #${todo.id} marked ${todo.done ? "done" : "open"}.` }],
            details: { action: "toggle", todos: state.todos },
          };
        }

        case "remove": {
          const idx = state.todos.findIndex((t) => t.id === params.id);
          if (idx === -1) throw new Error(`todo #${params.id} not found`);
          const [removed] = state.todos.splice(idx, 1);
          await saveTodos(state);
          await refreshStatus(ctx);
          return {
            content: [{ type: "text", text: `Removed todo #${removed.id}: ${removed.text}` }],
            details: { action: "remove", todos: state.todos },
          };
        }

        case "clear": {
          const count = state.todos.length;
          await saveTodos({ todos: [], nextId: 1 });
          await refreshStatus(ctx);
          return {
            content: [{ type: "text", text: `Cleared ${count} todo(s).` }],
            details: { action: "clear", todos: [] },
          };
        }

        default:
          throw new Error(`unknown action: ${params.action}`);
      }
    },
  });

  // Quick typed entry + interactive viewer
  pi.registerCommand("todo", {
    description:
      "Global todos: /todo <text> | list | done <id> | rm <id> | clear  (bare /todo opens the viewer)",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0]?.toLowerCase();

      // Bare /todo or /todo list -> open the interactive viewer
      if (parts.length === 0 || (sub === "list" && parts.length === 1)) {
        await openTodoModal(ctx);
        return;
      }

      const state = await loadTodos();

      // /todo clear
      if (sub === "clear" && parts.length === 1) {
        const count = state.todos.length;
        await saveTodos({ todos: [], nextId: 1 });
        await refreshStatus(ctx);
        ctx.ui.notify(`Cleared ${count} todo(s).`, "info");
        return;
      }

      // /todo done <id> | rm <id> | remove <id>
      if (sub === "done" || sub === "rm" || sub === "remove") {
        const id = Number(parts[1]);
        if (!Number.isFinite(id)) {
          ctx.ui.notify(`Usage: /todo ${sub} <id>`, "error");
          return;
        }
        if (sub === "done") {
          const todo = state.todos.find((t) => t.id === id);
          if (!todo) {
            ctx.ui.notify(`Todo #${id} not found`, "error");
            return;
          }
          todo.done = !todo.done;
          await saveTodos(state);
          await refreshStatus(ctx);
          ctx.ui.notify(`#${id} marked ${todo.done ? "done" : "open"}.`, "info");
        } else {
          const idx = state.todos.findIndex((t) => t.id === id);
          if (idx === -1) {
            ctx.ui.notify(`Todo #${id} not found`, "error");
            return;
          }
          state.todos.splice(idx, 1);
          await saveTodos(state);
          await refreshStatus(ctx);
          ctx.ui.notify(`Removed #${id}.`, "info");
        }
        return;
      }

      // Otherwise: the whole input is a new todo's text
      const text = args.trim();
      const todo: Todo = { id: state.nextId, text, done: false, createdAt: Date.now() };
      state.todos.push(todo);
      state.nextId += 1;
      await saveTodos(state);
      await refreshStatus(ctx);
      ctx.ui.notify(`Added #${todo.id}: ${text}`, "info");
    },
  });
}
