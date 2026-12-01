// strategy.ts — anchor-and-drift scalper for btc-race-24h-20261201-1800.
//
// Written fresh in this session. The shape of the idea:
//   * ride the day's drift with one large core holding,
//   * skim pullbacks with small dip buys that exit quickly,
//   * keep a slow metronome of tiny round trips so the trade-count
//     guardrail is met even on a quiet day.
// Every decision comes only from the bars already seen: no clock, no
// randomness, no network, no environment reads, so two runs agree
// bar for bar.

import type {
  BarsState,
  Batch,
  BuyInput,
  OrderInput,
  SellInput,
} from './vendor/makefun-bars.ts';

// --- sizes, in micro-USDC (6 decimals) ------------------------------------
const CORE_NOTIONAL = 850_000_000n; // the anchor: most of the starting cash
const SCALP_NOTIONAL = 120_000_000n; // every dip / pace ticket is this size

// --- anchor behaviour ------------------------------------------------------
const CORE_TRAIL_BPS = 350; // trailing stop under the core's running peak
const BREAKOUT_LOOKBACK = 30; // bars of prior highs a re-entry must beat
const CORE_LAST_REENTRY_BAR = 1400; // no fresh anchor late in the window

// --- dip-scalp behaviour ---------------------------------------------------
const EMA_BARS = 10; // the short average pullbacks are measured against
const DIP_BELOW_BPS = 20; // how far under the EMA a dip buy triggers
const SCALP_WIN_BPS = 30; // take profit, in bps over the dip entry
const SCALP_LOSS_BPS = 20; // stop loss, in bps under the dip entry
const SCALP_MAX_AGE = 20; // bars after which a dip is closed regardless
const SCALP_MAX_BUYS = 12; // cap on dip tickets over the window
const SCALP_LAST_ENTRY_BAR = 1415; // dips need room to exit before the end

// --- pace keeper -----------------------------------------------------------
const PACE_FROM_BAR = 300; // the metronome only starts once drift is known
const PACE_TO_BAR = 1410; // ...and stops before the final bars
const PACE_GAP_BARS = 8; // bars between one pace fill and the next buy
const PACE_HOLD_BARS = 2; // bars a pace ticket is held before selling
const PACE_MAX_BUYS = 12; // cap on pace tickets over the window
const TRADE_FLOOR = 22; // filled trades the guardrail wants to see

// --- wire ------------------------------------------------------------------
const SLIP_BPS = 150; // max slippage allowed on any order, in bps

type ScalpKind = 'dip' | 'pace';

interface OpenScalp {
  kind: ScalpKind;
  qty: bigint;
  entryUsdc: number; // fill price, in USDC per cbBTC
  openedBar: number; // tradeable-bar index the buy was decided on
}

/** One scalper instance: all of its memory lives here, nothing global. */
export class DriftScalper {
  // Wire facts, learned from hello.
  #symbol = 'CBBTC';
  #scale = 1e5;

  // Price history: every close so far, in USDC, oldest first.
  #closes: number[] = [];
  #ema: number | null = null;

  // Bar / trade counters.
  #seen = 0; // tradeable bars answered so far
  #filled = 0; // filled orders so far (buys and sells alike)

  // The anchor holding.
  #coreQty = 0n;
  #corePeak = 0; // highest close seen while the anchor is held
  #coreBought = false; // a core buy has filled at least once

  // The one satellite ticket open at a time, if any.
  #scalp: OpenScalp | null = null;

  // Ticket counters, also the source of unique client ids.
  #coreBuys = 0;
  #coreSells = 0;
  #dipBuys = 0;
  #paceBuys = 0;
  #scalpSells = 0;
  #lastPaceFillBar = -1_000_000;

  onHello(state: BarsState): void {
    const first = state.hello.symbols[0];
    this.#symbol = first.symbol;
    this.#scale = 10 ** first.price_scale;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.#foldFills(batch);

    const bar = batch.bars.find((b) => b.symbol === this.#symbol);
    if (bar === undefined) return [];

    const close = Number(BigInt(bar.c)) / this.#scale;
    this.#closes.push(close);
    this.#ema =
      this.#ema === null
        ? close
        : this.#ema + ((close - this.#ema) * 2) / (EMA_BARS + 1);

    if (state.warmingUp) return [];
    this.#seen += 1;

    // 1. The anchor: buy it on the first bar, trail it, re-enter on a
    //    breakout after a stop-out. Its orders take priority.
    const coreOrder = this.#coreDecision(state, close);
    if (coreOrder !== undefined) return [coreOrder];

    // 2. Close an open satellite ticket when its exit trips.
    const exitOrder = this.#scalpExit(state, close);
    if (exitOrder !== undefined) return [exitOrder];

    // 3. Open a new satellite ticket: a dip first, else a pace tick.
    const dipOrder = this.#dipDecision(state, close);
    if (dipOrder !== undefined) return [dipOrder];

    const paceOrder = this.#paceDecision(state);
    if (paceOrder !== undefined) return [paceOrder];

    return [];
  }

  // --- fills ---------------------------------------------------------------

  // Fold this batch's fills into the counters and holdings. A fill is
  // reported on the batch after its order, while #seen still holds the
  // bar index the order was decided on, so ages line up.
  #foldFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      this.#filled += 1;
      const price = Number(BigInt(fill.price)) / this.#scale;
      const qty = BigInt(fill.qty);
      const tag = fill.client_id.charAt(0);
      if (fill.side === 'buy') {
        if (tag === 'a') {
          this.#coreQty += qty;
          this.#corePeak = price;
          this.#coreBought = true;
        } else if (tag === 'd' || tag === 'p') {
          this.#scalp = {
            kind: tag === 'd' ? 'dip' : 'pace',
            qty,
            entryUsdc: price,
            openedBar: this.#seen,
          };
          if (tag === 'p') this.#lastPaceFillBar = this.#seen;
        }
      } else if (tag === 'a') {
        this.#coreQty -= qty;
        if (this.#coreQty <= 0n) this.#coreQty = 0n;
      } else if (tag === 'd' || tag === 'p') {
        this.#scalp = null;
      }
    }
  }

  // --- the anchor ------------------------------------------------------------

  #coreDecision(state: BarsState, close: number): OrderInput | undefined {
    // First bar of the window: put the anchor on.
    if (!this.#coreBought && this.#seen === 1) {
      return this.#buyCore(state);
    }
    if (this.#coreQty === 0n) {
      // Stopped out earlier: only come back on a genuine breakout, and
      // only while there is still a day left to ride.
      if (!this.#coreBought || this.#seen > CORE_LAST_REENTRY_BAR) return undefined;
      if (this.#closes.length <= BREAKOUT_LOOKBACK) return undefined;
      const prior = this.#closes.slice(-(BREAKOUT_LOOKBACK + 1), -1);
      const highest = Math.max(...prior);
      if (close > highest) return this.#buyCore(state);
      return undefined;
    }
    // Held: ratchet the peak up, sell everything once the close has
    // fallen the trailing distance below it.
    if (close > this.#corePeak) this.#corePeak = close;
    const drawdownBps = ((this.#corePeak - close) / this.#corePeak) * 10000;
    if (drawdownBps >= CORE_TRAIL_BPS) {
      this.#coreSells += 1;
      return {
        side: 'sell',
        symbol: this.#symbol,
        qty: this.#coreQty,
        max_slippage_bps: SLIP_BPS,
        client_id: `a${this.#coreSells}x`,
      } satisfies SellInput;
    }
    return undefined;
  }

  #buyCore(state: BarsState): OrderInput | undefined {
    if (state.cash < CORE_NOTIONAL) return undefined;
    this.#coreBuys += 1;
    return {
      side: 'buy',
      symbol: this.#symbol,
      notional_quote_units: CORE_NOTIONAL,
      max_slippage_bps: SLIP_BPS,
      client_id: `a${this.#coreBuys}`,
    } satisfies BuyInput;
  }

  // --- satellite exits -------------------------------------------------------

  #scalpExit(state: BarsState, close: number): OrderInput | undefined {
    const open = this.#scalp;
    if (open === null) return undefined;
    const age = this.#seen - open.openedBar;
    const moveBps = ((close / open.entryUsdc) - 1) * 10000;
    let done = false;
    if (open.kind === 'pace') {
      done = age >= PACE_HOLD_BARS;
    } else {
      // Dip: bank the win, cut the loss, take the reversion, or age out.
      const reverted = this.#ema !== null && close >= this.#ema;
      done =
        moveBps >= SCALP_WIN_BPS ||
        moveBps <= -SCALP_LOSS_BPS ||
        reverted ||
        age >= SCALP_MAX_AGE;
    }
    if (!done) return undefined;
    this.#scalpSells += 1;
    return {
      side: 'sell',
      symbol: this.#symbol,
      qty: open.qty,
      max_slippage_bps: SLIP_BPS,
      client_id: `${open.kind === 'dip' ? 'd' : 'p'}${this.#scalpSells}x`,
    } satisfies SellInput;
  }

  // --- satellite entries -------------------------------------------------------

  #dipDecision(state: BarsState, close: number): OrderInput | undefined {
    if (this.#scalp !== null) return undefined;
    if (this.#dipBuys >= SCALP_MAX_BUYS) return undefined;
    if (this.#seen > SCALP_LAST_ENTRY_BAR) return undefined;
    if (this.#ema === null) return undefined;
    if (close > this.#ema * (1 - DIP_BELOW_BPS / 10000)) return undefined;
    if (state.cash < SCALP_NOTIONAL) return undefined;
    this.#dipBuys += 1;
    return {
      side: 'buy',
      symbol: this.#symbol,
      notional_quote_units: SCALP_NOTIONAL,
      max_slippage_bps: SLIP_BPS,
      client_id: `d${this.#dipBuys}`,
    } satisfies BuyInput;
  }

  #paceDecision(state: BarsState): OrderInput | undefined {
    if (this.#scalp !== null) return undefined;
    if (this.#filled >= TRADE_FLOOR) return undefined;
    if (this.#seen < PACE_FROM_BAR || this.#seen > PACE_TO_BAR) return undefined;
    if (this.#paceBuys >= PACE_MAX_BUYS) return undefined;
    if (this.#seen - this.#lastPaceFillBar < PACE_GAP_BARS) return undefined;
    if (state.cash < SCALP_NOTIONAL) return undefined;
    this.#paceBuys += 1;
    return {
      side: 'buy',
      symbol: this.#symbol,
      notional_quote_units: SCALP_NOTIONAL,
      max_slippage_bps: SLIP_BPS,
      client_id: `p${this.#paceBuys}`,
    } satisfies BuyInput;
  }
}

/** Build a fresh scalper: one instance per run, no shared state. */
export function createDriftScalper(): DriftScalper {
  return new DriftScalper();
}
