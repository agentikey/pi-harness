# Test harness for pi-auto-effort

Validates the classification rules (`../system-prompt.md`) against a labeled
prompt set by calling `z-ai/glm-4.7-flash` via OpenRouter.

## Requirements

- Python 3.10+ (standard library only — no pip installs).
- An OpenRouter API key with `z-ai/glm-4.7-flash` access, readable from
  pi's standard auth file at `~/.pi/agent/auth.json` under `openrouter.key`.

## Usage

```bash
cd test/

# 100-case set, no thinking (the validated config)
python3 classify.py

# Explicit args:  effort  max_tokens  prompts_file
python3 classify.py none 1024 prompts-100.json

# Fair minimal-thinking comparison (higher max_tokens so reasoning doesn't exhaust the budget)
python3 classify.py minimal 8192 prompts-100.json
```

A full run of 100 cases takes ~1–2 minutes at `effort=none` and costs well
under $0.01.

## Output

Per-case: expected label, got label, match, latency, reasoning-token count.
Summary: accuracy, confusion matrix, total tokens, estimated cost.

## The prompt set

`prompts-100.json` is a balanced 31/35/34 split across `off`/`medium`/`high`,
including adversarial cases (short prompts that are deep, verb-bait, keyword
immunity, compound, bare words). Add your own misjudged prompts as new entries
— the format is `{"prompt": "...", "expected": "off|medium|high"}`.

## Tuning workflow

1. Edit `../system-prompt.md`.
2. Copy the new rules into the `SYSTEM_PROMPT` const in `../auto-effort.ts`.
3. Re-run `python3 classify.py` to re-validate.
4. Beware overfitting — each rule fix tends to fix N cases and break M others.
   Stop when accuracy oscillates rather than climbs.

## Validated results (frozen v2 rules, effort=none, 100 cases)

| Metric | Value |
|--------|-------|
| Accuracy | 88% |
| `off` recall | 26 / 31 |
| `medium` recall | 33 / 35 |
| `high` recall | 29 / 34 |
| Median latency | ~450ms |
| Cost / call | ~$0.00006 |
| `high → off` failures | 0 / 100 |
