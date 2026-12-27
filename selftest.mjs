import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CFG, acceptContract, canonicalEvent, classifyResult, decide, eventUsdOf, fillsGateStatus, flattenOrders, exitPhase, gammaGate, gammaScanGate, journalAppend, ledgerFromPositions, makeTagger, projectedAggUsd, readJournal, reconcileReduceReserved, recordFill, riskGate, setLatch, stakeUsd, tag, watchdogGate, watchdogOnlyLatch, fetchRetry, watchdogStale, instrumentsToMarkets } from './bot.mjs';

let p = 0, f = 0;
const ck = (n, c) => { c ? p++ : f++; console.log(c ? 'ok' : 'FAIL', n); };
const good = { asset_class: 'prediction', price: 0.94, spread: 0.005, depth: 1000, orderUsd: 10, resolvesInWindow: true, edge: 0.02, symbol: 'X_YES.POLYMARKET', eventId: 'x' };

ck('dry-run default', CFG.dryRun === true);
ck('tag format', tag('abcd1234', 7) === 'mf1.abcd1234.7');
ck('accept near-certain', acceptContract(good));
ck('reject longshot', !acceptContract({ ...good, price: 0.5 }));
ck('reject out-of-class', !acceptContract({ ...good, asset_class: 'crypto' }));
ck('reject NaN price/spread/depth/edge', ![NaN].some(() =>
  acceptContract({ ...good, price: NaN }) || acceptContract({ ...good, spread: NaN })
  || acceptContract({ ...good, depth: NaN }) || acceptContract({ ...good, edge: NaN })));
ck('stake 0.35%', stakeUsd(10000) === 35 && stakeUsd(NaN) === 0);
ck('risk gates', riskGate(0, 0) === 'ok' && riskGate(-0.007, 0) === 'no-entry' && riskGate(-0.02, 0) === 'flatten');
ck('nan fail-closed', riskGate(NaN, NaN) === 'flatten');
ck('agg 14x0.35<=5', 14 * CFG.stakePct <= CFG.aggMaxPct);
ck('exit phase', exitPhase(0, 3600000) === 'flatten' && exitPhase(NaN, 1) === 'verify-flat');
ck('watchdog', watchdogStale(0, 999999) && watchdogStale(NaN, 1));
ck('projected NaN ledger', Number.isNaN(projectedAggUsd({ ledger: { committedUsd: NaN } }, 10)));
ck('decide pace+distinct', decide([good, { ...good, symbol: 'Y_YES.POLYMARKET', eventId: 'y' }],
  { equity: 10000, elapsedDays: 0, fills: new Set(), ledger: { byEvent: new Map() } }).length === 2);
ck('classify partial rev9', classifyResult({status:'partially_filled',filled_notional:'10'})==='partial'
  && classifyResult({status:'cancelled',filled_qty:'0.001'})==='partial'
  && classifyResult({status:'cancelled',filled_qty:'0'})==='rejected'
  && classifyResult({error:'x',status:'partially_filled',filled_qty:1})==='partial'
  && classifyResult({state:'partially-filled',filled_quantity:2})==='partial');
ck('classify confirmed only', classifyResult({order:{status:'accepted',id:'x'},receipt:{order_id:'x'}})==='confirmed' && classifyResult({order:{status:'rejected'}})==='rejected'
  && classifyResult({status:'rejected'})==='rejected' && classifyResult(null)==='unknown'
  && classifyResult({})==='unknown' && classifyResult({error:'x'})==='rejected');
ck('flatten absent/qty', flattenOrders([]).length===0 && flattenOrders(null).length===0
  && flattenOrders([{symbol:'X_YES.POLYMARKET',qty:0},{symbol:'Y_YES.POLYMARKET',qty:12.5,mark_price:0.95}]).length===1
  && flattenOrders([{symbol:'Y_YES.POLYMARKET',qty:12.5,mark_price:0.95}])[0].qty==='12.5');
ck('decide flatten phase', decide([], {equity:10000, phase:'flatten',
  positions:[{symbol:'X_YES.POLYMARKET',qty:3,mark_price:0.9}]}).length===1);
ck('decide bad input', decide(null, { equity: 10000 }).length === 0);
ck('rev10 classify alias strict', classifyResult({status:'garbage',id:'x'})==='unknown'
  && classifyResult({id:'x'})==='unknown' && classifyResult({status:'ack'})==='unknown'
  && classifyResult({status:'new'})==='unknown' && classifyResult({status:'pending'})==='unknown'
  && classifyResult({status:'open'})==='confirmed' && classifyResult(null)==='unknown');
ck('rev10 decide NaN equity flatten', decide([], {equity:NaN, latched:true,
  positions:[{symbol:'X_YES.POLYMARKET',qty:3,mark_price:0.9}]}).length===1
  && decide([], {equity:NaN, phase:'flatten',
  positions:[{symbol:'X_YES.POLYMARKET',qty:3,mark_price:0.9}]}).length===1);
ck('rev10 ledgerFromPositions seed+malformed', (() => {
  const l = ledgerFromPositions([{symbol:'X_YES.POLYMARKET',qty:37.234,mark_price:0.94}],
    new Map([['Y_YES.POLYMARKET',20]]));
  const m = ledgerFromPositions([{symbol:'X_YES.POLYMARKET',qty:10}], null);
  return Math.abs(l.byEvent.get('X_YES.POLYMARKET')-35)<0.01 && l.committedUsd>54 && m.malformed;
})());
ck('rev10 flatten dedupe aggregate', flattenOrders([
  {symbol:'X_YES.POLYMARKET',qty:4,mark_price:0.9},
  {symbol:'X_YES.POLYMARKET',qty:6,mark_price:0.9}]).length===1
  && flattenOrders([{symbol:'X_YES.POLYMARKET',qty:4,mark_price:0.9},
  {symbol:'X_YES.POLYMARKET',qty:6,mark_price:0.9}])[0].qty==='10');

// journal: INTENT/RESULT/FILL/LATCH replay, duplicate fill idempotent
const dir = mkdtempSync(join(tmpdir(), 'pred-journal-'));
const jp = join(dir, 'journal.log');
const t1 = makeTagger('abcd1234', jp);
const id1 = t1.next(); t1.result(id1, true, 'X_YES.POLYMARKET 35');
const ctx = { journalPath: jp, fills: new Set() };
recordFill(ctx, id1); recordFill(ctx, id1);
setLatch(ctx, 'test');
const replay = readJournal(jp, 'abcd1234');
ck('journal replay n/latch/fill/ack', replay.n === 1 && replay.latched && replay.fills.size === 1 && replay.acked.has(id1) && replay.pending.size === 0);
ck('journal one FILL line', readFileSync(jp, 'utf8').split('\n').filter((l) => l.startsWith('FILL')).length === 1);
ck('tagger resumes n', makeTagger('abcd1234', jp).next() === 'mf1.abcd1234.2');
ck('other commit8 n independent', readJournal(jp, '1234abcd').n === 0);
journalAppend(jp, 'EQUITY baseline 10000'); journalAppend(jp, 'EQUITY baseline 9860');
const id3 = makeTagger('abcd1234', jp).next();
makeTagger('abcd1234', jp).result(id3, 'ack', 'X_YES.POLYMARKET 35');
const replay10 = readJournal(jp, 'abcd1234');
ck('rev10 baseline first-wins + RESULT meta floor', replay10.baselineEquity===10000
  && replay10.byEvent.get('X_YES.POLYMARKET')===70 && replay10.turnoverUsd===70
  && riskGate(9840/10000-1, 9840/10000-1)==='flatten');

// live choke tests in child with DRY_RUN=0 (import-time CFG)
// rev11 torn journal fail-closed + RESULT unknown keeps pending
const tornCases = [
  'INTENT mf1.abcd1234.1\nRESULT mf1.abcd1234.1 unk\n',
  'INTENT mf1.abcd1234.1\nRESULT mf1.abcd1234.1 ack X_YES.POLYMARKET\n',
  'INTENT mf1.abcd1234.1\nRESULT mf1.abcd1234.1 ack X_YES.POLYMARKET 3',
  'INTENT mf1.abcd1234.\n',
  'GARBAGE line\n',
  'RESULT mf1.abcd1234.9 ack X_YES.POLYMARKET 3\n',
];
ck('rev11 torn journal lines latch fail-closed', tornCases.every((txt, i) => {
  const pth = join(dir, 'torn' + i + '.log'); writeFileSync(pth, txt);
  const r = readJournal(pth, 'abcd1234');
  return r.torn && r.latched && r.acked.size === 0;
}));
const unkPath = join(dir, 'unknown.log');
writeFileSync(unkPath, 'INTENT mf1.abcd1234.1\nRESULT mf1.abcd1234.1 unknown\n');
const unk = readJournal(unkPath, 'abcd1234');
ck('rev11 RESULT unknown keeps pending+latch', unk.latched && unk.pending.has('mf1.abcd1234.1') && unk.unknown.has('mf1.abcd1234.1') && !unk.torn);
const okPath = join(dir, 'ok.log');
writeFileSync(okPath, 'INTENT mf1.abcd1234.1\nRESULT mf1.abcd1234.1 error\n');
const okR = readJournal(okPath, 'abcd1234');
ck('rev11 RESULT error clears pending no latch', !okR.latched && okR.pending.size === 0 && !okR.torn);
ck('rev12 classify accepted partial strict', classifyResult({status:'accepted',filled_notional:'30'},null,100)==='partial'
  && classifyResult({status:'open',filled_qty:'3'},null,100,10)==='partial'
  && classifyResult({status:'accepted',filled_notional:'100'},null,100)==='confirmed');
ck('rev12 canonical event alias cap bucket', canonicalEvent('Evt-1_YES.POLYMARKET')===canonicalEvent('evt_1-no')
  && eventUsdOf(new Map([['Evt-1_YES.POLYMARKET',35]]),{eventId:'evt-1',symbol:'EVT_1_NO.POLYMARKET'})===35);
ck('rev12 gate gamma watchdog wired', fillsGateStatus({fills:new Set([1,2]),elapsedDays:6}).overdue
  && !gammaGate({mppm:-0.01,elapsedDays:2,fills:new Set([1]),positions:[{qty:1}]}) && gammaGate({mppm:0.01,elapsedDays:2})
  && gammaScanGate({slug:'x',endDate:new Date(Date.now()+7200000).toISOString()},Date.now()+86400000,Date.now())
  && !gammaScanGate({slug:'x',endDate:new Date(Date.now()-1000).toISOString()},Date.now()+86400000,Date.now())
  && (()=>{const c={heartbeat:0};return watchdogGate(c,999999) && c.latched;})());
ck('rev12 decide gate catch-up + gamma block', decide(Array.from({length:12},(_,i)=>({...good,symbol:'G'+i+'_YES.POLYMARKET',eventId:'g'+i})),
    {equity:10000,elapsedDays:2,fills:new Set(),ledger:{byEvent:new Map()}}).length>=10
  && decide([good],{equity:10000,elapsedDays:2,fills:new Set([1]),mppm:-1,positions:[{symbol:'Z_YES.POLYMARKET',qty:1}],ledger:{byEvent:new Map(),committedUsd:10}}).length===0);
ck('rev12 reduce reserve journal restart', (() => {
  const rp = join(dir,'reduce.log');
  writeFileSync(rp,'INTENT mf1.abcd1234.1 REDUCE X_YES.POLYMARKET 6 10\nRESULT mf1.abcd1234.1 ack X_YES.POLYMARKET -5.64\n');
  const r = readJournal(rp,'abcd1234');
  const ep = join(dir,'reduce-err.log');
  writeFileSync(ep,'INTENT mf1.abcd1234.1 REDUCE X_YES.POLYMARKET 6 10\nRESULT mf1.abcd1234.1 error\n');
  const e = readJournal(ep,'abcd1234');
  return r.reduceReserved.get('X_YES.POLYMARKET')?.qty===6 && !r.torn && !e.reduceReserved.has('X_YES.POLYMARKET');
})());

ck('rev13 gamma flat/no-fills exempt entry (rev12 deadlock)', gammaGate({mppm:-1,elapsedDays:2,fills:new Set(),positions:[]})
  && decide([good],{equity:10000,elapsedDays:2,mppm:-1,fills:new Set(),positions:[],ledger:{byEvent:new Map(),committedUsd:0}}).length===1
  && decide([good],{equity:10000,elapsedDays:2,mppm:-1,fills:new Set([1]),positions:[],ledger:{byEvent:new Map(),committedUsd:0}}).length===1);
ck('rev13 gamma held blocks entry reduce/flatten exempt', !gammaGate({mppm:-1,elapsedDays:2,fills:new Set([1]),positions:[{qty:1}]})
  && gammaGate({mppm:-1,elapsedDays:2,fills:new Set([1]),positions:[{qty:1}]},{reduceOnly:true})
  && decide([],{equity:10000,elapsedDays:2,mppm:-1,phase:'flatten',fills:new Set([1]),positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}]}).length===1);
ck('rev13 pace+gamma derisk exempt', (()=>{const o=decide([good],{equity:10000,elapsedDays:6,mppm:-1,phase:'reduce',fills:new Set(Array.from({length:14},(_,i)=>i)),positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}]});return o.length===1&&o[0].reduceOnly;})());
ck('rev13 classify garbage partial unknown latch-class', classifyResult({status:'garbage',filled_notional:'30'},null,100)==='unknown'
  && classifyResult({filled_notional:'30'},null,100)==='unknown'
  && classifyResult({status:'partially_filled',filled_notional:'garbage'},null,100)==='unknown'
  && classifyResult({status:'accepted',filled_notional:'-30'},null,100)==='unknown'
  && classifyResult({status:'filled',filled_notional:'0'},null,100)==='unknown'
  && classifyResult({status:'partially_filled',filled_notional:'30'},null,100)==='partial');

const child = `
import { placeOrder, makeTagger, reconcileReduceReserved } from './bot.mjs';
const sent = [];
const client = { postOrder: async (o) => { sent.push(o); return { order: { status: 'filled', id: 'ord1', filled_qty: o.qty ?? '1', filled_notional: o.notional }, receipt: { order_id: 'ord1' } }; } };
const base = { live: true, equity: 10000, dayRet: 0, cumRet: 0, phase: 'trade',
  ledger: { committedUsd: 0, byEvent: new Map() }, reservedUsd: 0, tagger: makeTagger('abcd1234') };
const good = { usd: 35, symbol: 'X_YES.POLYMARKET', eventId: 'x', asset_class: 'prediction',
  price: 0.94, spread: 0.005, depth: 1000, resolvesInWindow: true, edge: 0.02 };
const out = {};
out.nanProjected = (await placeOrder(client, good, { ...base, projectedAggPct: NaN })).why;
out.aggCap = (await placeOrder(client, good, { ...base, ledger: { committedUsd: 490, byEvent: new Map() } })).why;
out.perEvent = (await placeOrder(client, good, { ...base, ledger: { committedUsd: 0, byEvent: new Map([['x', 30]]) } })).why;
out.orderCap = (await placeOrder(client, { ...good, usd: 500 }, { ...base })).why;
out.purityReduce = (await placeOrder(client, { ...good, asset_class: 'crypto', reduceOnly: true }, { ...base })).why;
out.nanEquity = (await placeOrder(client, good, { ...base, equity: NaN })).why;
const ctx2 = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.sentBefore = sent.length;
out.good = await placeOrder(client, good, ctx2);
out.ledgerAfter = ctx2.ledger.committedUsd;
out.payload = sent[sent.length - 1];
const boom = { postOrder: async () => { throw new Error('boom'); } };
const ctx3 = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.sendError = (await placeOrder(boom, good, ctx3)).why;
out.reservedAfterError = ctx3.reservedUsd;
for (const [name, res] of [['rejected',{status:'rejected'}],['nullAck',null],['unknown',{}]]) {
  const c = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
  out[name] = await placeOrder({ postOrder: async () => res }, good, c);
  out[name+'Ledger'] = c.ledger.committedUsd; out[name+'Reserved'] = c.reservedUsd;
}
const flatCtx = { ...base, phase: 'flatten', positions: [{symbol:'X_YES.POLYMARKET',qty:37.5,mark_price:0.9333}], ledger: { committedUsd: 35, byEvent: new Map([['x',35]]) } };
out.flat = await placeOrder(client, { symbol:'X_YES.POLYMARKET', eventId:'x', asset_class:'prediction',
  side:'sell', qty:'37.5', reduceOnly:true, usd:35 }, flatCtx);
out.flatPayload = sent[sent.length-1]; out.flatLedger = flatCtx.ledger.committedUsd;

// rev9: partial ledger, reduce spoof, journal throw, concurrent caps
const partialClient = { postOrder: async () => ({ order: { status: 'partially_filled', id: 'p1', filled_notional: '10' } }) };
const pc = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.partial = await placeOrder(partialClient, good, pc); out.partialLedger = pc.ledger.committedUsd;
const cc = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.cancelPartial = await placeOrder({ postOrder: async () => ({ status: 'cancelled', filled_notional: '10' }) }, good, cc);
out.cancelPartialLedger = cc.ledger.committedUsd;
const ec = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.errPartial = await placeOrder({ postOrder: async () => ({ error: 'x', status: 'partially_filled', filled_notional: '10' }) }, good, ec);
out.errPartialLedger = ec.ledger.committedUsd; out.errPartialLatched = !!ec.latched;
const uc = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.partialUnknown = await placeOrder({ postOrder: async () => ({ status: 'partially_filled' }) }, good, uc);
out.partialUnknownLatched = !!uc.latched; out.partialUnknownLedger = uc.ledger.committedUsd;
const spoofOrder = { symbol:'X_YES.POLYMARKET', eventId:'x', asset_class:'prediction', side:'sell', qty:'9999', reduceOnly:true, usd:35 };
const sentSpoof0 = sent.length;
out.spoofNoPos = (await placeOrder(client, spoofOrder, { ...base, positions: [] })).why;
out.spoofAbsent = (await placeOrder(client, spoofOrder, { ...base })).why;
out.spoofOverHeld = (await placeOrder(client, spoofOrder, { ...base, positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}] })).why;
out.spoofSent = sent.length - sentSpoof0;
const jt = { ...base, ledger: { committedUsd: 0, byEvent: new Map() },
  tagger: { next() { throw new Error('disk'); }, result() {} } };
const sentJ0 = sent.length;
out.journalNext = await placeOrder(client, good, jt);
out.journalNextRetry = (await placeOrder(client, good, jt)).why;
out.journalNextSent = sent.length - sentJ0; out.journalNextLatched = !!jt.latched;
let jrN = 0;
const jr = { ...base, ledger: { committedUsd: 0, byEvent: new Map() },
  tagger: { next() { return 'mf1.abcd1234.' + (++jrN); }, result() { throw new Error('disk'); } } };
const sentR0 = sent.length;
out.journalResult = await placeOrder(client, good, jr);
out.journalResultRetry = (await placeOrder(client, good, jr)).why;
out.journalResultSent = sent.length - sentR0; out.journalResultLatched = !!jr.latched;
const conc = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
const sentC0 = sent.length;
out.concResults = await Promise.all(Array.from({length:30}, (_,i) =>
  placeOrder(client, { ...good, symbol: 'S'+i+'_YES.POLYMARKET', eventId: 'e'+i }, conc)));
out.concSent = sent.length - sentC0; out.concLedger = conc.ledger.committedUsd;
out.concOk = out.concResults.filter(r => r.ok).length;

// rev10: duplicate reduce, restart byEvent 70-blocked, NaN equity flatten, alias latch
const dupCtx = { ...base, phase:'flatten', positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}],
  ledger:{committedUsd:9.4,byEvent:new Map([['X_YES.POLYMARKET',9.4]])} };
const dupOrder = { symbol:'X_YES.POLYMARKET', eventId:'x', asset_class:'prediction', side:'sell', qty:'10', reduceOnly:true, usd:9.4 };
const sentDup0 = sent.length;
out.dup1 = await placeOrder(client, dupOrder, dupCtx);
out.dup2 = await placeOrder(client, dupOrder, dupCtx);
out.dupSent = sent.length - sentDup0;
out.restart70 = (await placeOrder(client, good,
  { ...base, ledger:{committedUsd:35,byEvent:new Map([['X_YES.POLYMARKET',35]])} })).why;
const nanFlatCtx = { ...base, equity:NaN, dayRet:NaN, cumRet:NaN, latched:true, phase:'flatten',
  positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}],
  ledger:{committedUsd:9.4,byEvent:new Map()} };
out.nanFlat = await placeOrder(client, dupOrder, nanFlatCtx);
const aliasCtx = { ...base, ledger:{committedUsd:0,byEvent:new Map()} };
out.alias = await placeOrder({postOrder: async()=>({status:'garbage',id:'x'})}, good, aliasCtx);
out.aliasLatched = !!aliasCtx.latched;
const staleCtx = { ...base, phase:'trade', positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}],
  ledger:{committedUsd:9.4,byEvent:new Map()} };
const staleClient = { postOrder: async (o) => o.side==='sell'
  ? { order:{status:'filled',id:'s1',filled_qty:'10'} } : { status:'rejected' } };
out.stale1 = await placeOrder(staleClient, dupOrder, staleCtx);
out.staleEntry = await placeOrder(staleClient, { ...good, symbol:'Y_YES.POLYMARKET', eventId:'y' }, staleCtx);
out.stale2 = await placeOrder(staleClient, dupOrder, staleCtx);
out.yesNoFlip = (await placeOrder(client, { ...good, symbol:'X_NO.POLYMARKET' },
  { ...base, ledger:{committedUsd:35,byEvent:new Map([['X_YES.POLYMARKET',35],['X',35]])} })).why;

const crossCtx = { ...base, phase:'flatten', positions:[{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}], ledger:{committedUsd:9.4,byEvent:new Map()} };
const crossOrder = { symbol:'X_YES.POLYMARKET', eventId:'x', asset_class:'prediction', side:'sell', qty:'6', reduceOnly:true, usd:5.64 };
const sentCross0 = sent.length;
out.cross1 = await placeOrder(client, crossOrder, crossCtx);
reconcileReduceReserved(crossCtx, crossCtx.positions); // cycle2 stale snapshot
out.cross2 = await placeOrder(client, crossOrder, crossCtx);
out.crossSentStale = sent.length - sentCross0;
crossCtx.positions = [{symbol:'X_YES.POLYMARKET',qty:4,mark_price:0.94}]; // fill reflected
reconcileReduceReserved(crossCtx, crossCtx.positions);
out.cross3 = await placeOrder(client, { ...crossOrder, qty:'4', usd:3.76 }, crossCtx);
const openCtx = { reduceReserved: new Map([['X_YES.POLYMARKET',{qty:6,held:10}]]) };
reconcileReduceReserved(openCtx, [{symbol:'X_YES.POLYMARKET',qty:10}], []);
out.openOrdersClears = !openCtx.reduceReserved.has('X_YES.POLYMARKET');

const gpCtx = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.garbagePartial = await placeOrder({ postOrder: async () => ({ status: 'garbage', filled_notional: '10' }) }, good, gpCtx);
out.garbagePartialLatched = !!gpCtx.latched; out.garbagePartialLedger = gpCtx.ledger.committedUsd;
const fpCtx = { ...base, ledger: { committedUsd: 0, byEvent: new Map() } };
out.filledShort = await placeOrder({ postOrder: async () => ({ status: 'filled', filled_notional: '10' }) }, good, fpCtx);
out.filledShortLatched = !!fpCtx.latched; out.filledShortLedger = fpCtx.ledger.committedUsd;
const gammaCtx = { ...base, mppm: -1, elapsedDays: 2, fills: new Set([1]),
  positions: [{symbol:'X_YES.POLYMARKET',qty:10,mark_price:0.94}],
  ledger: { committedUsd: 9.4, byEvent: new Map([['x',9.4]]) } };
out.gammaEntry = (await placeOrder(client, { ...good, symbol:'Y_YES.POLYMARKET', eventId:'y' }, gammaCtx)).why;
out.gammaReduce = await placeOrder(client, dupOrder, gammaCtx);
console.log(JSON.stringify(out));
`;
const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', child],
  { env: { ...process.env, DRY_RUN: '0' }, encoding: 'utf8' }));
ck('live NaN projected rejected', out.nanProjected === 'projected-nan');
ck('live agg cap USD ledger', out.aggCap === 'agg-cap');
ck('live per-event cap', out.perEvent === 'per-event-cap');
ck('live order cap 1pct', out.orderCap === 'order-cap-1pct');
ck('live reduceOnly purity', out.purityReduce === 'purity');
ck('live NaN equity latch', out.nanEquity === 'nonfinite-latch');
ck('live good order tagged+ledger', out.good.ok && out.ledgerAfter === 35
  && /^mf1\.abcd1234\.\d+$/.test(out.payload.client_order_id)
  && out.payload.asset_class === 'prediction' && out.payload.notional === '35.00'
  && out.payload.time_in_force === 'gtc');
ck('live rejected/null/unknown no ack-fill', !out.rejected.ok && out.rejected.why==='result-rejected'
  && !out.nullAck.ok && !out.unknown.ok && out.unknown.why==='result-unknown'
  && out.rejectedLedger===0 && out.nullAckLedger===0 && out.unknownLedger===0
  && out.rejectedReserved===0 && out.nullAckReserved===0);
ck('live flatten sell qty payload', out.flat.ok && out.flatPayload.qty==='37.5'
  && !('notional' in out.flatPayload) && out.flatPayload.side==='sell' && out.flatLedger===0);
ck('live send-unknown latch+reserved kept', out.sendError === 'send-unknown' && out.reservedAfterError === 35);

ck('rev9 partial ledger filled-only', out.partial.ok && out.partial.partial && out.partial.filled && out.partialLedger === 10);
ck('rev9 cancelled-after-partial ledger', out.cancelPartial.ok && out.cancelPartialLedger === 10);
ck('rev9 error-after-partial ledger+latch', out.errPartial.ok && out.errPartialLedger === 10 && out.errPartialLatched);
ck('rev9 partial amount unknown latch', !out.partialUnknown.ok && out.partialUnknown.why === 'partial-unknown' && out.partialUnknownLatched && out.partialUnknownLedger === 0);
ck('rev9 reduce spoof qty9999 rejected', out.spoofNoPos === 'reduce-unverified' && out.spoofAbsent === 'reduce-unverified' && out.spoofOverHeld === 'reduce-unverified' && out.spoofSent === 0);
ck('rev9 journal INTENT throw no send+retry latched', out.journalNext.why === 'journal-error' && out.journalNextSent === 0 && out.journalNextLatched && out.journalNextRetry === 'latched');
ck('rev9 journal RESULT throw single send+retry latched', out.journalResult.why === 'journal-unknown' && out.journalResultSent === 1 && out.journalResultLatched && out.journalResultRetry === 'latched');
ck('rev9 concurrent 30 caps atomic', out.concSent <= 14 && out.concOk === out.concSent && out.concLedger <= 500);
ck('rev10 duplicate reduce oversell blocked', out.dup1.ok && !out.dup2.ok && out.dup2.why==='reduce-reserved' && out.dupSent===1);
ck('rev10 restart byEvent 70 over cap blocked', out.restart70==='per-event-cap');
ck('rev10 NaN equity verified flatten sends', out.nanFlat.ok);
ck('rev10 alias garbage id unknown latch', !out.alias.ok && out.alias.why==='result-unknown' && out.aliasLatched);
ck('rev10 stale releaseReduce entry-rejected keeps reservation', out.stale1.ok && !out.staleEntry.ok && !out.stale2.ok && out.stale2.why==='reduce-reserved');
ck('rev10 YES seed blocks NO flip cap', out.yesNoFlip==='per-event-cap');
ck('rev11 reduce reservation persists cross-cycle stale snapshot', out.cross1.ok && !out.cross2.ok && out.cross2.why==='reduce-reserved' && out.crossSentStale===1);
ck('rev11 reservation released when snapshot shrinks + openOrders reconcile', out.cross3.ok && out.openOrdersClears);
ck('rev13 garbage partial latch no ledger + filled-short latch', !out.garbagePartial.ok && out.garbagePartial.why==='result-unknown' && out.garbagePartialLatched && out.garbagePartialLedger===0 && out.filledShort.ok && out.filledShort.partial && out.filledShortLatched && out.filledShortLedger===10);
ck('rev13 gamma choke entry blocked held reduce sends', out.gammaEntry==='gamma-block' && out.gammaReduce.ok);

ck('rev14 watchdog-only latch clearable, other latch not', (() => {
  const dir = mkdtempSync(join(tmpdir(), 'rev14-'));
  const j1 = join(dir, 'a.log'); journalAppend(j1, 'EQUITY baseline 100000'); journalAppend(j1, 'LATCH watchdog-stale');
  const j2 = join(dir, 'b.log'); journalAppend(j2, 'LATCH result-unknown');
  const j3 = join(dir, 'c.log'); journalAppend(j3, 'LATCH watchdog-stale'); journalAppend(j3, 'UNLATCH watchdog-stale-rev14');
  return watchdogOnlyLatch(readJournal(j1, 'abcd1234')) && !watchdogOnlyLatch(readJournal(j2, 'abcd1234'))
    && readJournal(j3, 'abcd1234').latched === false;
})());
ck('rev14 fetchRetry recovers timeout + labels endpoint', await (async () => {
  let n = 0;
  const v = await fetchRetry(async () => { if (++n < 3) throw new Error('The operation was aborted due to timeout'); return 42; }, 'GET /v1/account');
  let msg = '';
  try { await fetchRetry(async () => { throw new Error('HTTP 400 bad'); }, 'GET /v1/positions'); } catch (e) { msg = e.message; }
  return v === 42 && n === 3 && msg.startsWith('GET /v1/positions:');
})());
ck('rev14 runner heartbeat ctx update + first-cycle grace', (() => {
  const r = readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8');
  return r.includes('ctx.heartbeat = Date.now()') && r.includes('ctx.cycles > 0')
    && r.includes('heartbeat: Date.now(), cycles: 0') && r.includes('UNLATCH watchdog-stale-rev14');
})());

ck('rev15 instruments curated NO only, assumed price labelled', (() => {
  const items=[
    {asset_class:'prediction',tradable:true,resolution_status:'open',outcome_side:'no',event_id:'evt_putin_out_as_president_of_russia_by_2027-01-01',symbol:'PUTIN_OUT_BEFORE_2027_346_NO.POLYMARKET'},
    {asset_class:'prediction',tradable:true,resolution_status:'open',outcome_side:'yes',event_id:'evt_putin_out_as_president_of_russia_by_2027-01-01',symbol:'PUTIN_OUT_BEFORE_2027_346_YES.POLYMARKET'},
    {asset_class:'prediction',tradable:true,resolution_status:'open',outcome_side:'no',event_id:'evt_unknown',symbol:'X_NO.POLYMARKET'},
    {asset_class:'crypto',tradable:true,resolution_status:'open',outcome_side:'no',event_id:'evt_putin_out_as_president_of_russia_by_2027-01-01',symbol:'BTC_NO.POLYMARKET'}];
  const m=instrumentsToMarkets(items);
  return m.length===1 && m[0].source==='predicted-instruments-curated' && acceptContract({...m[0],orderUsd:100});
})());
ck('rev15 runner instruments primary gamma fallback', (() => {
  const r=readFileSync(new URL('./runner.mjs',import.meta.url),'utf8');
  return r.indexOf('/v1/instruments?asset_class=prediction') < r.indexOf('gamma-api.polymarket.com')
    && r.includes('instrumentsToMarkets(items)');
})());
console.log(`${p} passed, ${f} failed`);
process.exit(f ? 1 : 0);
