"""auto-effort — dynamic reasoning effort per prompt.

Ports Omar's Pi auto-effort extension to Hermes. Before each LLM turn,
fires a no-thinking classification call to a cheap flash model on
OpenRouter to assess cognitive demand, then sets reasoning_effort
accordingly via ``llm_request`` middleware.

Slash commands:
  /effort             — show status (mode, last classification, tally)
  /effort auto        — return to auto-classification (default)
  /effort <level>     — pin a level: none|low|medium|high|xhigh|max|ultra

Levels map to Hermes' ``parse_reasoning_effort`` vocabulary directly.
Fallback on any error/timeout/parse failure: medium.

The classifier runs in a background thread so it never blocks the turn
pipeline. If the result isn't ready by the time the middleware fires
(~1-2s later), the middleware falls back to the config default and the
classification is recorded for the tally but not applied.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.request
import urllib.error
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

# ─── Config ──────────────────────────────────────────────────────────────
MODEL = "z-ai/glm-4.7-flash"
MAX_TOKENS = 1024
TIMEOUT_MS = 8000  # fail fast, fall back to medium
FALLBACK = "medium"
ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"

# Hermes reasoning effort levels (from hermes_constants.VALID_REASONING_EFFORTS)
# plus "none" which maps to {"enabled": False}.
PIN_LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
CLASSIFY_LEVELS = ("none", "medium", "high")

# ─── System prompt (frozen v2 rules from Pi — adapted for Hermes) ────────
SYSTEM_PROMPT = """You are an effort classifier for an AI agent. Your job: read a
user's prompt and decide how much reasoning the main model should spend
on it. The three levels match the agent's reasoning effort settings directly.

Output exactly one word — nothing else: none, medium, or high.

- none    — pure execution or recall with one obvious answer. Shape:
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
  length. "find files" is none; "find the deeper meaning" is high.
  A 3-word prompt can be high ("build the deck").
- OBJECT OVER VERB. "find/list/show/provide" + a local file, path, or
  known set = none. The same verbs + unknown external info, or + content
  you must read and characterize, = medium. The same verbs + an
  abstract object (meaning, implications, strategy, design) = high.
- ANY comprehension raises the floor. If the prompt asks to summarize,
  compare, extract, assess, or characterize content, it is at least
  medium — even if it also contains a trivial verb like "list".
  BUT: grep/find a literal string or pattern within files is NOT
  comprehension — it's a literal search operation = none. "find
  documents containing GDPR" = none. "summarize the documents containing
  GDPR" = medium. Showing a known snippet/example is also none, not medium.
  CRITICAL DISTINCTION: find/search + EVALUATION, RANKING,
  CHARACTERIZATION, or TRANSFORMATION = medium, NOT none. "find the
  slowest query" (must rank by speed) = medium. "find the function that
  handles auth and describe what it does" (must read + characterize) =
  medium. "translate this error to plain English" (must interpret) =
  medium. "what does this regex do" (must analyze) = medium. "convert
  CSV to JSON" (must transform) = medium. The verb find/list/show is
  none ONLY when the result needs no interpretation — pure lookup or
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
- KEYWORD IMMUNITY. A prompt that merely mentions "none", "medium",
  "high", "effort", "thinking", "GDPR", "legal", or similar as a parameter
  or topic does NOT inherit that level. Classify what the user wants
  done: "change effort to medium" = none (a config toggle), "find
  documents containing GDPR" = none (a grep). The word "medium" in a
  prompt never by itself makes the task medium.
- If genuinely ambiguous or context-dependent, lean "medium".
- Output the single word only: none, medium, or high. No punctuation,
  no explanation."""

# ─── State (per-process, thread-safe) ────────────────────────────────────
_state_lock = threading.Lock()

class _State:
    def __init__(self):
        self.mode = "auto"          # "auto" or "pinned:<level>"
        self.pinned_level: Optional[str] = None
        # Per-turn classification: set by pre_llm_call (via background thread),
        # read by middleware. ``_classify_event`` signals when the result is
        # ready. ``_classify_result`` holds the outcome.
        self.pending_effort: Optional[str] = None
        self._classify_event: Optional[threading.Event] = None
        self._classify_started: bool = False
        # Tallies
        self.tally = {"none": 0, "medium": 0, "high": 0, "errors": 0}
        # Last classification details
        self.last = {
            "prompt": "",
            "level": "",
            "ms": 0,
            "ok": False,
            "error": "",
        }

_state = _State()


# ─── Key loader ──────────────────────────────────────────────────────────
def _load_api_key() -> Optional[str]:
    """Resolve the OpenRouter API key from env."""
    return os.getenv("OPENROUTER_API_KEY")


# ─── Classifier ──────────────────────────────────────────────────────────
def _normalize(raw: str) -> Optional[str]:
    w = raw.lower().strip()
    for v in CLASSIFY_LEVELS:
        if w == v:
            return v
    # word-boundary fallback so "none" won't match "nonexistent"
    for v in CLASSIFY_LEVELS:
        import re
        if re.search(rf'\b{v}\b', w):
            return v
    return None


def _classify(prompt: str, api_key: str) -> Dict[str, Any]:
    """Classify a prompt via OpenRouter flash model. Returns dict with level/ms/ok/error."""
    t0 = time.monotonic()
    body = json.dumps({
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": prompt},
        ],
        "reasoning": {"effort": "none", "exclude": False},
        "max_tokens": MAX_TOKENS,
    }).encode("utf-8")

    req = urllib.request.Request(
        ENDPOINT,
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_MS / 1000) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            content = (
                data.get("choices", [{}])[0]
                .get("message", {})
                .get("content", "")
                or ""
            )
            level = _normalize(content)
            if not level:
                return {
                    "level": FALLBACK,
                    "ms": int((time.monotonic() - t0) * 1000),
                    "ok": False,
                    "error": f"unparsed: {content[:80]}",
                }
            return {
                "level": level,
                "ms": int((time.monotonic() - t0) * 1000),
                "ok": True,
                "error": "",
            }
    except urllib.error.HTTPError as e:
        txt = ""
        try:
            txt = e.read().decode("utf-8", errors="replace")[:160]
        except Exception:
            pass
        return {
            "level": FALLBACK,
            "ms": int((time.monotonic() - t0) * 1000),
            "ok": False,
            "error": f"HTTP {e.code}: {txt}",
        }
    except Exception as e:
        msg = "timeout" if "timed out" in str(e).lower() else str(e)
        return {
            "level": FALLBACK,
            "ms": int((time.monotonic() - t0) * 1000),
            "ok": False,
            "error": msg,
        }


# ─── pre_llm_call hook ───────────────────────────────────────────────────

# How long the middleware waits for the background classifier to finish
# before giving up and falling back to the config default. Tuned so a
# normal ~600ms classification is ready by the time the middleware fires,
# but a slow/hung classifier (8s+) doesn't stall the turn.
_CLASSIFY_GRACE_MS = 1500


def _on_pre_llm_call(
    user_message: str = "",
    **kwargs: Any,
) -> Optional[Dict[str, Any]]:
    """Kick off the classifier in a background thread.

    This fires once per user turn (before the LLM is called). The middleware
    then reads the result (with a grace wait) when building the actual API
    request.

    We do NOT inject context into the user message — we return None so the
    hook result is ignored by the context-injection machinery. The effort
    level flows through _state.pending_effort → llm_request middleware.
    """
    prompt = (user_message or "").strip()

    with _state_lock:
        # Reset per-turn state
        _state._classify_event = None
        _state._classify_started = False
        _state.pending_effort = None

        # Manual pin: skip classification entirely
        if _state.pinned_level:
            _state.pending_effort = _state.pinned_level
            _state.last = {
                "prompt": prompt[:200],
                "level": _state.pinned_level,
                "ms": 0,
                "ok": True,
                "error": "pinned",
            }
            return None

        # Empty prompt → skip, use fallback
        if not prompt:
            _state.pending_effort = FALLBACK
            _state.last = {
                "prompt": "(empty)",
                "level": FALLBACK,
                "ms": 0,
                "ok": True,
                "error": "empty-skip",
            }
            _state.tally[FALLBACK] = _state.tally.get(FALLBACK, 0) + 1
            return None

    # Resolve the API key outside the lock
    api_key = _load_api_key()
    if not api_key:
        with _state_lock:
            _state.pending_effort = FALLBACK
            _state.last = {
                "prompt": prompt[:200],
                "level": FALLBACK,
                "ms": 0,
                "ok": False,
                "error": "no-api-key",
            }
            _state.tally["errors"] += 1
        return None

    # Fire the classifier in a background thread. The middleware will
    # wait up to _CLASSIFY_GRACE_MS for the result; if it's not ready,
    # it falls back to the config default and the classification is
    # recorded for the tally but not applied to this turn.
    event = threading.Event()

    def _bg_classify():
        result = _classify(prompt, api_key)
        with _state_lock:
            _state.pending_effort = result["level"]
            _state.last = {
                "prompt": prompt[:200],
                "level": result["level"],
                "ms": result["ms"],
                "ok": result["ok"],
                "error": result["error"],
            }
            _state.tally[result["level"]] = _state.tally.get(result["level"], 0) + 1
            if not result["ok"]:
                _state.tally["errors"] += 1
            event.set()
        logger.info(
            "auto-effort classified: %r -> %s (%dms, ok=%s)%s",
            prompt[:80], result["level"], result["ms"], result["ok"],
            f" — {result['error']}" if result["error"] else "",
        )

    with _state_lock:
        _state._classify_event = event
        _state._classify_started = True

    thread = threading.Thread(target=_bg_classify, daemon=True)
    thread.start()

    return None  # no context injection — effort flows via middleware


# ─── llm_request middleware ──────────────────────────────────────────────
def _on_llm_request_middleware(
    request: Dict[str, Any],
    **kwargs: Any,
) -> Optional[Dict[str, Any]]:
    """Rewrite reasoning effort in the API request payload.

    Reads the effort level stashed by pre_llm_call and applies it to
    the request's extra_body.reasoning.effort field. Falls back to
    leaving the request unchanged if no classification was made.

    This is the mechanism that actually changes the model's thinking
    level per request — equivalent to Pi's pi.setThinkingLevel().
    """
    with _state_lock:
        event = _state._classify_event
        started = _state._classify_started
        # If pin or empty-skip or no-api-key, effort is already set
        effort = _state.pending_effort

    # If a background classification is in flight, wait up to the grace
    # period for it to finish. This keeps the turn non-blocking while
    # still applying the classification in the common case (~600ms).
    if event is not None and effort is None and started:
        event.wait(timeout=_CLASSIFY_GRACE_MS / 1000)
        with _state_lock:
            effort = _state.pending_effort

    # Consume: a classification applies to one API call only.
    with _state_lock:
        _state.pending_effort = None
        _state._classify_event = None
        _state._classify_started = False

    if not effort:
        logger.info("auto-effort middleware: no classification ready, using config default")
        return None  # no classification ready — let the default through

    logger.info("auto-effort middleware: applying effort=%s", effort)

    # Build the modified request
    modified = json.loads(json.dumps(request))  # deep copy via JSON

    extra_body = modified.get("extra_body")
    if not isinstance(extra_body, dict):
        extra_body = {}

    reasoning = extra_body.get("reasoning")
    if not isinstance(reasoning, dict):
        reasoning = {}

    if effort == "none":
        # Disable reasoning entirely
        reasoning = {"enabled": False}
    else:
        reasoning = {"enabled": True, "effort": effort}

    extra_body["reasoning"] = reasoning
    modified["extra_body"] = extra_body

    return {"request": modified, "source": "auto-effort", "reason": f"classified: {effort}"}


# ─── /effort slash command ───────────────────────────────────────────────
def _handle_effort_command(raw_args: str) -> str:
    """Handle /effort [auto|none|low|medium|high|xhigh|max|ultra].

    No arg → show status.
    auto   → return to auto-classification.
    <level> → pin a level (skip classifier).
    """
    arg = raw_args.strip().lower()

    with _state_lock:
        if not arg:
            mode = f"pinned 📌 {_state.pinned_level}" if _state.pinned_level else "auto"
            tally_str = (
                f"tally: none={_state.tally.get('none', 0)} "
                f"med={_state.tally.get('medium', 0)} "
                f"high={_state.tally.get('high', 0)} "
                f"err={_state.tally.get('errors', 0)}"
            )
            last_prompt = _state.last.get("prompt", "")
            if len(last_prompt) > 50:
                last_prompt = last_prompt[:50] + "…"
            last_str = (
                f"last: \"{last_prompt}\" → "
                f"{_state.last.get('level', '?')} "
                f"({_state.last.get('ms', 0)}ms)"
            )
            if not _state.last.get("ok", False) and _state.last.get("error"):
                last_str += f" — {_state.last['error']}"
            return f"[auto-effort] mode: {mode}\n{last_str}\n{tally_str}"

        if arg == "auto":
            _state.pinned_level = None
            _state.mode = "auto"
            return "[auto-effort] auto — classifier on"

        if arg not in PIN_LEVELS:
            return (
                f"[auto-effort] unknown level \"{arg}\". "
                f"Use: {', '.join(PIN_LEVELS)}, or auto"
            )

        _state.pinned_level = arg
        _state.mode = f"pinned:{arg}"
        return f"[auto-effort] pinned 📌 {arg} — classifier off"


# ─── Plugin registration ─────────────────────────────────────────────────
def register(ctx) -> None:
    """Register hooks, middleware, and slash command."""
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_middleware("llm_request", _on_llm_request_middleware)
    ctx.register_command(
        "effort",
        handler=_handle_effort_command,
        description="Pin reasoning effort (none|low|medium|high|xhigh|max|ultra) or return to auto. No arg shows status.",
    )
    logger.info("auto-effort plugin registered — mode: auto, classifier: %s", MODEL)
