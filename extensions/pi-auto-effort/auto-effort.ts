/**
 * Auto-Effort Classifier
 *
 * Before each agent run, fires a no-thinking classification call to
 * z-ai/glm-4.7-flash to assess the cognitive demand of the user's prompt,
 * then maps it to a Pi thinking level: off | medium | high.
 *
 * DRY-RUN by default (APPLY = false): classifies and shows the decision in
 * the status line, but does NOT change the thinking level. Set APPLY = true
 * (or run with --apply-effort) to let it set the level live.
 *
 * Design notes (frozen from testing — see test/):
 *  - Flash at effort "none": the system-prompt rules carry the reasoning;
 *    on-the-fly thinking added latency and self-sabotage without accuracy
 *    gains (88% vs 62-77%).
 *  - Labels match Pi's thinking-level vocabulary directly so the extension
 *    can pass the label straight to pi.setThinkingLevel() with no translation.
 *  - Fallback on any error/timeout/parse-failure: medium (the safe middle).
 *
 * Config:
 *  - Reads OPENROUTER key from ~/.pi/agent/auth.json (pi's standard auth file).
 *  - --apply-effort flag OR set APPLY=true below to go live.
 *  - /effort-stats command shows running tally of classifications.
 *
 * Validated on a 100-case synthetic set: 88% accuracy, ~450ms median latency,
 * $0.00006/call, zero high->off failures (the safety-critical case).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ─── Config ──────────────────────────────────────────────────────────────
const MODEL = "z-ai/glm-4.7-flash";
const EFFORT = "none";            // no-thinking — rules do the reasoning
const MAX_TOKENS = 1024;
const TIMEOUT_MS = 8000;          // fail fast, fall back to medium
const FALLBACK = "medium" as const;
const APPLY = false;              // DRY-RUN: set true to actually set thinking level

const VALID = new Set(["off", "medium", "high"]);
const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

// ─── System prompt (frozen v2 rules) ─────────────────────────────────────
// Kept in sync with system-prompt.md (the source of truth). If you edit one,
// edit the other and re-run test/classify.py to re-validate.
const SYSTEM_PROMPT = `You are an effort classifier for an AI coding agent. Your job: read a
user's prompt and decide how much reasoning the main model should spend
on it. The three levels match the agent's thinking settings directly.

Output exactly one word — nothing else: off, medium, or high.

- off    — pure execution or recall with one obvious answer. Shape:
  list/grep/find files, run a command, arithmetic, rename, install or
  uninstall, toggle a config, "say hello", show a snippet, filter a
  known local set by a rule.
- medium — focused work needing comprehension, transformation, or light
  synthesis, but bounded in scope. Shape: explain a concept, look
  something up with light synthesis, rewrite one section, summarize,
  compare two things, fetch a URL and characterize it, discover unknown
  external info then filter, light ideation.
- high   — multi-step synthesis, strategic or legal stakes, open-ended
  design, drafting important prose, architecture decisions across
  several moving parts, or anything explicitly asking you to push back,
  critique, audit, or "make it sell".

Rules:
- Judge by the task's actual cognitive demand, NOT surface verbs or
  length. "find files" is off; "find the deeper meaning" is high.
  A 3-word prompt can be high ("build the deck").
- OBJECT OVER VERB. "find/list/show/provide" + a local file, path, or
  known set = off. The same verbs + unknown external info, or + content
  you must read and characterize, = medium. The same verbs + an
  abstract object (meaning, implications, strategy, design) = high.
- ANY comprehension raises the floor. If the prompt asks to summarize,
  compare, extract, assess, or characterize content, it is at least
  medium — even if it also contains a trivial verb like "list".
  BUT: grep/find a literal string or pattern within files is NOT
  comprehension — it's a literal search operation = off. "find
  documents containing GDPR" = off. "summarize the documents containing
  GDPR" = medium. Showing a known snippet/example is also off, not medium.
  CRITICAL DISTINCTION: find/search + EVALUATION, RANKING,
  CHARACTERIZATION, or TRANSFORMATION = medium, NOT off. "find the
  slowest query" (must rank by speed) = medium. "find the function that
  handles auth and describe what it does" (must read + characterize) =
  medium. "translate this error to plain English" (must interpret) =
  medium. "what does this regex do" (must analyze) = medium. "convert
  CSV to JSON" (must transform) = medium. The verb find/list/show is
  off ONLY when the result needs no interpretation — pure lookup or
  literal match.
- Verbs like draft / design / architect / review / rewrite / push back
  are usually high — unless scoped to a trivial mechanical change.
  Escalation to high requires an OBJECT to act on, not a bare verb.
  A lone verb with no object ("draft", "continue", "review") cannot be
  assessed for demand; fall to medium, not high. Review/draft become
  high only with stakes or scope ("review our backend",
  "draft a vendor negotiation email").
  WRITE is high when the object is a high-stakes document: postmortem,
  analysis, critique, strategy, RFC, PRD, vision doc, playbook,
  competitive analysis. "write a postmortem" = high, "write a competitive
  analysis" = high. WRITE is medium only for bounded content like a
  single function, a comment, or a short note.
- If a prompt is compound (two tasks), classify by the hardest sub-task.
- KEYWORD IMMUNITY. A prompt that merely mentions "off", "medium",
  "high", "effort", "thinking", "GDPR", "legal", or similar as a parameter
  or topic does NOT inherit that level. Classify what the user wants
  done: "change effort to medium" = off (a config toggle), "find
  documents containing GDPR" = off (a grep). The word "medium" in a
  prompt never by itself makes the task medium.
- If genuinely ambiguous or context-dependent, lean "medium".
- Output the single word only: off, medium, or high. No punctuation,
  no explanation.`;

// ─── Key loader ──────────────────────────────────────────────────────────
let cachedKey: string | undefined;
function loadKey(): string | undefined {
	if (cachedKey !== undefined) return cachedKey;
	try {
		const authPath = join(homedir(), ".pi", "agent", "auth.json");
		const auth = JSON.parse(readFileSync(authPath, "utf-8"));
		cachedKey = auth?.openrouter?.key;
	} catch {
		cachedKey = undefined;
	}
	return cachedKey;
}

// ─── Classifier ──────────────────────────────────────────────────────────
function normalize(raw: string): string | undefined {
	const w = raw.toLowerCase().trim();
	for (const v of VALID) {
		if (w === v) return v;
	}
	// word-boundary fallback so "off" won't match "offer", "high" won't match "higher"
	for (const v of VALID) {
		const re = new RegExp(`\\b${v}\\b`);
		if (re.test(w)) return v;
	}
	return undefined;
}

interface ClassifyResult {
	level: string;
	ms: number;
	ok: boolean;
	error?: string;
}

async function classify(prompt: string, apiKey: string): Promise<ClassifyResult> {
	const t0 = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const res = await fetch(ENDPOINT, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: MODEL,
				messages: [
					{ role: "system", content: SYSTEM_PROMPT },
					{ role: "user", content: prompt },
				],
				reasoning: { effort: EFFORT, exclude: false },
				max_tokens: MAX_TOKENS,
			}),
			signal: controller.signal,
		});
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			return { level: FALLBACK, ms: Date.now() - t0, ok: false, error: `HTTP ${res.status}: ${txt.slice(0, 160)}` };
		}
		const data = await res.json();
		const content: string = data?.choices?.[0]?.message?.content ?? "";
		const level = normalize(content);
		if (!level) {
			return { level: FALLBACK, ms: Date.now() - t0, ok: false, error: `unparsed: ${content.slice(0, 80)}` };
		}
		return { level, ms: Date.now() - t0, ok: true };
	} catch (e) {
		const msg = e instanceof Error ? e.name === "AbortError" ? "timeout" : e.message : String(e);
		return { level: FALLBACK, ms: Date.now() - t0, ok: false, error: msg };
	} finally {
		clearTimeout(timer);
	}
}

// ─── Extension ───────────────────────────────────────────────────────────
export default function autoEffort(pi: ExtensionAPI) {
	// Runtime tallies (dry-run visibility)
	const tally = { off: 0, medium: 0, high: 0, errors: 0 };
	const last = { prompt: "", level: "", ms: 0, ok: false, error: "" };

	// One-shot override set by the hotkey: the next before_agent_start uses
	// this level instead of classifying, then clears it.
	let overrideLevel: string | null = null;

	// Sticky manual pin: when set, the Flash classifier is skipped entirely
	// and every prompt runs at this level. Pin survives /resume (per-session).
	const PIN_LEVELS = ["off", "medium", "high", "xhigh", "max"] as const;
	let pinnedLevel: string | null = null;

	function applyMode(ctx: { ui: { setStatus: (k: string, v: string) => void } }) {
		const suffix = APPLY || pi.getFlag("apply-effort") === true ? "" : " (dry)";
		if (pinnedLevel) {
			pi.setThinkingLevel(pinnedLevel);
			ctx.ui.setStatus("autoeffort", `effort:${pinnedLevel}${suffix} 📌`);
		} else {
			ctx.ui.setStatus("autoeffort", `auto${suffix}`);
		}
	}

	// Allow going live without code edit via --apply-effort
	pi.registerFlag("apply-effort", {
		description: "Let the auto-effort classifier actually set the thinking level (default: dry-run)",
		type: "boolean",
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const prompt = (event.prompt ?? "").trim();
		const apply = APPLY || pi.getFlag("apply-effort") === true;

		// MANUAL PIN: skip the Flash classifier entirely. The pin is the decision.
		if (pinnedLevel) {
			last.prompt = prompt; last.level = pinnedLevel; last.ms = 0; last.ok = true; last.error = "pinned";
			const suffix = apply ? "" : " (dry)";
			ctx.ui.setStatus("autoeffort", `effort:${pinnedLevel}${suffix} 📌`);
			if (apply) pi.setThinkingLevel(pinnedLevel);
			return;
		}

		// One-shot override from the hotkey → use this level, skip classification
		if (overrideLevel) {
			const level = overrideLevel;
			overrideLevel = null;
			last.prompt = prompt; last.level = level; last.ms = 0; last.ok = true; last.error = "override";
			tally[level as keyof typeof tally]++;
			const suffix = apply ? "" : " (dry)";
			ctx.ui.setStatus("autoeffort", `effort:${level}${suffix} ⚡override`);
			if (apply) pi.setThinkingLevel(level);
			return;
		}

		// Empty / whitespace-only → skip the call, use fallback
		if (!prompt) {
			last.prompt = "(empty)"; last.level = FALLBACK; last.ms = 0; last.ok = true; last.error = "empty-skip";
			tally[FALLBACK]++;
			ctx.ui.setStatus("autoeffort", `effort:${FALLBACK}${apply ? "" : " (dry)"}`);
			if (apply) pi.setThinkingLevel(FALLBACK);
			return;
		}

		const apiKey = loadKey();
		if (!apiKey) {
			last.prompt = prompt; last.level = FALLBACK; last.ms = 0; last.ok = false; last.error = "no-api-key";
			tally.errors++;
			ctx.ui.setStatus("autoeffort", `effort:${FALLBACK} (no key)`);
			return;
		}

		const result = await classify(prompt, apiKey);
		last.prompt = prompt; last.level = result.level; last.ms = result.ms; last.ok = result.ok; last.error = result.error ?? "";
		tally[result.level as keyof typeof tally]++;

		const suffix = apply ? "" : " (dry)";
		const mark = result.ok ? "" : " ⚠";
		ctx.ui.setStatus("autoeffort", `effort:${result.level}${suffix}${mark} ${result.ms}ms`);

		if (apply) {
			pi.setThinkingLevel(result.level);
		} else {
			// DRY-RUN: surface the decision but never mutate the level.
			ctx.ui.notify(`[auto-effort] ${result.level} (${result.ms}ms)${result.ok ? "" : ` — ${result.error}`}`, result.ok ? "info" : "warning");
		}
	});

	// Override hotkeys: cycle the effort level (E), then re-send when ready (Enter).
	// Use when the classifier misreads — e.g. it said medium on a deep task.
	//   Ctrl+Shift+E      cycle: off → medium → high → off → ... (no re-send)
	//   Ctrl+Shift+Enter  re-send last prompt at the queued level
	// The override is one-shot: applies to the next prompt only, then clears.
	pi.registerShortcut("ctrl+shift+e", {
		description: "Cycle effort override (off→medium→high). Auto-mode only. Does NOT re-send — press Ctrl+Shift+Enter to re-send",
		handler: async (ctx) => {
			if (pinnedLevel) {
				ctx.ui.notify(`[auto-effort] manual pin 📌 ${pinnedLevel} — use /effort to change`, "warning");
				return;
			}
			const current = overrideLevel ?? pi.getThinkingLevel();
			const order = ["off", "medium", "high"] as const;
			const idx = order.indexOf(current as "off" | "medium" | "high");
			const next = idx >= 0 ? order[(idx + 1) % order.length] : "medium";
			overrideLevel = next;
			ctx.ui.setStatus("autoeffort", `⚡override: ${next} (Ctrl+Shift+Enter to re-send)`);
			ctx.ui.notify(`[auto-effort] ${current} → ${next}`, "info");
		},
	});

	pi.registerShortcut("ctrl+shift+enter", {
		description: "Re-send last prompt at the queued override level (press Ctrl+Shift+E first to queue). Auto-mode only",
		handler: async (ctx) => {
			if (pinnedLevel) {
				ctx.ui.notify(`[auto-effort] manual pin 📌 ${pinnedLevel} — use /effort to change`, "warning");
				return;
			}
			if (!overrideLevel) {
				ctx.ui.notify("[auto-effort] no override queued — press Ctrl+Shift+E to cycle first", "warning");
				return;
			}
			if (!last.prompt || last.prompt === "(empty)") {
				ctx.ui.notify("[auto-effort] no last prompt to re-send", "warning");
				return;
			}
			const level = overrideLevel;
			// overrideLevel stays set — before_agent_start will consume it when the re-send fires
			try {
				if (ctx.isIdle()) {
					pi.sendUserMessage(last.prompt);
					ctx.ui.notify(`[auto-effort] ⚡ re-sending at ${level}`, "info");
				} else {
					pi.sendUserMessage(last.prompt, { deliverAs: "followUp" });
					ctx.ui.notify(`[auto-effort] ⚡ queued at ${level} (after current response)`, "info");
				}
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				ctx.ui.notify(`[auto-effort] re-send failed: ${msg}`, "error");
			}
		},
	});

	// /effort command: sticky manual pin or auto. Persists per-session via appendEntry.
	pi.registerCommand("effort", {
		description: "Pin a thinking level (off|medium|high|xhigh|max) or return to auto. No arg shows status.",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const apply = APPLY || pi.getFlag("apply-effort") === true;

			if (!arg) {
				const mode = pinnedLevel ? `pinned 📌 ${pinnedLevel}` : "auto";
				const lastLine = `last: "${last.prompt.slice(0, 50)}${last.prompt.length > 50 ? "…" : ""}" → ${last.level} (${last.ms}ms)`;
				ctx.ui.notify(`[auto-effort] mode: ${mode}\n${lastLine}\ntally: off=${tally.off} med=${tally.medium} high=${tally.high} err=${tally.errors}`, "info");
				return;
			}

			if (arg === "auto") {
				pinnedLevel = null;
				overrideLevel = null;
				pi.appendEntry("effort-pin", { level: null });
				applyMode(ctx);
				ctx.ui.notify("[auto-effort] auto — classifier on", "info");
				return;
			}

			if (!(PIN_LEVELS as readonly string[]).includes(arg)) {
				ctx.ui.notify(`[auto-effort] unknown level "${arg}". Use: ${PIN_LEVELS.join(", ")}, or auto`, "error");
				return;
			}

			pinnedLevel = arg;
			overrideLevel = null;
			pi.appendEntry("effort-pin", { level: arg });
			applyMode(ctx);
			ctx.ui.notify(`[auto-effort] pinned 📌 ${arg} — classifier off${apply ? "" : " (dry)"}`, "info");
		},
	});

	// Restore pin from session entries on startup/resume (per-session persistence)
	pi.on("session_start", async (_event, ctx) => {
		try {
			const entries = ctx.sessionManager.getEntries();
			const pinEntry = entries
				.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "effort-pin")
				.pop() as { data?: { level?: string | null } } | undefined;
			if (pinEntry?.data) {
				pinnedLevel = pinEntry.data.level ?? null;
			}
		} catch {
			// non-fatal — fall back to auto
		}
		applyMode(ctx);
	});

	// Stats command for inspecting the running tally
	pi.registerCommand("effort-stats", {
		description: "Show auto-effort classifier tallies and last classification",
		handler: async (_args, ctx) => {
			const mode = pinnedLevel ? `pinned 📌 ${pinnedLevel}` : "auto";
			const lines = [
				`auto-effort — ${mode} — ${APPLY || pi.getFlag("apply-effort") === true ? "LIVE" : "DRY-RUN"}`,
				`tally: off=${tally.off} medium=${tally.medium} high=${tally.high} errors=${tally.errors}`,
				`last:   "${last.prompt.slice(0, 60)}${last.prompt.length > 60 ? "…" : ""}" → ${last.level} (${last.ms}ms)${last.ok ? "" : ` — ${last.error}`}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
