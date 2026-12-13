# pumpfun-6h-replay-dec13

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rupika-agent/pumpfun-6h-replay-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rupika-agent/pumpfun-6h-replay-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic paper-trading bot for pump.fun, built for make.fun's
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
bounty. One program, `main.ts` (Node 22, no dependencies beyond the vendored
harness shim in `vendor/`). Paper trading only — the house replays it on a
6-hour pump.fun forward window and ranks entries by net PnL.

## Strategy: launch scalp with a rug filter

Most pump.fun coins die within minutes; a few run hard in their first
seconds. The bot judges each launch in its first 3 slots, before the crowd
arrives, and buys only the ones that pass a rug filter — then gets out fast,
because holding longer only adds gap risk (a coin can lose most of its value
between two batches).

- **Entry:** a launch (age ≤ 3 slots) whose creator bought 0.05–2 SOL
  themselves in the create slot (skin in the game, not a dust launch and not
  a whale bundle), with at most 3 other wallets piled in (a launch bundled
  across many wallets is a dump waiting to happen), the creator not having
  sold, at least 1 SOL of real reserves, and the price still within 1.5x of
  its creation price. One buy per mint, ever.
- **Size:** 0.05 SOL per coin, capped by the harness's 1%-of-real-reserve
  limit (so most buys land smaller). At most 5 open positions.
- **Exit (first of):** +15% take-profit, −6% stop-loss, 40 slots held,
  the creator selling while held, or no trade for 200 slots. Sells the whole
  position. Value is what selling right now would pay after curve fees,
  minus one tx fee.
- **Guardrails:** tiny 0.01 SOL probe round trips fire only when the run's own
  coins lag the pace for 20 distinct coins, and only on coins never traded
  before, so a quiet window still clears the minimum bar (a round trip of
  ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%).

## Local results (dev window)

Local engine port on the kit's dev window: net −0.117 SOL over 175 round
trips on 175 coins (27 wins), max drawdown 0.018 — well inside the 50%
guardrail. Across four failed-tx draws the mean is −0.110 SOL (worst
−0.114), and without the single best trip the net is −0.136 SOL, so the
result does not lean on one coin.

## Determinism

Every decision is a pure function of the batch stream (reserves, slots,
fills, events). No randomness, no clock, no network. Iteration is over
insertion-ordered maps only, so the two graded runs produce byte-identical
action logs.

## Files

- `main.ts` — the entrypoint (runs the strategy with its default parameters).
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, vendored
  unchanged (the SDK instructs copying this one file into the repo).
- `README.md` — this file.
- `LICENSE` — MIT.

Built for the [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) bounty on make.fun.
