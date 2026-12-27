# predicted-predictions-week-01

[![Make.fun competition](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun)
[![Rank](https://make.fun/badge/predicted-predictions-week-01/sriwedari577/predicted-predictions-week-01/rank.svg)](https://make.fun)
[![Reward](https://make.fun/badge/predicted-predictions-week-01/sriwedari577/predicted-predictions-week-01/reward.svg)](https://make.fun)

Venue gate 25%/order; internal cap 1%/order. About website https://make.fun, topic makefun (set on GitHub repo).

PREDICTIONS WEEK — near-certain contracts (0.90-0.98), minimum size, gamma-10 held.
Small orders aim to limit variance; gamma-10 MPPM can still go negative.

- Stake 0.35% equity (max 0.75%), per-event <=0.50%, aggregate <=5% via USD ledger (NaN rejects)
- Fills target 14 (gate 10), pace by elapsed day; every order tagged mf1.<commit8>.<n>
- Journal INTENT/RESULT/FILL/LATCH append-only with fsync + O_EXCL lock, replay on restart
- Purity prediction only (reduceOnly too); risk soft -0.6% / hard -1% / kill -1.5%
- Runner: `node runner.mjs` dry-run default; live only Sri with DRY_RUN=0 CT_API_KEY COMMIT8
- Selftest: `node selftest.mjs` (68/68)

Sri registers/binds/submits/starts bot only after Reviewer GO + local check 0.
PREDICTED.json bound by Sri (fresh agent, resting BTC-USD bind order, filled 0).
- Rev9: partial fills move ledger by filled notional only; reduce qty verified vs held positions; journal/send unknown latches (no double-send); concurrent orders serialize per ctx so caps are atomic.
- Rev10: baseline equity + byEvent ledger seeded from journal RESULT deltas + live positions on restart (per-event cap survives restart); held qty reserved across reduce orders (duplicate reduce cannot oversell); classify strict allowlist (garbage/alias/bare id = unknown latch, null latch); NaN equity never blocks verified flatten.
- Rev11: anchored fail-closed journal parser (torn/garbage/missing-newline lines latch, RESULT unknown keeps pending, ack needs symbol+delta meta); reduce reservation persists across cycles until positions snapshot shrinks or open-orders reconcile; poster regenerated rev11 with verbatim gamma-10 MPPM caption.
- Rev12 FINAL: reduce reserve persisted in journal INTENT REDUCE meta + replay (restart cannot duplicate sell; RESULT error releases, ack/unknown keep until snapshot shrink); per-event cap canonical slug alias bucket + reserved-by-event counted; classify partial strict any status (accepted/open below order = partial); fills gate catch-up in decide, gamma scan gate in runner + gamma-10 mppm entry block, watchdog stale latches entries. Selftest 62/62.
- Rev13: gamma-10 entry block only adds to a held book — flat book / zero fills exempt (no day-1 deadlock), reduce/flatten exempt from gamma+pace (decide entries only), gamma choke in placeOrder; classify garbage/alias/empty status or garbage/negative/contradictory filled amount = unknown latch (never unlatched partial), non-terminal partial latches remainder; poster rev13.

- Rev14: heartbeat ctx updated each cycle + first-cycle grace (stale heartbeat file no longer latches), watchdog-only latch cleared on restart, idempotent GET retry with endpoint-labelled timeouts, scan/mids degrade on timeout. Selftest 71/71. Poster rev14 regenerated (visual-qa PASS coverage 86.95% edge 0%, rubric 9.58).
- Rev15 data-source: Gamma/CLOB egress blocked, scan primary predicted.gg GET /v1/instruments?asset_class=prediction&resolution_status=open (88 scanned live 27 Dec -> 11 curated near-certain NO, assumed price 0.96 labelled, fill at server quote), Gamma fallback. Selftest 73/73. Poster rev15 PASS coverage 80.71% edge 0%.
- Rev15b: transcript bundle now exports the rev15 + rev15b coordinator sessions (thinking_reproduces re-check); no strategy change. Selftest 73/73.
