// Anchor-and-drift scalper for make.fun btc-race-24h-20261201-1800.
//
// Adapted from our own 4h entry (btc-race-4h-20261201-1000, dev
// NetPnL +$18.45) to the 24h horizon (1,440 bars). What the 24h dev
// window taught us (offline read of the kit bars, 2026-12-02):
//   * The window rose +287 bps end to end (58,778 -> 60,463 USDC),
//     with a buy-and-hold max drawdown of ~194 bps. Timing rules
//     (EMA crosses, momentum bursts, tight stops) bled money to
//     whipsaw and fees in the 4h window, while simply holding banked
//     the drift. So the bulk of the money rides one anchor buy and
//     stays put.
//   * Dip scalps are about break-even after costs; their job is to
//     add a little edge on sharp dips and keep the bot trading, not
//     to make money. They are budget-capped.
//   * A pace keeper guarantees the >=1-trade guardrail even in a
//     quiet window: from bar 300 it runs small buy/sell pairs until
//     22 trades have filled. Each pair costs ~13 bps, so the whole
//     fallback costs at most ~$2 - cheap insurance.
//
// Design, long-only, at most one satellite lot at a time, at most one
// order per reply:
//   1. Anchor: 850 USDC on the first tradeable bar, held to the end.
//      A wide 350 bps trailing stop is crash insurance only (the
//      worst 24h peak-to-trough in the dev window was ~194 bps);
//      after such an exit the anchor re-enters on a 30-bar breakout.
//   2. Drift scalps: 120 USDC when the close sits at least 20 bps
//      below its 10-bar EMA. Exit at +30 / -20 bps, on reversion to
//      the EMA, or after 20 bars. At most 12 buys per run.
//   3. Pace keeper: from bar 300, while fewer than 22 trades have
//      filled, buy 120 USDC every 8 bars and sell 2 bars later.
//      At most 12 buys per run.
//
// A round trip at $120 costs ~13-15 bps, so every scalp waits for a
// move clearly larger than that. Sell sizes stay above the 100 USDC
// minimum-notional rule even after a stop-loss.
//
// Fully deterministic: every decision is a pure function of the bars
// and fills seen so far. No clock, no randomness, no environment reads.

import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';
import { createDriftScalper } from './strategy.ts';

// The wire loop lives here; every trading decision lives in strategy.ts.
const scalper = createDriftScalper();

await runBars({
  onHello(state: BarsState) {
    scalper.onHello(state);
  },

  onBatch(state: BarsState, batch: Batch) {
    return scalper.onBatch(state, batch);
  },
});
