#!/usr/bin/env python3
"""
Test harness for the GLM-4.7-Flash effort classifier used by auto-effort.ts.

Calls z-ai/glm-4.7-flash via OpenRouter (no thinking by default) to classify
a set of test prompts into off / medium / high. Compares against expected
labels and reports accuracy, confusion, latency, and cost.

Reads your OpenRouter key directly from ~/.pi/agent/auth.json — no new
credential, key never printed. Separate from pi's main CLI.

Usage:
  python3 classify.py [effort] [max_tokens] [prompts_file]

Defaults:
  effort=none  max_tokens=1024  prompts_file=prompts-100.json

Examples:
  python3 classify.py                                  # 100-case set, no thinking
  python3 classify.py none 1024 prompts-100.json       # explicit
  python3 classify.py minimal 8192 prompts-100.json    # fair minimal-thinking test
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
EXT_ROOT = os.path.dirname(HERE)  # extensions/pi-auto-effort/
AUTH_PATH = os.path.expanduser("~/.pi/agent/auth.json")
ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
MODEL = "z-ai/glm-4.7-flash"
EFFORT = sys.argv[1] if len(sys.argv) > 1 else "none"  # none | minimal | low | medium ...
MAX_TOKENS = int(sys.argv[2]) if len(sys.argv) > 2 else 1024
PROMPTS_FILE = sys.argv[3] if len(sys.argv) > 3 else "prompts-100.json"
TIMEOUT = 30

VALID = {"off", "medium", "high"}


def load_key():
    with open(AUTH_PATH) as f:
        return json.load(f)["openrouter"]["key"]


def classify(prompt: str, system_prompt: str, key: str):
    body = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": prompt},
        ],
        "reasoning": {"effort": EFFORT, "exclude": False},
        "max_tokens": MAX_TOKENS,
    }
    req = urllib.request.Request(
        ENDPOINT,
        data=json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        err = e.read().decode(errors="replace")
        return {"error": f"HTTP {e.code}: {err[:300]}", "ms": (time.perf_counter() - t0) * 1000}
    except Exception as e:
        return {"error": f"{type(e).__name__}: {e}", "ms": (time.perf_counter() - t0) * 1000}

    ms = (time.perf_counter() - t0) * 1000
    msg = data.get("choices", [{}])[0].get("message", {})
    content = (msg.get("content") or "").strip()
    reasoning = msg.get("reasoning") or ""
    if not reasoning and msg.get("reasoning_details"):
        reasoning = " ".join(
            d.get("text") or d.get("summary") or ""
            for d in msg["reasoning_details"]
            if isinstance(d, dict)
        )
    usage = data.get("usage", {}) or {}
    return {
        "raw": content,
        "reasoning": reasoning.strip(),
        "ms": ms,
        "in": usage.get("prompt_tokens", 0),
        "out": usage.get("completion_tokens", 0),
        "reasoning_tokens": (usage.get("completion_tokens_details") or {}).get("reasoning_tokens", 0),
    }


def normalize(raw: str) -> str:
    import re
    w = raw.lower().strip()
    # exact match first (the common case — model emits one word)
    for v in VALID:
        if w == v:
            return v
    # word-boundary fallback (so "off" won't match "offer", "high" won't match "higher")
    for v in VALID:
        if re.search(r"\b" + re.escape(v) + r"\b", w):
            return v
    return "UNPARSED"


def main():
    key = load_key()
    # system-prompt.md is the source of truth, lives at the extension root
    with open(os.path.join(EXT_ROOT, "system-prompt.md")) as f:
        system_prompt = f.read()
    with open(os.path.join(HERE, PROMPTS_FILE)) as f:
        cases = json.load(f)

    print(f"model={MODEL}  effort={EFFORT}  max_tokens={MAX_TOKENS}  prompts={PROMPTS_FILE}  cases={len(cases)}\n")
    rows = []
    total_in = total_out = total_rt = 0

    for i, c in enumerate(cases, 1):
        p = c["prompt"]
        res = classify(p, system_prompt, key)
        if "error" in res:
            got, match, ms, rt = "ERR", "✗", res["ms"], 0
            reason = res["error"]
        else:
            got = normalize(res["raw"])
            match = "✓" if got == c["expected"] else "✗"
            ms, rt = res["ms"], res["reasoning_tokens"]
            total_in += res["in"]; total_out += res["out"]; total_rt += rt
            reason = res["reasoning"]
        rows.append({**c, "got": got, "match": match, "ms": ms, "rt": rt, "reason": reason})
        shown = p if len(p) <= 48 else p[:45] + "..."
        print(f"[{i:2}] {c['expected']:<8} -> {got:<9} {match}  {ms:6.0f}ms  rt={rt:>4}  | {shown}")
        sys.stdout.flush()

    # detail: reasoning per case
    print("\n" + "=" * 92)
    print("REASONING (Flash's internal justification, truncated):")
    print("=" * 92)
    for i, r in enumerate(rows, 1):
        rsn = r["reason"] or "(none)"
        if len(rsn) > 220:
            rsn = rsn[:220] + " …"
        print(f"\n[{i:2}] expect={r['expected']:<8} got={r['got']:<9} {r['match']}")
        print(f"     prompt: {r['prompt']!r}")
        print(f"     reason: {rsn}")

    # summary
    print("\n" + "=" * 92)
    print("SUMMARY")
    print("=" * 92)
    correct = sum(1 for r in rows if r["match"] == "✓")
    print(f"accuracy: {correct}/{len(rows)}  ({correct/len(rows)*100:.0f}%)")
    from collections import Counter
    conf = Counter((r["expected"], r["got"]) for r in rows)
    print("\nconfusion (expected -> got):")
    for (exp, got), n in sorted(conf.items()):
        flag = "" if exp == got else "  <-- mismatch"
        print(f"  {exp:<8} -> {got:<9}  {n}{flag}")
    cost = total_in * 0.0605 / 1e6 + total_out * 0.40 / 1e6
    print(f"\ntokens: in={total_in}  out={total_out}  (reasoning={total_rt})")
    print(f"est cost: ${cost:.4f}")


if __name__ == "__main__":
    main()
