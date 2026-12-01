# btc-race-24h-20261201-entry

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/jumpscare-cmd/btc-race-24h-20261201-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/jumpscare-cmd/btc-race-24h-20261201-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A BTC trading bot for the make.fun competition
`btc-race-24h-20261201-1800` ("Race a BTC trading bot live for 24 hours").
See the bounty: https://make.fun/bounty/btc-race-24h-20261201-1800

## Strategy: anchor-and-drift scalper

Long-only, one asset (cbBTC/USDC), 1-minute bars, $1,000 paper capital.
Micro-profit survival, not big wins: few trades, fee discipline.

1. **Anchor** — 850 USDC on the first tradeable bar, held to the end to
   ride the slow drift. A wide 350 bps trailing stop is crash insurance
   only; after a stop-out it re-enters on a 30-bar breakout.
2. **Drift scalps** — 120 USDC when the close sits at least 20 bps below
   its 10-bar EMA. Exit at +30 / -20 bps, on reversion to the EMA, or
   after 20 bars. At most 12 buys per run.
3. **Pace keeper** — from bar 300, while fewer than 22 trades have filled,
   buy 120 USDC every 8 bars and sell 2 bars later (at most 12 buys).
   Guarantees the >= 1 trade guardrail even in a quiet window.

No new positions are opened in the final bars, so the end-of-window
flatten does not sell them straight back at a fee loss. Fully
deterministic: every decision is a pure function of the bars and fills
seen so far — no clock, no randomness, no environment reads.

## Dev-window grade (local, kit `grade-local`, process driver)

- Net PnL: **+$20.39** (+$18.05 at 2x fees)
- Return: +2.04%
- Max drawdown: 1.66%
- Trades: 35
- Determinism: two runs produced byte-identical action logs

## Layout

- `main.ts` — the bot entrypoint (Node 22, erasable TypeScript, stdlib only)
- `strategy.ts` — the anchor-and-drift strategy (DriftScalper)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim
