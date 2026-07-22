# pi-cost

Know what pi *actually* costs on OpenRouter — not just what it estimates.

pi records, for every assistant turn, a token breakdown, an **estimated** cost
(tokens × pi's local price table), and the OpenRouter generation id. That estimate is
directionally right but can be off per-turn: OpenRouter routes the same model slug to
different-priced upstream providers and applies cache discounts pi's table can't see.
This package reads OpenRouter's authoritative per-generation charge and reconciles.

Two independent pieces.

## `cost-footer.ts` — live session cost in the footer

Shows the running **estimate** live, and — if an OpenRouter key is available —
reconciles each turn against OpenRouter's **actual** charge in the background:

```
💰 $0.0162 est · 3 turns · $0.0162 act (3/3, +4%) · cache −$0.0599
```

- `est` — pi's running estimate (free, instant, no key needed).
- `act (n/total, ±%)` — real charge for the turns reconciled so far; the fraction shows
  progress as background lookups settle, the % is actual-vs-estimate for those turns.
- `cache −$…` — prompt-cache savings OpenRouter actually applied.
- `/cost` — a fuller breakdown on demand.

**Install**

```bash
cp cost-footer.ts ~/.pi/agent/extensions/
# or, in ~/.pi/agent/settings.json:  "extensions": ["/path/to/pi-cost/cost-footer.ts"]
```

Then `/reload` inside pi.

**Key resolution:** uses `$OPENROUTER_API_KEY` if set, otherwise reads the `openrouter`
entry from `~/.pi/agent/auth.json` — the same credential pi uses for model calls
(including pi's `$ENV` / `!command` key forms). If you logged in with `/login`, no env
var is needed. The estimate shows without a key; the actual figure needs one.

The reconcile lookup is a free metadata call (`GET /api/v1/generation`) — no tokens, no
model run — issued in the background, so it never adds latency to a turn.

## `reconcile.mjs` — historical estimate-vs-actual (CLI)

Reads your pi session logs and aggregates real cost by upstream provider / model / day.

```bash
node reconcile.mjs --days 7                                # estimate-only (no key)
OPENROUTER_API_KEY=sk-or-... node reconcile.mjs --days 7   # + actuals
node reconcile.mjs --days 7 --detail "Amazon Bedrock"      # per-turn drill-down
node reconcile.mjs --days 30 --json > report.json
```

Flags: `--days N` · `--since YYYY-MM-DD` · `--project SUBSTR` · `--limit N` ·
`--detail PROVIDER` · `--no-fetch` · `--json` · `--concurrency N` · `--sessions DIR`.

- Uses OpenRouter's **authoritative model** per generation, so turns are attributed
  correctly even when pi's session log and the served model differ.
- Lookups are cached to `.cache/` (git-ignored) — reruns are instant and offline; the
  key is never written to disk.
- The **by-provider** view is the high-signal one: same model, different provider,
  different price. Pair it with OpenRouter provider-routing preferences to steer spend.

## Requirements

Node 18+ (built-in `fetch`). No dependencies. OpenRouter as your pi provider.

## License

MIT.
