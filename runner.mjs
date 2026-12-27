// Live runner rev13 (Sri only). DRY_RUN default: prints plan, sends nothing.
// Live requires DRY_RUN=0 CT_API_KEY COMMIT8 (or RACE_COMMIT8) after
// Reviewer GO + local check 0 + Sri bind. Key stays in env, never in repo.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { CFG, acquireLock, decide, exitPhase, flattenOrders, journalAppend, gammaScanGate, ledgerFromPositions, makeTagger, readJournal, recordFill, reconcileReduceReserved, setLatch, runCycle, watchdogGate, fillsGateStatus, mppmApprox } from './bot.mjs';

const base = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').toLowerCase();
const journalPath = process.env.JOURNAL_PATH || './journal.log';
const deadlineMs = Number(process.env.DEADLINE_MS) || Date.parse('2027-01-02T23:47:00Z');
const openMs = Date.parse('2026-12-26T23:47:00Z');
const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);

async function api(path, init = {}) {
  const res = await fetch(base + path, {
    ...init, signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${process.env.CT_API_KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
async function pub(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000),
    headers: { accept: 'application/json', 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}
const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
function symbolFor(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - '_NO.POLYMARKET'.length; // uniform room YES/NO: same base
  if (name.length > room) {
    const h = createHash('sha256').update(name).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${h}`;
  }
  return name + suffix;
}
// Near-certain YES/NO contracts from Polymarket public books, priced live.
async function scanMarkets() {
  const out = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const markets = await pub(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    const cands = [];
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const endsAt = Date.parse(m.endDate);
      if (!m.slug || tokens.length !== 2 || !Number.isFinite(endsAt)) continue;
      if (!gammaScanGate(m, deadlineMs, Date.now())) continue;
      ['YES', 'NO'].forEach((side, i) => cands.push({
        symbol: symbolFor(m.slug, side, tokens[i]), token: tokens[i],
        eventId: m.events?.[0]?.slug ?? m.slug, endsAt,
      }));
    }
    if (cands.length) {
      const books = await pub('https://clob.polymarket.com/books', {
        method: 'POST', body: JSON.stringify(cands.map((c) => ({ token_id: c.token }))),
      });
      const byToken = new Map(books.map((b) => [b.asset_id, b]));
      for (const c of cands) {
        const book = byToken.get(c.token);
        if (!book?.bids?.length || !book?.asks?.length) continue;
        const bid = Math.max(...book.bids.map((l) => Number(l.price)));
        const ask = Math.min(...book.asks.map((l) => Number(l.price)));
        const depth = book.asks.reduce((s, l) => s + Number(l.size || 0) * Number(l.price || 0), 0);
        if (![bid, ask, depth].every(Number.isFinite) || ask <= bid) continue;
        out.push({ symbol: c.symbol, eventId: c.eventId, asset_class: 'prediction',
          price: ask, spread: ask - bid, depth, resolvesInWindow: true,
          edge: (1 - ask) * 0.5 });
      }
    }
    if (markets.length < 100) break;
  }
  return out;
}

async function cycle(ctx, client) {
  const prevHeartbeat = ctx.heartbeat;
  if (prevHeartbeat && watchdogGate(ctx, Date.now(), pollSec * 3000, prevHeartbeat)) console.warn('watchdog: stale heartbeat, entries latched');
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? account.balance ?? NaN);
  ctx.equity = equity;
  ctx.phase = exitPhase(Date.now(), deadlineMs);
  ctx.elapsedDays = Math.max(0, (Date.now() - openMs) / 86400000);
  const positions = posList.items ?? posList.positions ?? [];
  ctx.positions = positions;
  reconcileReduceReserved(ctx, positions); // rev11: reservation persists until snapshot shrinks
  ctx.ledger = ledgerFromPositions(positions, ctx.journalByEvent);
  if (ctx.ledger.malformed) setLatch(ctx, 'position-mark-malformed');
  if (ctx.baselineEquity == null && Number.isFinite(equity) && equity > 0) {
    journalAppend(journalPath, `EQUITY baseline ${equity}`); // persist first
    ctx.baselineEquity = equity;
  }
  ctx.cumRet = ctx.baselineEquity && Number.isFinite(equity)
    ? equity / ctx.baselineEquity - 1 : NaN;
  ctx.dayRet = ctx.cumRet;
  ctx.mppm = Number.isFinite(ctx.cumRet) ? mppmApprox(ctx.cumRet, Math.max(0.001, Math.abs(ctx.cumRet) / Math.sqrt(Math.max(1, ctx.elapsedDays || 1)))) : NaN; // conservative: day gate uses cum until daily marks wired
  const markets = ctx.phase === 'trade' && !ctx.latched ? await scanMarkets() : [];
  const results = await runCycle(client, ctx, () => decide(markets, ctx));
  for (const r of results) if (r.ok && r.filled) recordFill(ctx, r.client_order_id);
  writeFileSync(journalPath + '.heartbeat', String(Date.now()));
  console.log(new Date().toISOString(), 'equity', equity, 'phase', ctx.phase,
    'markets', markets.length, 'orders', results.map((r) => r.why || r.client_order_id).join(',') || 'none',
    'fills', ctx.fills.size, 'latched', ctx.latched);
  if (watchdogGate(ctx, Date.now(), pollSec * 3000, prevHeartbeat) && prevHeartbeat) console.warn('watchdog: stale heartbeat, entries latched');
  const fg = fillsGateStatus(ctx); if (fg.overdue) console.warn('fills gate overdue', fg.fills, '/', fg.gate);
}

async function main() {
  if (CFG.dryRun) {
    console.log('DRY_RUN runner idle, no orders. Sri: DRY_RUN=0 CT_API_KEY=... COMMIT8=<submitted8> node runner.mjs');
    return;
  }
  if (!process.env.CT_API_KEY || !/^[0-9a-f]{8}$/.test(commit8)) {
    console.error('missing CT_API_KEY/COMMIT8'); process.exit(2);
  }
  const release = acquireLock(journalPath);
  const prior = readJournal(journalPath, commit8);
  if (prior.pending.size) console.warn('pending INTENT without RESULT (crash?):', [...prior.pending].join(','), '- tags not reused');
  const ctx = {
    live: true, journalPath, tagger: makeTagger(commit8, journalPath),
    latched: prior.latched, fills: prior.fills, reservedUsd: 0,
    baselineEquity: prior.baselineEquity, journalByEvent: prior.byEvent,
    ledger: { committedUsd: 0, byEvent: new Map() }, heartbeat: existsSync(journalPath + '.heartbeat') ? Number(readFileSync(journalPath + '.heartbeat','utf8')) || Date.now() : Date.now(), reduceReserved: prior.reduceReserved,
  };
  if (prior.pending.size) setLatch(ctx, 'pending-intent-reconcile');
  if (prior.torn) setLatch(ctx, 'journal-torn-reconcile');
  if (prior.unknown?.size) setLatch(ctx, 'journal-unknown-reconcile');
  const client = { postOrder: (payload) => api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) }) };
  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop = true; });
  try {
    do {
      try { await cycle(ctx, client); }
      catch (err) { console.error(new Date().toISOString(), 'cycle error', err.message); }
      if (process.env.ONCE === '1' || stop) break;
      await new Promise((r) => setTimeout(r, pollSec * 1000));
    } while (!stop);
  } finally { release(); }
}
main().catch((err) => { console.error(err.message); process.exit(1); });
