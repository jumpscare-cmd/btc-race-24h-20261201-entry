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

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- sizes, in micro-USDC (6 decimals) ---
const ANCHOR_SIZE = 850_000_000n;
const SAT_SIZE = 120_000_000n;

// --- anchor ---
const ANCHOR_TRAIL_BPS = 350;
const REENTRY_LOOKBACK = 30;

// --- drift scalp ---
const DIP_EMA_BARS = 10;
const DIP_BPS = -20;
const SAT_TP_BPS = 30;
const SAT_SL_BPS = 20;
const SAT_MAX_BARS = 20;
const SAT_MAX_BUYS = 12;

// --- pace keeper (guardrail insurance) ---
const PACE_START_BAR = 300;
const PACE_EVERY_BARS = 8;
const PACE_HOLD_BARS = 2;
const PACE_MAX_BUYS = 12;
const PACE_TRADE_TARGET = 22;

// --- misc ---
const MAX_SLIPPAGE_BPS = 150;
const MIN_SELL_VALUE = 100_500_000n; // micro-USDC; sells must clear $100

type SatKind = 'dip' | 'pace';

interface Satellite {
  qty: bigint;
  entry: number; // fill price in USDC
  bar: number; // fill bar (tradeable-bar count)
  kind: SatKind;
}

const closes: number[] = [];
let ema10: number | null = null;
let priceScale = 1e5;
let symbol = 'CBBTC';
let barsSeen = 0;
let filledTrades = 0;
let scalpBuys = 0;
let paceBuys = 0;
let lastPaceFillBar = -1_000_000;

// Anchor position: quantity held plus the highest close since entry.
let anchorQty = 0n;
let anchorPeak = 0;

// At most one satellite lot at a time.
let sat: Satellite | null = null;

// sell client id -> what it sells ('ALL' or 'SAT')
const pendingSells = new Map<string, 'ALL' | 'SAT'>();

function closeOf(bar: { c: string }): number {
  return Number(BigInt(bar.c)) / priceScale;
}

function gainBps(entry: number, close: number): number {
  return ((close / entry) - 1) * 10000;
}

function ema10Of(): number | null {
  return ema10;
}

await runBars({
  onHello(state: BarsState) {
    const s = state.hello.symbols[0];
    symbol = s.symbol;
    priceScale = 10 ** s.price_scale;
  },

  onBatch(state: BarsState, batch: Batch) {
    // --- fold in this batch's fills first ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      if (fill.side === 'buy') {
        const price = Number(BigInt(fill.price)) / priceScale;
        if (fill.client_id.startsWith('a')) {
          anchorQty += BigInt(fill.qty);
          anchorPeak = price;
        } else {
          // NOTE: fill.fill_bar is a millisecond timestamp, not a bar
          // index, so ages are counted in tradeable bars seen: the fill
          // is reported on its own bar's batch, whose pre-increment
          // barsSeen is that bar's index.
          sat = {
            qty: BigInt(fill.qty),
            entry: price,
            bar: barsSeen,
            kind: fill.client_id.startsWith('p') ? 'pace' : 'dip',
          };
          if (fill.client_id.startsWith('p')) {
            paceBuys += 1;
            lastPaceFillBar = barsSeen;
          } else {
            scalpBuys += 1;
          }
        }
      } else {
        const target = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (target === 'ALL') {
          anchorQty = 0n;
          anchorPeak = 0;
          sat = null;
        } else if (target === 'SAT') {
          sat = null;
        }
      }
    }

    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    barsSeen += 1;
    const close = closeOf(bar);
    closes.push(close);
    if (ema10 === null) {
      ema10 = close;
    } else {
      ema10 += (2 / (DIP_EMA_BARS + 1)) * (close - ema10);
    }
    if (anchorQty > 0n && close > anchorPeak) anchorPeak = close;

    const seq = batch.seq;
    const totalQty = anchorQty + (sat?.qty ?? 0n);

    // --- exit 1: anchor crash guard sells everything ---
    if (anchorQty > 0n && anchorPeak > 0 && gainBps(close, anchorPeak) >= ANCHOR_TRAIL_BPS && totalQty > 0n) {
      const cid = `x${seq}`;
      pendingSells.set(cid, 'ALL');
      const order: SellInput = { side: 'sell', symbol, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid };
      return [order];
    }

    // --- exit 2: satellite lot ---
    if (sat !== null) {
      const gain = gainBps(sat.entry, close);
      const age = barsSeen - sat.bar;
      let done = false;
      if (sat.kind === 'pace') {
        done = age >= PACE_HOLD_BARS;
      } else {
        const reverted = ema10Of() !== null && close >= (ema10Of() as number);
        done = gain >= SAT_TP_BPS || gain <= -SAT_SL_BPS || age >= SAT_MAX_BARS || reverted;
      }
      if (done && state.value(symbol, sat.qty) >= MIN_SELL_VALUE) {
        const cid = `s${seq}`;
        pendingSells.set(cid, 'SAT');
        const order: SellInput = { side: 'sell', symbol, qty: sat.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid };
        return [order];
      }
      return [];
    }

    // --- entry 1: anchor (first bar, or 30-bar breakout after a guard exit) ---
    // No re-entry in the final 40 bars: the end-of-window flatten
    // would sell it straight back at a fee loss.
    if (anchorQty === 0n) {
      let buyAnchor = barsSeen === 1;
      if (!buyAnchor && barsSeen <= 1400 && closes.length >= REENTRY_LOOKBACK + 1) {
        let high = -Infinity;
        for (let i = closes.length - REENTRY_LOOKBACK - 1; i < closes.length - 1; i++) {
          if (closes[i] > high) high = closes[i];
        }
        buyAnchor = close > high;
      }
      if (buyAnchor && state.cash >= 100_000_000n) {
        const size = state.cash < ANCHOR_SIZE ? state.cash : ANCHOR_SIZE;
        const order: BuyInput = { side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `a${seq}` };
        return [order];
      }
    }

    // --- entry 2: drift scalp on a sharp dip under the 10-bar EMA ---
    // No new satellite in the final 30 bars: the end-of-window
    // flatten would sell it straight back at a fee loss.
    const ema = ema10Of();
    if (ema !== null && barsSeen <= 1410 && scalpBuys < SAT_MAX_BUYS && state.cash >= SAT_SIZE) {
      const dip = gainBps(ema, close);
      if (dip <= DIP_BPS) {
        const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SAT_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${seq}` };
        return [order];
      }
    }

    // --- entry 3: pace keeper, only while the trade count is short ---
    if (
      filledTrades < PACE_TRADE_TARGET &&
      barsSeen >= PACE_START_BAR &&
      barsSeen <= 1410 &&
      paceBuys < PACE_MAX_BUYS &&
      barsSeen - lastPaceFillBar >= PACE_EVERY_BARS &&
      state.cash >= SAT_SIZE
    ) {
      const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SAT_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p${seq}` };
      return [order];
    }

    return [];
  },
});
