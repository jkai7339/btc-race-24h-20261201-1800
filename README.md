# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/jkai7339/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/jkai7339/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Drift Rider 24h: a long-only cbBTC/USDC scalper for make.fun's 1-minute bars-replay race. It starts with 1,000 USDC, trades in $100 slices (the minimum notional), at most one order per bar, and is fully deterministic.

## Idea

- **Always-long core.** 1-minute bars are nearly a random walk (sigma ~7.3 bps/min) while a $100 round trip costs ~13 bps, so fast trend signals lose money to whipsaw. Ablations on both published 24-hour windows agree: EMA trend flips, a 60 bps breakdown exit, a time-based keep-alive toggle and a slow-trend half-out overlay all lose money. So this bot has none of them: no flips, no keep-alive, no trend filter. The core stays long at full size and rides the drift; the only exit is a deep crash guard.
- **Ladder.** Sell one $100 slice on each +40 bps rise above the ladder reference, buy it back 40 bps below it (max 1 slice out), harvesting small oscillations. The wide step keeps the gross per completed cycle (40 bps) far above the ~13 bps round-trip cost, and with only one slice out the trend opportunity cost stays small. Sells are sized at **$101** of the close: a $100 slice sold yields ~$99.93 after fees, which can never fund the $100 buy-back (the minimum notional), so a single-slice sale would strand the slice out for the rest of the window.
- **Crash guard.** If the close falls 200 bps below the trailing 60-bar high, sell everything out (one slice per bar) and stay flat until the close recovers 20 bps above the exit price. It never fired on either published window (their worst 60-bar pullbacks stayed under 200 bps), so it costs nothing there; it is insurance for a fast crash, not a trading signal. There is deliberately no time-based re-entry: after a crash the bot rejoins only on a real bounce.
- **Pace throttle.** The ladder only acts while fewer than 10 fills landed in the trailing 120 bars (counting only fills after the initial build), so the bot cannot churn for its own sake.

## Measured results

- Dev window A (2026-11-30 18:00Z → 2026-12-01 18:00Z, +287 bps drift), official `grade-local` (process driver, run twice: identical action logs): net PnL **+$26.54**, 13 trades, max drawdown 1.75%, fees $0.89. At doubled fees: +$25.64.
- Dev window B (the 4h race's window, +290 bps drift), exact-fill backtester (reproduces grade-local to the micro-USDC): net PnL **+$24.32**, 15 trades, max drawdown 3.24%.
- Twelve cold-start 4-hour blocks across both windows: mean +$2.73, worst −$7.63, 4 of 12 negative.

## Layout

- `main.ts` — the bot (Node 22, `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` protocol shim.
- `LICENSE` — MIT.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=7d29s74j&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
