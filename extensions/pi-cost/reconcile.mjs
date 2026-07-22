#!/usr/bin/env node
// reconcile.mjs — compare Pi's ESTIMATED per-turn cost against OpenRouter's ACTUAL charge.
//
// Pi records, for every assistant turn in its session JSONL, a `usage` block with a
// token breakdown, an estimated `cost` (tokens x Pi's local price table), and the
// OpenRouter generation id (`responseId`, "gen-..."). This tool reads those turns,
// queries OpenRouter's GET /api/v1/generation?id=<id> for the real charge, and
// aggregates estimate-vs-actual by upstream provider / model / day.
//
// Generation stats are immutable once a request completes, so lookups are cached to
// .cache/generations.json — reruns are instant and work offline.
//
// Usage:
//   node reconcile.mjs [--days N | --since YYYY-MM-DD] [--project SUBSTR]
//                      [--limit N] [--no-fetch] [--json] [--concurrency N]
//                      [--sessions DIR]
//   OPENROUTER_API_KEY=sk-or-... node reconcile.mjs --days 7
//
// Without a key (or with --no-fetch) it runs estimate-only.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname);
const CACHE_FILE = path.join(SCRIPT_DIR, '.cache', 'generations.json');
const GEN_ENDPOINT = 'https://openrouter.ai/api/v1/generation';

// ---------- args ----------
function parseArgs(argv) {
  const a = { sessions: path.join(HOME, '.pi/agent/sessions'), concurrency: 6 };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case '--sessions': a.sessions = next(); break;
      case '--since': a.since = next(); break;
      case '--days': a.days = Number(next()); break;
      case '--project': a.project = next(); break;
      case '--limit': a.limit = Number(next()); break;
      case '--concurrency': a.concurrency = Number(next()); break;
      case '--detail': a.detail = next(); break;
      case '--no-fetch': a.noFetch = true; break;
      case '--json': a.json = true; break;
      case '-h': case '--help': a.help = true; break;
      default: die(`unknown arg: ${argv[i]}`);
    }
  }
  return a;
}
function die(msg) { console.error(msg); process.exit(2); }
const log = (...m) => console.error(...m); // progress -> stderr, keeps stdout clean for --json

const HELP = `reconcile.mjs — Pi estimated cost vs OpenRouter actual charge

  --days N            only turns from the last N days
  --since YYYY-MM-DD  only turns on/after this date
  --project SUBSTR    only sessions whose path contains SUBSTR
  --limit N           cap to the N most recent turns (sampling)
  --detail PROVIDER   list individual turns served by PROVIDER
  --no-fetch          estimate-only, no API calls
  --json              emit aggregates as JSON on stdout
  --concurrency N     parallel generation lookups (default 6)
  --sessions DIR      Pi sessions dir (default ~/.pi/agent/sessions)

  Key via env: OPENROUTER_API_KEY`;

// ---------- session parsing ----------
function walk(dir) {
  const out = [];
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function collectPriced(root, sink) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (Array.isArray(cur)) { for (const v of cur) stack.push(v); }
    else if (cur && typeof cur === 'object') {
      if ('responseId' in cur && 'usage' in cur) sink(cur);
      for (const v of Object.values(cur)) stack.push(v);
    }
  }
}

function dateFromFilename(fp) {
  const m = path.basename(fp).match(/(\d{4}-\d{2}-\d{2})T/);
  return m ? m[1] : null;
}

function toTurn(entry, sessionFile, project) {
  const u = entry.usage || {};
  const c = (u.cost && typeof u.cost === 'object') ? u.cost : {};
  const estTotal = typeof u.cost === 'number' ? u.cost : Number(c.total ?? 0);
  const ts = typeof entry.timestamp === 'number' ? entry.timestamp : null;
  return {
    id: entry.responseId,
    model: entry.model ?? u.model ?? 'unknown',
    estTotal: Number(estTotal) || 0,
    tokens: {
      input: u.input ?? 0, output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0,
      reasoning: u.reasoning ?? 0, total: u.totalTokens ?? 0,
    },
    ts,
    date: ts ? new Date(ts).toISOString().slice(0, 10) : (dateFromFilename(sessionFile) ?? 'unknown'),
    sessionFile, project,
  };
}

function loadTurns(args) {
  const files = walk(args.sessions).filter(f => !args.project || f.includes(args.project));
  const byId = new Map();
  for (const fp of files) {
    const project = path.basename(path.dirname(fp));
    let text;
    try { text = fs.readFileSync(fp, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      let obj;
      try { obj = JSON.parse(s); } catch { continue; }
      collectPriced(obj, (e) => {
        if (!e.responseId || byId.has(e.responseId)) return;
        byId.set(e.responseId, toTurn(e, fp, project));
      });
    }
  }
  let turns = [...byId.values()];

  // date filter
  let sinceDate = null;
  if (args.since) sinceDate = args.since;
  else if (args.days) sinceDate = new Date(Date.now() - args.days * 864e5).toISOString().slice(0, 10);
  if (sinceDate) turns = turns.filter(t => t.date >= sinceDate);

  // most-recent-first, optional sampling
  turns.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  if (args.limit) turns = turns.slice(0, args.limit);
  return { turns, fileCount: files.length };
}

// ---------- OpenRouter lookups (cached) ----------
function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; }
}
function saveCache(cache) {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
}

async function fetchGeneration(id, key) {
  const res = await fetch(`${GEN_ENDPOINT}?id=${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return { error: `HTTP ${res.status}`, body: body.slice(0, 160) };
  }
  const d = (await res.json()).data || {};
  return {
    model: d.model ?? null,                 // authoritative model actually served
    total_cost: Number(d.total_cost ?? 0),
    provider_name: d.provider_name ?? 'unknown',
    cache_discount: Number(d.cache_discount ?? 0) || 0,
    tokens_prompt: d.tokens_prompt ?? null,
    tokens_completion: d.tokens_completion ?? null,
  };
}

async function mapPool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0, done = 0;
  const total = items.length;
  await Promise.all(Array.from({ length: Math.min(n, total) }, async () => {
    while (i < total) {
      const idx = i++;
      results[idx] = await fn(items[idx]);
      done++;
      if (done % 10 === 0 || done === total) log(`  fetched ${done}/${total}`);
    }
  }));
  return results;
}

async function enrich(turns, args) {
  const cache = loadCache();               // always load — cached actuals show even offline
  const key = process.env.OPENROUTER_API_KEY;
  const canFetch = key && !args.noFetch;
  let fetched = 0;
  const errors = [];

  if (canFetch) {
    // refetch entries cached before we captured the authoritative model
    const need = turns.filter(t => t.id.startsWith('gen-') && (!cache[t.id] || cache[t.id].model === undefined));
    if (need.length) {
      log(`querying OpenRouter for ${need.length} new generation(s) (${turns.length - need.length} cached)...`);
      const fresh = await mapPool(need, args.concurrency, async (t) => {
        const r = await fetchGeneration(t.id, key);
        if (r.error) { errors.push({ id: t.id, ...r }); return null; }
        return [t.id, r];
      });
      for (const f of fresh) if (f) cache[f[0]] = f[1];
      saveCache(cache);
      fetched = need.length - errors.length;
    }
  } else if (!key && !args.noFetch) {
    log('! OPENROUTER_API_KEY not set — showing cached actuals only (set a key to fetch missing)\n');
  }

  // apply whatever actuals we have (freshly fetched or previously cached)
  for (const t of turns) {
    const c = cache[t.id];
    if (c) {
      t.actual = c.total_cost;
      t.provider = c.provider_name;
      t.cacheDiscount = c.cache_discount;
      t.trueModel = c.model || t.model; // OpenRouter is authoritative; Pi's log can be stale
    }
  }
  return { fetched, errors };
}

// ---------- aggregation ----------
function group(turns, keyFn) {
  const m = new Map();
  for (const t of turns) {
    const k = keyFn(t);
    let g = m.get(k);
    if (!g) m.set(k, g = { key: k, turns: 0, est: 0, actual: 0, actualKnown: 0, cacheDiscount: 0, tokens: 0 });
    g.turns++; g.est += t.estTotal; g.tokens += t.tokens.total;
    if (typeof t.actual === 'number') { g.actual += t.actual; g.actualKnown++; g.cacheDiscount += (t.cacheDiscount || 0); }
  }
  return [...m.values()];
}

// ---------- formatting ----------
const $ = (n, d = 6) => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(d);
const pct = (a, e) => (e ? ((a - e) / e * 100) : 0);
const spct = (a, e) => { const p = pct(a, e); return (p >= 0 ? '+' : '') + p.toFixed(1) + '%'; };

function table(headers, rows) {
  const cols = headers.length;
  const w = headers.map((h, i) => Math.max(String(h).length, ...rows.map(r => String(r[i]).length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? String(c).padEnd(w[i]) : String(c).padStart(w[i]))).join('  ');
  const out = [line(headers), w.map(x => '-'.repeat(x)).join('  ')];
  for (const r of rows) out.push(line(r));
  return out.join('\n');
}

function providerRows(groups) {
  return groups
    .sort((a, b) => (b.actual || b.est) - (a.actual || a.est))
    .map(g => {
      const known = g.actualKnown > 0;
      return [
        g.key,
        g.turns,
        $(g.est),
        known ? $(g.actual) : 'n/a',
        known ? spct(g.actual, g.est) : '—',
        known ? $(g.cacheDiscount) : '—',
      ];
    });
}

// ---------- main ----------
const args = parseArgs(process.argv.slice(2));
if (args.help) { console.log(HELP); process.exit(0); }

const { turns, fileCount } = loadTurns(args);
if (turns.length === 0) { log('no priced turns found for the given filters.'); process.exit(0); }

const { fetched, errors } = await enrich(turns, args);

const totEst = turns.reduce((s, t) => s + t.estTotal, 0);
const withActual = turns.filter(t => typeof t.actual === 'number');
const totActual = withActual.reduce((s, t) => s + t.actual, 0);
const totActualEst = withActual.reduce((s, t) => s + t.estTotal, 0); // est for the same turns, for fair delta
const totDiscount = withActual.reduce((s, t) => s + (t.cacheDiscount || 0), 0);

if (args.json) {
  console.log(JSON.stringify({
    range: { since: args.since ?? (args.days ? `${args.days}d` : 'all'), files: fileCount, turns: turns.length },
    totals: { estimate: totEst, actual: totActual, turnsWithActual: withActual.length, cacheDiscount: totDiscount },
    byProvider: group(turns, t => t.provider ?? 'openrouter (upstream unknown)'),
    byModel: group(turns, t => t.trueModel ?? t.model),
    byDay: group(turns, t => t.date),
  }, null, 2));
  process.exit(0);
}

console.log(`\nPi cost reconciliation`);
console.log(`  sessions scanned : ${fileCount}`);
console.log(`  priced turns     : ${turns.length}${args.limit ? ` (limited to ${args.limit} most recent)` : ''}`);
console.log(`  with actuals     : ${withActual.length}${fetched ? ` (${fetched} freshly fetched)` : ''}`);

console.log(`\nTotals`);
console.log(`  Pi estimate (all turns)        : ${$(totEst, 4)}`);
if (withActual.length) {
  console.log(`  Pi estimate (turns with actual): ${$(totActualEst, 4)}`);
  console.log(`  OpenRouter actual              : ${$(totActual, 4)}`);
  console.log(`  delta                          : ${$(totActual - totActualEst, 4)}  (${spct(totActual, totActualEst)})`);
  console.log(`  cache savings (actual)         : ${$(totDiscount, 4)}`);
}

console.log(`\nBy upstream provider`);
console.log(table(['provider', 'turns', 'est', 'actual', 'delta', 'cacheSaved'],
  providerRows(group(turns, t => t.provider ?? 'openrouter (upstream unknown)'))));

console.log(`\nBy model (actual model served, per OpenRouter)`);
console.log(table(['model', 'turns', 'est', 'actual', 'delta', 'cacheSaved'],
  providerRows(group(turns, t => t.trueModel ?? t.model))));

console.log(`\nBy day`);
console.log(table(['day', 'turns', 'est', 'actual', 'delta', 'cacheSaved'],
  group(turns, t => t.date).sort((a, b) => a.key < b.key ? 1 : -1).map(g => {
    const known = g.actualKnown > 0;
    return [g.key, g.turns, $(g.est), known ? $(g.actual) : 'n/a', known ? spct(g.actual, g.est) : '—', known ? $(g.cacheDiscount) : '—'];
  })));

if (args.detail) {
  const rows = turns
    .filter(t => (t.provider ?? '') === args.detail)
    .sort((a, b) => (b.actual ?? 0) - (a.actual ?? 0))
    .map(t => [
      t.date,
      t.project.replace(/^-+|-+$/g, '').slice(-26),
      t.tokens.total,
      $(t.estTotal),
      typeof t.actual === 'number' ? $(t.actual) : 'n/a',
      typeof t.actual === 'number' ? spct(t.actual, t.estTotal) : '—',
    ]);
  console.log(`\nTurns served by "${args.detail}" (${rows.length})`);
  console.log(table(['day', 'project', 'tokens', 'est', 'actual', 'delta'], rows));
}

if (errors.length) {
  console.log(`\n${errors.length} lookup error(s) (e.g. ${errors[0].error}: ${errors[0].body || errors[0].id})`);
}
console.log('');
