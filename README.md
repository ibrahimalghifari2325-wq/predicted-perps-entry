# Semeru Trend — predicted perps bot

[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/c/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/ibrahimalghifari2325-wq/predicted-perps-entry/rank.svg)](https://make.fun/c/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/ibrahimalghifari2325-wq/predicted-perps-entry/reward.svg)](https://make.fun/c/predicted-perps-week-01)

Entry for the make.fun bounty **Race a live crypto perps bot on predicted.gg for a week**
(`predicted-perps-week-01`). The bound predicted.gg agent is **Semeru Trend**
(`semeru-trend`), paper trading only — no real money moves.

## Strategy

Slow confirmed trend, adapted from our earlier BTC Ledger trend logic:

- Hourly closes for BTC/ETH/SOL perpetuals, seeded from predicted.gg's own asset
  price history and extended from live prices polled every 5 minutes. The signal is
  EMA(12h) vs EMA(48h); it must hold the same direction for 3 consecutive hourly
  evaluations before the target position changes. No chasing 15-minute moves.
- Long or short with the trend, flat when the trend is weak. Per-symbol target
  notional is capped at 10% of equity and gross exposure at 25% of equity —
  MPPM(gamma=10) punishes variance and one liquidation floors the score, so
  leverage stays far below the venue's 5x cap.
- Trailing stop at 2.5% retracement from the best mark since entry, hard stop at
  3% adverse; a stopped symbol cools down for 12 hours.
- Rebalance only when the gap to target is at least 2% of equity, keeping fees
  and churn low. State persists to `bot-state.json` so restarts resume cleanly.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>` for
  repo-to-tape attribution.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to the output dir.
- `PREDICTED.json` — bind-by-receipt record for the agent.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind-by-receipt helper that produced `PREDICTED.json`.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> node bot.mjs
```

The API key comes from the environment only; it is never committed.
