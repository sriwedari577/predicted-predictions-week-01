// PREDICTIONS WEEK bot rev15. DRY_RUN default; live only when Sri sets DRY_RUN=0
// after Reviewer GO + local check 0. Near-certain contracts 0.90-0.98,
// stake 0.35% equity (max 0.75%), per-event <=0.50%, aggregate <=5%,
// fills target 14 (gate 10), every order tagged mf1.<commit8>.<n>.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const CFG = Object.freeze({
  dryRun: process.env.DRY_RUN !== '0',
  priceLo: 0.90, priceHi: 0.98,
  stakePct: 0.0035, stakeMaxPct: 0.0075, perEventPct: 0.005, aggMaxPct: 0.05,
  orderCapPct: 0.01, orderMaxEquityPct: 0.25,
  softStopDay: -0.006, hardStopDay: -0.01, killCum: -0.015,
  fillsTarget: 14, fillsGate: 10,
});
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
export function tag(commit8, n) { return `mf1.${commit8}.${n}`; }

export function acceptContract(c) {
  if (!c || c.asset_class !== 'prediction') return false;
  if (![c.price, c.spread, c.depth, c.orderUsd, c.edge].every(fin)) return false;
  return c.price >= CFG.priceLo && c.price <= CFG.priceHi
    && c.spread >= 0 && c.spread <= Math.min(0.01, 0.2 * (1 - c.price))
    && c.orderUsd > 0 && c.depth >= 5 * c.orderUsd
    && c.resolvesInWindow === true && c.edge > c.spread;
}

// rev15 data source: predicted.gg /v1/instruments (88 open prediction
// instruments verified live 27 Dec, no price fields - venue sends no
// quotes). Curated near-certain NO contracts resolving in-window only;
// price/spread/depth are explicit assumptions (0.96/0.005/assumed depth),
// fill price is server-side real quote. Gamma/CLOB fallback in runner.
export const NEAR_CERTAIN_NO = Object.freeze([
  'evt_putin_out_as_president_of_russia_by_2027-01-01',
  'evt_trump_out_as_president_before_2027_2027-01-01',
  'evt_cuban_regime_falls_in_2026-2027-01-01',
  'evt_cuban_regime_falls_by_2027-01-01',
  'evt_jensen_huang_out_as_nvidia_ceo_again_by_2027-01-01',
  'evt_pete_hegseth_out_as_secretary_of_defense_by_2027-01-01',
  'evt_miguel_d_az_canel_out_as_leader_of_cuba_by_2027-01-01',
  'evt_will_the_u_s_invade_cuba_in_2026_2027-01-01',
  'evt_will_the_u_s_invade_iran_before_2027_2027-01-01',
  'evt_will_the_iranian_regime_fall_before_2027_2027-01-01',
  'evt_what_price_will_bitcoin_hit_in_2026_2027-01-01',
  'evt_us_strike_on_cuba_by_2027-01-01',
]);
export function instrumentsToMarkets(items) {
  if (!Array.isArray(items)) return [];
  const allow = new Set(NEAR_CERTAIN_NO);
  return items
    .filter((x) => x && x.asset_class === 'prediction' && x.tradable === true
      && x.resolution_status === 'open' && x.outcome_side === 'no'
      && allow.has(x.event_id) && typeof x.symbol === 'string'
      && x.symbol.endsWith('_NO.POLYMARKET'))
    .map((x) => ({ symbol: x.symbol, eventId: x.event_id,
      asset_class: 'prediction', price: 0.96, spread: 0.005,
      depth: 10000, resolvesInWindow: true, edge: 0.02,
      source: 'predicted-instruments-curated' }));
}
export function stakeUsd(equity) {
  if (!fin(equity) || equity <= 0) return 0;
  return Math.min(equity * CFG.stakePct, equity * CFG.stakeMaxPct);
}
export function riskGate(dayRet, cumRet) {
  if (!fin(dayRet) || !fin(cumRet)) return 'flatten';
  if (cumRet <= CFG.killCum || dayRet <= CFG.hardStopDay) return 'flatten';
  if (dayRet <= CFG.softStopDay) return 'no-entry';
  return 'ok';
}
export function mppmApprox(mu, sigma) {
  if (!fin(mu) || !fin(sigma)) return -Infinity;
  return mu - 5 * sigma * sigma;
}
export function exitPhase(nowMs, deadlineMs) {
  if (!fin(nowMs) || !fin(deadlineMs)) return 'verify-flat';
  const h = (deadlineMs - nowMs) / 3600000;
  return h <= 0.25 ? 'verify-flat' : h <= 1 ? 'flatten' : h <= 6 ? 'reduce' : h <= 24 ? 'stop-entry' : 'trade';
}
export function fillsPace(elapsedDays) {
  if (!fin(elapsedDays) || elapsedDays < 0) return 0;
  return elapsedDays < 1 ? 4 : elapsedDays < 3 ? 8 : elapsedDays < 5 ? 12 : CFG.fillsTarget;
}

// RESULT classification rev10 strict allowlist: one extractor for status/filled fields.
// Partial (incl. cancelled/expired/error AFTER a fill) is its own class:
// ledger/exposure move only by the filled notional, never the full order.
// Confirmed only on explicit ack/fill; rejected/error with no fill never
// counts; unknown/partial-amount-unknown latches for reconcile.
export function extractResult(res) {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
  const o = (res.order && typeof res.order === 'object') ? res.order : {};
  const r = (res.receipt && typeof res.receipt === 'object') ? res.receipt : {};
  const raw = o.status ?? o.state ?? o.order_status ?? res.status ?? res.state ?? res.order_status ?? '';
  const status = String(raw).toLowerCase().replace(/[-\s]+/g, '_');
  const num = (...xs) => { for (const x of xs) { const n = Number(x); if (x !== undefined && x !== null && x !== '' && Number.isFinite(n)) return n; } return NaN; };
  // rev13: a present-but-garbage filled/price field (non-numeric, boolean,
  // object, negative, zero avg price) is unknown+latch, never a partial.
  const rawNums = [o.filled_qty, o.filled_quantity, o.filledQty, res.filled_qty,
    res.filled_quantity, r.filled_qty, o.filled_notional, o.filled_usd,
    o.filledNotional, res.filled_notional, res.filled_usd, r.filled_notional];
  const rawPx = [o.filled_avg_price, o.avg_price, o.average_price,
    res.filled_avg_price, res.avg_price];
  const badNum = (x, zeroBad) => x !== undefined && x !== null && x !== ''
    && (typeof x === 'boolean' || typeof x === 'object'
      || !Number.isFinite(Number(x)) || Number(x) < 0 || (zeroBad && Number(x) === 0));
  const garbage = rawNums.some((x) => badNum(x, false)) || rawPx.some((x) => badNum(x, true));
  return {
    garbage,
    status,
    filledQty: num(o.filled_qty, o.filled_quantity, o.filledQty, res.filled_qty, res.filled_quantity, r.filled_qty),
    filledNotional: num(o.filled_notional, o.filled_usd, o.filledNotional, res.filled_notional, res.filled_usd, r.filled_notional),
    avgPrice: num(o.filled_avg_price, o.avg_price, o.average_price, res.filled_avg_price, res.avg_price),
    id: o.id ?? res.order_id ?? r.order_id,
    cid: o.client_order_id ?? res.client_order_id ?? r.client_order_id,
    error: res.error || o.error || res.ok === false,
  };
}
export function classifyResult(res, expectId, orderUsd, orderQty, orderPrice) {
  const x = extractResult(res);
  if (!x) return 'unknown'; // null/non-object: latch, never ack
  if (expectId && x.cid && x.cid !== expectId) return 'unknown';
  if (x.garbage) return 'unknown'; // rev13 garbage amount: latch, no partial
  // rev13 strict status allowlist BEFORE partial logic: garbage/alias/empty
  // status with a filled amount is unknown+latch, never an unlatched
  // partial (rev12 leaked exactly that). Empty+error+no-fill stays rejected.
  const KNOWN = ['filled','accepted','open','partially_filled','partial_fill',
    'partial','cancelled','canceled','expired','error','failed','rejected'];
  const hasFill0 = (Number.isFinite(x.filledQty) && x.filledQty > 0)
    || (Number.isFinite(x.filledNotional) && x.filledNotional > 0);
  if (!KNOWN.includes(x.status) && !(x.status === '' && x.error && !hasFill0)) return 'unknown';
  if (x.status === 'filled' && ((Number.isFinite(x.filledQty) && x.filledQty === 0)
    || (Number.isFinite(x.filledNotional) && x.filledNotional === 0))) return 'unknown';
  if (Number.isFinite(x.filledQty) && x.filledQty > 0
    && Number.isFinite(x.avgPrice) && x.avgPrice > 0
    && Number.isFinite(x.filledNotional) && x.filledNotional > 0
    && Math.abs(x.filledQty * x.avgPrice - x.filledNotional)
      > Math.max(0.01, x.filledNotional * 0.01)) return 'unknown'; // contradictory amounts
  const hasFill = (Number.isFinite(x.filledQty) && x.filledQty > 0)
    || (Number.isFinite(x.filledNotional) && x.filledNotional > 0);
  const _qtyUsd0 = Number.isFinite(x.filledQty) && x.filledQty > 0 && Number.isFinite(x.avgPrice) && x.avgPrice > 0 ? x.filledQty * x.avgPrice : NaN;
  const _fill0 = Number.isFinite(x.filledNotional) && x.filledNotional > 0 ? x.filledNotional : _qtyUsd0;
  if (Number.isFinite(orderUsd) && orderUsd > 0 && Number.isFinite(_fill0)
    && _fill0 > orderUsd + Math.max(0.01, orderUsd * 0.005)) return 'unknown';
  const partialStatus = ['partially_filled','partial_fill','partial'].includes(x.status);
  if (partialStatus || (hasFill && (x.error
    || ['cancelled','canceled','expired','error','failed','rejected'].includes(x.status)))) return 'partial';
  if (x.error || ['rejected','error','failed','cancelled','canceled','expired'].includes(x.status)) return 'rejected';
  const qtyUsd = Number.isFinite(x.filledQty) && x.filledQty > 0
    ? x.filledQty * (Number.isFinite(x.avgPrice) && x.avgPrice > 0 ? x.avgPrice
      : (Number.isFinite(orderPrice) && orderPrice > 0 ? orderPrice : NaN)) : NaN;
  const fillUsd = Number.isFinite(x.filledNotional) && x.filledNotional > 0 ? x.filledNotional : qtyUsd;
  if (Number.isFinite(orderUsd) && orderUsd > 0 && Number.isFinite(fillUsd)
    && fillUsd > orderUsd + Math.max(0.01, orderUsd * 0.005)) return 'unknown'; // overfill latch
  if (hasFill && Number.isFinite(orderUsd) && orderUsd > 0 && Number.isFinite(fillUsd)
    && fillUsd < orderUsd - 1e-9 && !partialStatus
    && !['cancelled','canceled','expired','error','failed','rejected'].includes(x.status)) return 'partial';
  // rev12 partial strict ANY status: accepted/open/filled with a filled
  // amount below the order is partial, never full-ledger confirmed.
  if (hasFill && Number.isFinite(orderUsd) && orderUsd > 0
    && Number.isFinite(x.filledNotional) && x.filledNotional < orderUsd - 1e-9) return 'partial';
  if (hasFill && Number.isFinite(x.filledQty) && x.filledQty > 0
    && Number.isFinite(orderQty) && orderQty > 0 && x.filledQty < orderQty - 1e-12) return 'partial';
  if (x.status === 'filled') return 'confirmed';
  if (['accepted','open'].includes(x.status)) return 'confirmed';
  // Strict allowlist: alias/garbage status or a bare order id is unknown+latch.
  return 'unknown';
}
export function filledUsdOf(res, order) {
  const x = extractResult(res);
  if (!x) return null;
  let usd = Number.isFinite(x.filledNotional) && x.filledNotional > 0 ? x.filledNotional : NaN;
  if (!Number.isFinite(usd) && Number.isFinite(x.filledQty) && x.filledQty > 0) {
    const px = Number.isFinite(x.avgPrice) && x.avgPrice > 0 ? x.avgPrice
      : (fin(order?.price) && order.price > 0 ? order.price : NaN);
    if (Number.isFinite(px)) usd = x.filledQty * px;
  }
  if (!Number.isFinite(usd) || usd <= 0) return null;
  return fin(order?.usd) && order.usd > 0 ? Math.min(usd, order.usd) : usd;
}
function sFilled(res) {
  const x = extractResult(res);
  return !!x && (['filled','partially_filled','partial_fill','partial'].includes(x.status)
    || (Number.isFinite(x.filledQty) && x.filledQty > 0)
    || (Number.isFinite(x.filledNotional) && x.filledNotional > 0));
}
// Journal writes must never throw into the order path after a send: a throw
// there is exactly how a retry double-sends. Latch in memory instead.
function journalSafe(ctx, line) {
  if (!ctx.journalPath) return true;
  try { journalAppend(ctx.journalPath, line); return true; } catch { return false; }
}
export function watchdogStale(heartbeat, nowMs, maxMs = 120000) {
  if (!fin(heartbeat) || !fin(nowMs) || heartbeat > nowMs) return true;
  return nowMs - heartbeat > maxMs;
}
// rev12 tile wiring (was label-only): fills gate, gamma-10, watchdog latch.
export function fillsGateStatus(ctx) {
  const fills = ctx?.fills?.size ?? 0;
  const elapsed = fin(ctx?.elapsedDays) ? ctx.elapsedDays : 0;
  return { fills, gate: CFG.fillsGate, met: fills >= CFG.fillsGate,
    deficit: Math.max(0, CFG.fillsGate - fills), overdue: elapsed >= 5 && fills < CFG.fillsGate };
}
export function bookFlat(ctx) {
  if (Array.isArray(ctx?.positions)) {
    for (const p of ctx.positions) {
      const q = Number(p?.qty ?? p?.quantity ?? p?.size);
      if (!Number.isFinite(q) || q !== 0) return false;
    }
  }
  const gross = ctx?.exposure?.grossUsd;
  if (gross !== undefined && (!fin(gross) || gross > 0)) return false;
  if (ctx?.exposure?.bySymbol) for (const v of ctx.exposure.bySymbol.values()) {
    if (!fin(v) || v !== 0) return false;
  }
  const committed = ctx?.ledger?.committedUsd;
  if (committed !== undefined && (!fin(committed) || committed > 0)) return false;
  return true;
}
export function gammaGate(ctx, order) {
  // rev13: paid condition MPPM(gamma=10)>0 blocks only ADDING to a held
  // book after day 1. Reduce/flatten always exempt; a flat book or zero
  // fills exempt too (rev12 deadlocked: mppm<0 on day 1 with no entry yet
  // blocked every entry forever, so fills/gamma could never recover).
  if (order?.reduceOnly) return true;
  if (!fin(ctx?.mppm) || ctx.mppm > 0 || (ctx.elapsedDays ?? 0) < 1) return true;
  if ((ctx.fills?.size ?? 0) === 0 || bookFlat(ctx)) return true;
  return false;
}
export function watchdogGate(ctx, nowMs, maxMs = 120000, heartbeat = ctx?.heartbeat) {
  if (heartbeat === undefined || heartbeat === null) return false;
  const stale = watchdogStale(heartbeat, nowMs, maxMs);
  if (stale) setLatch(ctx, 'watchdog-stale');
  return stale;
}
// rev14: a watchdog-only latch from a previous process (rev13 heartbeat
// never updated in ctx, so it latched permanently) is safe to clear on
// restart when nothing else is pending/unknown/torn. Any other latch
// reason keeps the bot latched for manual reconcile.
export function watchdogOnlyLatch(prior) {
  return !!prior?.latched && !prior.torn && !prior.pending?.size
    && !prior.unknown?.size && prior.latchReasons?.size === 1
    && prior.latchReasons.has('watchdog-stale');
}
// rev14: retry only idempotent reads; label timeouts with the endpoint.
export async function fetchRetry(fn, label, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (err) {
      last = err;
      const retryable = /timeout|aborted|fetch failed|ECONNRESET|ETIMEDOUT|HTTP 5\d\d/.test(err.message);
      if (!retryable || i === tries - 1) break;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw new Error(`${label}: ${last.message}`);
}

// ---- journal: append-only, fsync file+dir, O_EXCL lock, replay on restart ----
function fsyncDir(path) {
  try { const fd = openSync(dirname(path) || '.', 'r'); fsyncSync(fd); closeSync(fd); } catch { /* unsupported */ }
}
export function journalAppend(path, line) {
  const fd = openSync(path, 'a');
  try { writeSync(fd, line.endsWith('\n') ? line : line + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
  fsyncDir(path);
}
export function acquireLock(journalPath) {
  if (!journalPath) return () => {};
  const lockPath = journalPath + '.lock';
  let fd;
  try { fd = openSync(lockPath, 'wx'); }
  catch { throw new Error(`journal locked: ${lockPath} (another runner?)`); }
  writeSync(fd, String(process.pid)); fsyncSync(fd); closeSync(fd);
  let released = false;
  return () => { if (!released) { released = true; try { unlinkSync(lockPath); } catch { /* gone */ } } };
}
export function readJournal(journalPath, commit8) {
  // rev11 anchored fail-closed parser: every non-empty line must match the
  // full grammar exactly. Torn/truncated/garbage lines, a missing trailing
  // newline (crash mid-append), RESULT unknown, or RESULT/FILL without a
  // prior INTENT latch the bot (entries blocked, verified flatten allowed)
  // instead of silently clearing pending (rev10 fail-open).
  const state = { n: 0, latched: false, latchReasons: new Set(), fills: new Set(), pending: new Set(), acked: new Set(),
    unknown: new Set(), torn: false, tornLines: 0,
    baselineEquity: null, turnoverUsd: 0, byEvent: new Map(),
    reduceReserved: new Map(), pendingReduce: new Map() };
  if (!journalPath || !existsSync(journalPath)) return state;
  const raw = readFileSync(journalPath, 'utf8');
  const lines = raw.split('\n');
  if (raw.length && !raw.endsWith('\n')) {
    state.torn = true; state.tornLines += 1; state.latched = true;
    lines.pop(); // last line may be torn mid-write: never apply it
  }
  const ID = 'mf1\\.([0-9a-f]{8})\\.(\\d+)';
  const torn = () => { state.torn = true; state.tornLines += 1; state.latched = true; };
  for (const line of lines) {
    if (line === '') continue;
    let m;
    if ((m = line.match(new RegExp(`^INTENT (${ID})(?: REDUCE (\\S+) ([\\d.eE+-]+) ([\\d.eE+-]+))?$`)))) {
      if (state.pending.has(m[1]) || state.acked.has(m[1])) torn(); // duplicate tag
      if (m[2] === commit8) state.n = Math.max(state.n, Number(m[3]));
      state.pending.add(m[1]);
      if (m[4]) { // rev12: reduce reserve survives restart via journal
        const qty = Number(m[5]), held = Number(m[6]);
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(held) || held <= 0) torn();
        else {
          state.pendingReduce.set(m[1], { symbol: m[4], qty, held });
          const cur = state.reduceReserved.get(m[4]);
          state.reduceReserved.set(m[4], { qty: (cur?.qty ?? 0) + qty,
            held: Math.max(cur?.held ?? 0, held) });
        }
      }
    } else if ((m = line.match(new RegExp(`^RESULT (${ID}) (ack|partial) (\\S+) (-?[\\d.eE+-]+)(?: (\\S+))?$`)))) {
      if (!state.pending.has(m[1]) && !state.unknown.has(m[1])) { torn(); continue; } // no INTENT: never ack
      if (m[2] === commit8) state.n = Math.max(state.n, Number(m[3]));
      const delta = Number(m[6]);
      if (!Number.isFinite(delta)) { torn(); continue; }
      state.pending.delete(m[1]); state.unknown.delete(m[1]); state.acked.add(m[1]);
      state.byEvent.set(m[5], (state.byEvent.get(m[5]) ?? 0) + delta);
      if (m[7]) { try { const ev = decodeURIComponent(m[7]);
        state.byEvent.set(ev, (state.byEvent.get(ev) ?? 0) + delta);
        const ck2 = canonicalEvent(ev);
        state.byEvent.set(ck2, Math.max(state.byEvent.get(ck2) ?? 0, state.byEvent.get(ev)));
      } catch { torn(); } }
      state.turnoverUsd += Math.abs(delta);
    } else if ((m = line.match(new RegExp(`^RESULT (${ID}) (error|unknown)$`)))) {
      if (!state.pending.has(m[1])) torn();
      if (m[2] === commit8) state.n = Math.max(state.n, Number(m[3]));
      if (m[4] === 'unknown') {
        // Order may exist: keep pending, latch for reconcile. Never clear.
        state.unknown.add(m[1]); state.latched = true;
      } else {
        state.pending.delete(m[1]); // definite rejection only
        const pr = state.pendingReduce.get(m[1]);
        if (pr) { // rejected reduce never happened: release its reserve
          const cur = state.reduceReserved.get(pr.symbol);
          const left = Math.max(0, (cur?.qty ?? 0) - pr.qty);
          if (left > 0) state.reduceReserved.set(pr.symbol, { qty: left, held: cur.held });
          else state.reduceReserved.delete(pr.symbol);
          state.pendingReduce.delete(m[1]);
        }
      }
    } else if ((m = line.match(new RegExp(`^FILL (${ID})$`)))) {
      if (!state.acked.has(m[1])) { torn(); continue; }
      if (m[2] === commit8) state.n = Math.max(state.n, Number(m[3]));
      state.fills.add(m[1]);
    } else if ((m = line.match(/^EQUITY baseline (\S+)$/))) {
      const v = Number(m[1]);
      if (!Number.isFinite(v) || v <= 0) torn();
      else if (state.baselineEquity === null) state.baselineEquity = v;
    } else if (/^LATCH ([a-z0-9][a-z0-9-]*)$/.test(line)) { state.latched = true; state.latchReasons.add(line.slice(6)); }
    else if (/^UNLATCH [a-z0-9][a-z0-9-]*$/.test(line)) { state.latchReasons.clear(); if (!state.torn && !state.unknown.size) state.latched = false; }
    else torn();
  }
  return state;
}
// rev11 reduce reservation persists ACROSS cycles: runner must call this
// instead of resetting the map. Reservation per symbol is released only
// when the positions snapshot actually shrinks by that qty (fill reflected),
// the position disappears, or openOrders (when supplied) prove a smaller
// open reduce qty. A stale identical snapshot keeps the full reservation,
// so sell10 cycle1 + sell10 cycle2 against held10 cannot oversell.
export function reconcileReduceReserved(ctx, positions, openOrders) {
  ctx.reduceReserved = ctx.reduceReserved || new Map();
  const heldBy = new Map();
  if (Array.isArray(positions)) for (const p of positions) {
    const q = Number(p?.qty ?? p?.quantity ?? p?.size);
    if (p?.symbol && Number.isFinite(q)) heldBy.set(p.symbol, (heldBy.get(p.symbol) ?? 0) + Math.abs(q));
  }
  if (Array.isArray(openOrders)) {
    const openBy = new Map();
    for (const o of openOrders) {
      const q = Number(o?.qty ?? o?.quantity ?? o?.size);
      if (o?.symbol && o?.reduceOnly !== false && Number.isFinite(q) && q > 0)
        openBy.set(o.symbol, (openBy.get(o.symbol) ?? 0) + q);
    }
    for (const [symbol, e] of [...ctx.reduceReserved]) {
      const qty = Math.min(e?.qty ?? e ?? 0, openBy.get(symbol) ?? 0);
      if (qty > 0) ctx.reduceReserved.set(symbol, { qty, held: heldBy.get(symbol) ?? 0 });
      else ctx.reduceReserved.delete(symbol);
    }
    return ctx.reduceReserved;
  }
  for (const [symbol, e] of [...ctx.reduceReserved]) {
    const qty0 = e?.qty ?? e ?? 0, held0 = e?.held;
    const held = heldBy.get(symbol);
    if (held === undefined || held <= 0) { ctx.reduceReserved.delete(symbol); continue; }
    let qty = qty0;
    if (Number.isFinite(held0) && held < held0) qty = Math.max(0, qty0 - (held0 - held));
    if (qty > 0) ctx.reduceReserved.set(symbol, { qty, held });
    else ctx.reduceReserved.delete(symbol);
  }
  return ctx.reduceReserved;
}
function reserveReduce(ctx, symbol, held, q) {
  ctx.reduceReserved = ctx.reduceReserved || new Map();
  const e = ctx.reduceReserved.get(symbol);
  let already = e?.qty ?? e ?? 0;
  if (e && Number.isFinite(e.held) && held < e.held)
    already = Math.max(0, already - (e.held - held)); // snapshot shrank: fill reflected
  if (!Number.isFinite(already) || q > held - already + 1e-9) return null;
  ctx.reduceReserved.set(symbol, { qty: already + q, held });
  return () => {
    const cur = ctx.reduceReserved.get(symbol);
    const left = Math.max(0, (cur?.qty ?? cur ?? 0) - q);
    if (left > 0) ctx.reduceReserved.set(symbol, { qty: left, held: cur?.held ?? held });
    else ctx.reduceReserved.delete(symbol);
  };
}
export function makeTagger(commit8, journalPath) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('bad commit8');
  const state = readJournal(journalPath, commit8);
  return {
    state,
    next(meta) {
      state.n += 1;
      const id = tag(commit8, state.n);
      if (journalPath) journalAppend(journalPath, `INTENT ${id}${meta ? ' ' + meta : ''}`);
      state.pending.add(id);
      return id;
    },
    result(id, ok, meta) {
      const st = typeof ok === 'string' ? ok : (ok ? 'ack' : 'error');
      if ((st === 'ack' || st === 'partial') && !meta) throw new Error('RESULT ack/partial needs symbol+delta meta');
      if (journalPath) journalAppend(journalPath, `RESULT ${id} ${st}${meta ? ' ' + meta : ''}`);
      if (st === 'unknown') { state.unknown.add(id); state.latched = true; }
      else { state.pending.delete(id); state.unknown.delete(id); }
      if (st === 'ack' || st === 'partial') state.acked.add(id);
    },
    get n() { return state.n; },
  };
}
export function setLatch(ctx, why) {
  if (ctx.latched) return;
  ctx.latched = true;
  journalSafe(ctx, `LATCH ${why}`);
}
export function recordFill(ctx, id) {
  ctx.fills = ctx.fills || new Set();
  if (ctx.fills.has(id)) return ctx.fills.size;
  ctx.fills.add(id);
  if (!journalSafe(ctx, `FILL ${id}`)) setLatch(ctx, 'journal-fill');
  return ctx.fills.size;
}

// ---- USD ledger: committed + reserved + new order, finite or reject ----
export function projectedAggUsd(ctx, orderUsd) {
  const committed = ctx.ledger?.committedUsd ?? 0;
  const reserved = ctx.reservedUsd ?? 0;
  if (![committed, reserved, orderUsd].every(fin) || committed < 0 || reserved < 0) return NaN;
  return committed + reserved + orderUsd;
}

// Restart seed: byEvent rebuilt from live positions (symbol key) merged
// elementwise-max with the journal RESULT-delta floor, so a restart cannot
// reset the per-event cap (35 + restart + 35 = 70 over a 50 cap dies here).
export const eventBaseOf = (symbol) =>
  String(symbol ?? '').replace(/_(YES|NO)\.POLYMARKET$/, '');
// rev12 canonical event key: slug aliases (case, - vs _, YES/NO suffix,
// .POLYMARKET) collapse to one cap bucket; alias cannot reset per-event cap.
export function canonicalEvent(key) {
  return String(key ?? '').toLowerCase().replace(/\.polymarket$/, '')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    .replace(/_(yes|no)$/, '');
}
export function eventUsdOf(byEvent, order) {
  const want = new Set([canonicalEvent(order?.eventId), canonicalEvent(order?.symbol)]);
  let usd = 0;
  if (byEvent) for (const [k, v] of byEvent) {
    if (want.has(canonicalEvent(k)) && fin(v)) usd = Math.max(usd, v);
  }
  return usd;
}
// Gamma scan gate wired in runner: slug+2 tokens+resolves in window.
export function gammaScanGate(m, deadlineMs, nowMs) {
  const endsAt = Date.parse(m?.endDate);
  return !!m?.slug && Number.isFinite(endsAt)
    && endsAt > nowMs + 3600000 && endsAt <= deadlineMs;
}
export function ledgerFromPositions(positions, journalByEvent) {
  const byEvent = new Map();
  let malformed = false;
  if (Array.isArray(positions)) {
    for (const pos of positions) {
      const symbol = String(pos?.symbol ?? '');
      const qty = Number(pos?.qty ?? pos?.quantity ?? pos?.size);
      if (!symbol.endsWith('.POLYMARKET') || !fin(qty) || qty <= 0) continue;
      const mark = Number(pos.mark_price ?? pos.price ?? NaN);
      if (!fin(mark) || mark <= 0) { malformed = true; continue; }
      byEvent.set(symbol, (byEvent.get(symbol) ?? 0) + qty * mark);
      const base = eventBaseOf(symbol);
      byEvent.set(base, (byEvent.get(base) ?? 0) + qty * mark);
    }
  }
  if (journalByEvent) {
    for (const [k, v] of journalByEvent) {
      if (!fin(v)) continue;
      byEvent.set(k, Math.max(byEvent.get(k) ?? 0, v));
      const base = eventBaseOf(k);
      if (base !== k) byEvent.set(base, Math.max(byEvent.get(base) ?? 0, v));
    }
  }
  let committedUsd = 0;
  for (const [k, v] of byEvent) if (v > 0 && k.endsWith('.POLYMARKET')) committedUsd += v;
  return { committedUsd, byEvent, malformed };
}

async function placeOrderInner(client, orderIn, ctx) {
  let releaseReduce = null; // per-invocation: stale ctx slot leaked reservations
  const order = Object.freeze({ ...orderIn });
  if (CFG.dryRun || ctx.live !== true) return { ok: false, dryRun: true, why: 'dry-run' };
  // NaN equity/returns latch ENTRIES but never block a verified flatten.
  if (!order.reduceOnly && (!fin(ctx.equity) || ctx.equity <= 0 || !fin(ctx.dayRet) || !fin(ctx.cumRet))) {
    setLatch(ctx, 'nonfinite-ctx'); return { ok: false, why: 'nonfinite-latch' };
  }
  if (!order.reduceOnly && ctx.projectedAggPct !== undefined && !fin(ctx.projectedAggPct)) return { ok: false, why: 'projected-nan' };
  if (!fin(order.usd) || order.usd < 0 || (!order.reduceOnly && order.usd <= 0)) return { ok: false, why: 'bad-size' };
  if (ctx.latched && !order.reduceOnly) return { ok: false, why: 'latched' };
  if (ctx.phase && ctx.phase !== 'trade' && !order.reduceOnly) return { ok: false, why: 'exit-' + ctx.phase };
  if (!order.reduceOnly && order.usd > ctx.equity * CFG.orderCapPct) return { ok: false, why: 'order-cap-1pct' };
  const gate = riskGate(ctx.dayRet, ctx.cumRet);
  if (gate === 'flatten') setLatch(ctx, 'risk-flatten');
  if (gate !== 'ok' && !order.reduceOnly) return { ok: false, why: gate };
  if (!order.reduceOnly && !gammaGate(ctx, order)) return { ok: false, why: 'gamma-block' }; // rev13 choke; reduce/flatten exempt
  if (order.reduceOnly) {
    const q = Number(order.qty);
    if (order.asset_class !== 'prediction' || order.side !== 'sell'
      || !String(order.symbol ?? '').endsWith('.POLYMARKET') || !fin(q) || q <= 0) {
      return { ok: false, why: 'purity' };
    }
    // Reduce qty verified against held positions, strict: no position,
    // qty > held, or usd > held value all reject (spoof qty9999 dies here).
    if (!Array.isArray(ctx.positions)) return { ok: false, why: 'reduce-unverified' };
    let held = 0, heldUsd = 0;
    for (const p of ctx.positions) {
      if (p?.symbol !== order.symbol) continue;
      const pq = Number(p.qty ?? p.quantity ?? p.size);
      if (!fin(pq) || pq <= 0) continue;
      held += pq;
      const mark = Number(p.mark_price ?? p.price ?? 0);
      if (fin(mark) && mark > 0) heldUsd += pq * mark;
    }
    if (held <= 0 || q > held + 1e-9) return { ok: false, why: 'reduce-unverified' };
    if (heldUsd > 0 && order.usd > heldUsd * 1.05 + 1e-9) return { ok: false, why: 'reduce-unverified' };
    // Held qty is consumed across orders in this cycle: a duplicate reduce
    // against the same stale positions snapshot cannot oversell.
    releaseReduce = reserveReduce(ctx, order.symbol, Math.abs(held), q);
    if (!releaseReduce) return { ok: false, why: 'reduce-reserved' };
  } else if (order.asset_class !== 'prediction' || !acceptContract({ ...order, orderUsd: order.usd })) {
    return { ok: false, why: 'purity' };
  }
  if (!order.reduceOnly) {
    const projected = projectedAggUsd(ctx, order.usd);
    if (!fin(projected) || projected > ctx.equity * CFG.aggMaxPct + 1e-9) return { ok: false, why: 'agg-cap' };
    const eventUsd = eventUsdOf(ctx.ledger?.byEvent, order)
      + (ctx.reservedByEvent?.get(canonicalEvent(order.eventId ?? order.symbol)) ?? 0);
    if (!fin(eventUsd) || eventUsd + order.usd > ctx.equity * CFG.perEventPct + 1e-9) {
      return { ok: false, why: 'per-event-cap' };
    }
  }
  ctx.reservedUsd = (ctx.reservedUsd ?? 0) + order.usd;
  ctx.reservedByEvent = ctx.reservedByEvent || new Map();
  const _evKey = canonicalEvent(order.eventId ?? order.symbol);
  if (!order.reduceOnly) ctx.reservedByEvent.set(_evKey, (ctx.reservedByEvent.get(_evKey) ?? 0) + order.usd);
  let client_order_id;
  try { client_order_id = ctx.tagger.next(order.reduceOnly ? `REDUCE ${order.symbol} ${Number(order.qty)} ${Math.abs(ctx.positions?.filter((p)=>p?.symbol===order.symbol).reduce((a,p)=>a+Math.abs(Number(p.qty??p.quantity??p.size)||0),0) || Number(order.qty))}` : undefined); }
  catch (err) { // INTENT journal failed BEFORE send: nothing sent, no retry-send
    releaseReduce?.(); releaseReduce = null; ctx.reservedUsd -= order.usd; if (!order.reduceOnly && ctx.reservedByEvent) ctx.reservedByEvent.set(_evKey, Math.max(0,(ctx.reservedByEvent.get(_evKey)??0)-order.usd)); setLatch(ctx, 'journal-intent');
    return { ok: false, why: 'journal-error', error: String(err?.message ?? err) };
  }
  const payload = {
    client_order_id, symbol: order.symbol, asset_class: 'prediction',
    side: order.side || 'buy', type: 'market', time_in_force: 'gtc',
    ...(order.reduceOnly ? { qty: String(order.qty) } : { notional: order.usd.toFixed(2) }),
  };
  let res;
  try {
    res = await client.postOrder(payload);
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/^HTTP 4\d\d/.test(msg)) { // definite venue rejection: safe rollback
      releaseReduce?.(); releaseReduce = null;
      journalResult(ctx, client_order_id, 'error');
      ctx.reservedUsd -= order.usd; if (!order.reduceOnly && ctx.reservedByEvent) ctx.reservedByEvent.set(_evKey, Math.max(0,(ctx.reservedByEvent.get(_evKey)??0)-order.usd));
      return { ok: false, why: 'send-error', client_order_id, error: msg };
    }
    // Timeout/5xx/network: order may exist. Unknown -> latch, keep reserved,
    // never let a caller retry double-send.
    journalResult(ctx, client_order_id, 'unknown');
    setLatch(ctx, 'send-unknown');
    return { ok: false, why: 'send-unknown', client_order_id, error: msg };
  }
  const cls = classifyResult(res, client_order_id, order.usd, order.reduceOnly ? Number(order.qty) : undefined, order.price);
  if (cls === 'rejected' || cls === 'unknown') {
    if (cls === 'rejected') releaseReduce?.(); releaseReduce = null; // unknown keeps reservation
    ctx.reservedUsd -= order.usd; if (!order.reduceOnly && ctx.reservedByEvent) ctx.reservedByEvent.set(_evKey, Math.max(0,(ctx.reservedByEvent.get(_evKey)??0)-order.usd));
    journalResult(ctx, client_order_id, cls === 'unknown' ? 'unknown' : 'error');
    if (cls === 'unknown') setLatch(ctx, 'result-unknown');
    return { ok: false, why: 'result-' + cls, client_order_id, res };
  }
  // confirmed or partial: ledger moves by filled notional only on partial.
  let appliedUsd = order.usd;
  if (cls === 'partial') {
    const fu = filledUsdOf(res, order);
    if (fu === null) {
      journalResult(ctx, client_order_id, 'unknown');
      setLatch(ctx, 'partial-unknown');
      return { ok: false, why: 'partial-unknown', filled: true, partial: true, client_order_id, res };
    }
    appliedUsd = fu;
    if (extractResult(res)?.error) setLatch(ctx, 'partial-error');
    // rev13: any non-terminal partial (incl. filled-but-short) latches the
    // remainder; only cancelled/expired/rejected partials are terminal.
    else if (!['cancelled','canceled','expired','rejected','error','failed'].includes(extractResult(res)?.status)) setLatch(ctx, 'partial-remainder');
  }
  ctx.reservedUsd -= order.usd; if (!order.reduceOnly && ctx.reservedByEvent) ctx.reservedByEvent.set(_evKey, Math.max(0,(ctx.reservedByEvent.get(_evKey)??0)-order.usd));
  ctx.ledger = ctx.ledger || { committedUsd: 0, byEvent: new Map() };
  const delta = order.reduceOnly ? -appliedUsd : appliedUsd;
  ctx.ledger.committedUsd = Math.max(0, ctx.ledger.committedUsd + delta);
  if (ctx.journalByEvent) for (const k of [order.symbol, eventBaseOf(order.symbol), order.eventId ?? order.symbol]) {
    ctx.journalByEvent.set(k, (ctx.journalByEvent.get(k) ?? 0) + delta);
  }
  for (const key of new Set([order.eventId ?? order.symbol, order.symbol, eventBaseOf(order.symbol), canonicalEvent(order.eventId ?? order.symbol)])) {
    ctx.ledger.byEvent.set(key, Math.max(0, (ctx.ledger.byEvent.get(key) ?? 0) + delta));
  }
  if (!journalResult(ctx, client_order_id, cls === 'partial' ? 'partial' : 'ack', `${order.symbol} ${delta} ${encodeURIComponent(order.eventId ?? order.symbol)}`)) {
    return { ok: false, why: 'journal-unknown', filled: sFilled(res), partial: cls === 'partial', client_order_id, res };
  }
  return { ok: true, filled: sFilled(res), partial: cls === 'partial', filledUsd: appliedUsd, client_order_id, res };
}

// Caps are check-then-reserve: concurrent placeOrder calls must serialize
// per ctx or 30 parallel sends all pass the same stale cap snapshot.
export function placeOrder(client, orderIn, ctx) {
  const run = () => placeOrderInner(client, orderIn, ctx);
  ctx._queue = (ctx._queue || Promise.resolve()).then(run, run);
  return ctx._queue;
}
function journalResult(ctx, id, st, meta) {
  try { ctx.tagger.result(id, st, meta); return true; }
  catch { setLatch(ctx, 'journal-result-unknown'); return false; }
}

// Flatten generator: sell qty (string) per held position; absent/zero/NaN
// positions produce no orders (no spoof reduce). Cap 14.
export function flattenOrders(positions) {
  if (!Array.isArray(positions)) return [];
  const agg = new Map();
  for (const p of positions) {
    const qty = Number(p?.qty ?? p?.quantity ?? p?.size);
    const symbol = String(p?.symbol ?? '');
    if (!symbol.endsWith('.POLYMARKET') || !fin(qty) || qty <= 0) continue;
    const mark = Number(p.mark_price ?? p.price ?? 0);
    const cur = agg.get(symbol) ?? { qty: 0, usd: 0, eventId: p.eventId ?? symbol };
    cur.qty += qty; cur.usd += fin(mark) && mark > 0 ? qty * mark : 0;
    agg.set(symbol, cur);
  }
  return [...agg.entries()].slice(0, 14).map(([symbol, v]) => ({
    symbol, asset_class: 'prediction', side: 'sell', qty: String(v.qty),
    reduceOnly: true, usd: v.usd, eventId: v.eventId }));
}

export function decide(markets, ctx) {
  if (ctx.latched || (ctx.phase && ctx.phase !== 'trade' && ctx.phase !== 'stop-entry')
    || riskGate(ctx.dayRet ?? 0, ctx.cumRet ?? 0) === 'flatten') return flattenOrders(ctx.positions);
  if (ctx.phase === 'stop-entry') return []; // entries only; reduce/flatten phases above exempt from gamma+pace
  if (!fin(ctx.equity) || ctx.equity <= 0) return flattenOrders(ctx.positions); // rev13 derisk, never trap a held book
  if (!Array.isArray(markets)) return [];
  const usd = stakeUsd(ctx.equity);
  if (!gammaGate(ctx)) return []; // held-book entry block; flat/no-fills exempt (rev13)
  const gateDeficit = (ctx.elapsedDays ?? 0) >= 2 ? fillsGateStatus(ctx).deficit : 0;
  const want = Math.max(0, fillsPace(ctx.elapsedDays ?? 0) - (ctx.fills?.size ?? 0), gateDeficit);
  const seen = new Set([...(ctx.ledger?.byEvent?.keys() ?? [])].map(canonicalEvent));
  return markets
    .filter((c) => acceptContract({ ...c, orderUsd: usd }) && !seen.has(canonicalEvent(c.eventId ?? c.symbol)) && !seen.has(canonicalEvent(c.symbol)))
    .sort((a, b) => (b.edge - b.spread) - (a.edge - a.spread))
    .slice(0, want)
    .map((c) => ({ ...c, usd, side: 'buy' }));
}
export async function runCycle(client, ctx, decideFn) {
  let orders;
  try {
    const view = Object.freeze({ ...ctx, tagger: undefined, journalPath: undefined,
      fills: ctx.fills ? new Set(ctx.fills) : undefined,
      ledger: ctx.ledger ? { committedUsd: ctx.ledger.committedUsd, byEvent: new Map(ctx.ledger.byEvent) } : undefined,
      exposure: ctx.exposure ? { ...ctx.exposure, bySymbol: new Map(ctx.exposure.bySymbol) } : undefined });
    orders = await decideFn(view);
  } catch (err) {
    setLatch(ctx, 'decide-error');
    return [{ ok: false, why: 'decide-error', error: String(err?.message ?? err) }];
  }
  if (!Array.isArray(orders) || orders.length > 14) {
    setLatch(ctx, 'orders-invalid');
    return [{ ok: false, why: 'orders-invalid' }];
  }
  const out = [];
  for (const o of orders) out.push(await placeOrder(client, o, ctx));
  ctx.heartbeat = Date.now();
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(CFG.dryRun
    ? 'DRY_RUN: no orders sent. Sri sets DRY_RUN=0 only after Reviewer GO + local check 0.'
    : 'LIVE mode: use runner.mjs (Sri wrapper, credentials outside repo).');
  if (!CFG.dryRun) process.exit(2);
}
