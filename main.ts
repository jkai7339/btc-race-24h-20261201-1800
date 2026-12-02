// Drift Rider 24h — a BTC scalp-race bot for make.fun (btc-race-24h-20261201-1800).
//
// Design, from the two published 24-hour dev windows measured with an
// exact-fill backtester (the kit harness's own fill model: 4 bps fee,
// 2 bps slippage, constant-product impact against the bar's open depth,
// fills at the next bar's open) and confirmed with the kit's grade-local:
//
//   - 1-minute cbBTC/USDC bars are nearly a random walk (sigma ~7.3 bps/min)
//     while a $100 round trip costs ~13 bps, so fast signals lose money to
//     whipsaw. Ablations on both windows agree: EMA trend flips, a 60 bps
//     breakdown exit, a time-based keep-alive toggle and a slow-trend
//     half-out overlay ALL lose money (the 60 bps exit alone cost ~$17 on
//     one window by selling every dip and rebuying higher; the keep-alive
//     toggle cost ~$2 per window in pure churn). So this bot has NONE of
//     them: no flips, no keep-alive, no trend filter. The core is always
//     long at full size and rides the market's drift; the only exit is a
//     deep crash guard (see below).
//   - Ladder: while long, sell one $100 slice each time the price rises
//     40 bps above the ladder reference and buy it back 40 bps below it,
//     at most 1 slice out. The wide step keeps the gross per completed
//     cycle (40 bps) far above the ~13 bps round-trip cost, and with only
//     one slice out the trend opportunity cost stays small: on the two
//     published windows this bot lands within ~$1-2 of buy-and-hold, with
//     a slightly better worst 4-hour block (-$7.63 vs -$7.92).
//   - Sells are sized at $101 of the close, not $100: a $100 slice sold
//     yields ~$99.93 after fees, which can never fund the $100 buy-back
//     (the minimum notional), so a single-slice sale would strand the
//     slice out for the rest of the window. $101 of proceeds clears $100
//     with room for an open/close gap.
//   - Crash guard: if the close falls 200 bps below the trailing 60-bar
//     high, sell everything out (one slice per bar) and stay flat until
//     the close recovers 20 bps above the exit price. It never fired on
//     either published window (their worst 60-bar pullbacks stayed under
//     200 bps), so it costs nothing there; it is insurance for a fast
//     crash, not a trading signal. There is deliberately no time-based
//     re-entry: after a crash the bot rejoins only on a real bounce.
//   - Pace throttle: the ladder only acts while fewer than 10 fills
//     landed in the trailing 120 bars (counting only fills after the
//     initial build), so the bot cannot churn for its own sake.
//
// Execution: at most one order per reply (one buy or one sell of one
// slice), so fills never walk the same bar's pool against each other and
// each buy lands on a fresh bar's pool (a $100 buy pays ~0.7 bps of
// impact; a single $1,000 buy would pay ~7 bps on the whole notional).
// Every order caps slippage at 150 bps. The bot is fully deterministic:
// float64 indicators on closes only, no clock, no env, no unseeded
// randomness, so two runs produce identical action logs.
//
// Measured: kit grade-local (process driver, run twice, identical action
//   logs) on dev window A (2026-11-30 18:00Z -> 2026-12-01 18:00Z, +287 bps
//   drift): net PnL +$26.54, 13 trades, max drawdown 1.75%, fees $0.89,
//   net PnL at doubled fees +$25.64. The exact-fill backtester reproduces
//   that grade to the micro-USDC, and on dev window B (the 4h race's
//   window, +290 bps drift) it gives +$24.32, 15 trades, max drawdown
//   3.24%. Twelve cold-start 4-hour blocks across both windows: mean
//   +$2.73, worst -$7.63, 4 of 12 negative.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE_USDC = 100; // one slice, in USDC
const SELL_USDC = 101; // a sell is sized at $101 of the close (see header)
const MAX_SLICES = 10; // 10 x $100 = the $1,000 start
const LADDER_STEP_BPS = 40;
const LADDER_MAX_OUT = 1;
const PACE_BARS = 120; // trailing window for the pace throttle
const PACE_MAX_FILLS = 10; // ladder only while < this many fills in 120 bars
const PACE_BUILD_CUTOFF = 15; // fills before this seq are the initial build: not counted
const CRASH_BPS = 200; // close this far below the trailing 60-bar high: exit all
const CRASH_BARS = 60; // bars in the trailing high
const RECOVER_BPS = 20; // re-enter once the close is this far above the exit price
const MAX_SLIPPAGE_BPS = 150;

/** Trailing closes for the crash guard's high, oldest first. */
const highTrail: number[] = [];
/** Ladder state: slices currently sold out, and the reference price. */
let ladderOut = 0;
let ladderRef: number | null = null;
/** Batch seqs at which fills were reported, for the pace throttle. */
const fillSeqs: number[] = [];
/** Crash-guard state. */
let flat = false;
let exitPrice: number | null = null;

function fillsInLast120(seq: number): number {
  let n = 0;
  for (let i = fillSeqs.length - 1; i >= 0; i--) {
    const s = fillSeqs[i]!;
    if (s < PACE_BUILD_CUTOFF) break;
    if (s > seq - PACE_BARS) n++;
    else break;
  }
  return n;
}

/** Slices held, from the position's value at the close (self-correcting: a
 *  $101 sell / $100 buy cycle shrinks the position a hair each time, and
 *  the value rounding tops it back up). */
function heldSlices(state: BarsState, close: number): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined) return 0;
  const v = state.value(SYMBOL, pos.qty, BigInt(close));
  const slice = BigInt(SLICE_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
  return Number((v + slice / 2n) / slice);
}

/** Quantity worth `usd` at `close`, ceiling division, capped at the held qty. */
function qtyForUsd(state: BarsState, close: number, usd: number): bigint {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined) return 0n;
  const sym = state.symbols.get(SYMBOL)!;
  const quoteScale = state.hello.capital.quote_scale;
  const usdQuote = BigInt(usd) * 10n ** BigInt(quoteScale);
  const num = usdQuote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = BigInt(close) * 10n ** BigInt(quoteScale);
  const q = (num + den - 1n) / den;
  return q >= pos.qty ? pos.qty : q;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    // Count this batch's fills toward the pace throttle.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      fillSeqs.push(batch.seq);
    }
    if (bar === undefined) return [];
    if (state.warmingUp) {
      const c = Number(bar.c);
      highTrail.push(c);
      if (highTrail.length > CRASH_BARS) highTrail.shift();
      return [];
    }

    const close = Number(bar.c);
    highTrail.push(close);
    if (highTrail.length > CRASH_BARS) highTrail.shift();

    const quoteScale = state.hello.capital.quote_scale;
    const sliceQuote = BigInt(SLICE_USDC) * 10n ** BigInt(quoteScale);
    const held = heldSlices(state, close);
    const seq = batch.seq;
    const f120 = fillsInLast120(seq);

    const orders: (BuyInput | SellInput)[] = [];
    const sellOne = (): void => {
      const q = qtyForUsd(state, close, SELL_USDC);
      if (q > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const buyOne = (): void => {
      if (state.cash >= sliceQuote) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceQuote, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    };

    // Flat after a crash: re-enter only on a real bounce, else keep
    // selling out one slice per bar (target 0).
    if (flat) {
      if (exitPrice !== null && close >= exitPrice * (1 + RECOVER_BPS / 1e4)) {
        flat = false;
        exitPrice = null;
        ladderRef = close;
      } else {
        if (held > 0) sellOne();
        return orders;
      }
    }

    // Crash guard: 200 bps below the trailing 60-bar high.
    if (highTrail.length >= CRASH_BARS && held > 0) {
      let hi = 0;
      for (const c of highTrail) if (c > hi) hi = c;
      if (close <= hi * (1 - CRASH_BPS / 1e4)) {
        flat = true;
        exitPrice = close;
        ladderOut = 0;
        ladderRef = null;
        sellOne();
        return orders;
      }
    }

    if (ladderRef === null) ladderRef = close;

    // The ladder: one slice out at most, on a 40 bps move either way.
    if (f120 < PACE_MAX_FILLS) {
      if (ladderOut < LADDER_MAX_OUT && close >= ladderRef * (1 + LADDER_STEP_BPS / 1e4)) {
        ladderOut++;
        ladderRef = close;
      } else if (ladderOut > 0 && close <= ladderRef * (1 - LADDER_STEP_BPS / 1e4)) {
        ladderOut--;
        ladderRef = close;
      }
    }

    const target = MAX_SLICES - ladderOut;
    if (target > held) buyOne();
    else if (target < held) sellOne();
    return orders;
  },
});
