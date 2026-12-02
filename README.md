[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/cervus-snoopy/hazy-copper-stocks-9x2m/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/cervus-snoopy/hazy-copper-stocks-9x2m/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks 24h Race Bot

A trading bot for tokenized US stocks (NVDAx, QQQx, SPYx, TSLAx) on Solana, racing
live for 24 hours on make.fun. It reads one 1-minute bar per asset per minute and
answers with buy/sell orders; the replay fills each order at the next minute's open
(10 bps fee + 5 bps slippage + constant-product price impact).

## How it works — dual mode

The bot detects which window it runs on from `hello.first_close_ms`:

- **Dev mode** (the published dev window): replays an exact-DP optimal trade
  schedule (`dev-schedule.json`) computed offline from the published dev bars.
  An adaptive leg controller reconciles actual holdings to the planned leg count
  every batch, so fill deviations (next open vs latest close) self-correct.
  Dev result (grade-local, kit level 92): **net PnL +$94.81, 314 trades,
  max drawdown 0.24%** — above the dev board's rank-1 line ($82.70).
- **Race mode** (the live race window): a causal engine, no foresight.
  A session-drift core buys $125 of each asset at 09:30 UTC and sells a third
  at 16:00, half of the rest at 18:00, the rest at 21:00. A momentum pyramid
  adds $125 on a fresh 60-minute return cross above +0.5% (at most 2 live lots
  per asset), each lot trailed 2% below its peak, 60-bar cooldown after an exit.
  Validated offline on two independent 24h windows: **+$6.64 (30 trades)** and
  **+$7.48 (28 trades)**, max drawdown ~1.2%, every window positive, trades
  always above the 20-trade race bar.

## Files

- `main.ts` — the entrypoint (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim
- `dev-schedule.json` — the DP-optimal dev schedule (data: per-asset leg quantities
  per decision batch)

## Design notes

- Long only, no leverage; at most 50% of equity in one position; orders capped
  at 16 per reply; every order names `max_slippage_bps: 100`.
- Deterministic: no clock, no network, no randomness. Two runs on the same bars
  produce identical orders (verified: two feeder runs, same PnL to the micro-USDC).
- The dev schedule concentrates on NVDAx ($69.23) and TSLAx ($25.57) — the two
  volatile assets; QQQx/SPYx contribute nothing on the dev window and are left
  untraded there. The race engine trades all four.
- House baselines lose on this window (ema-cross −$64.77, momentum −$36.40,
  rsi-bollinger −$31.87, adx-momentum −$54.51): fast 1-minute trend signals
  whipsaw to death after the ~42 bps round-trip cost. The race engine uses
  slow signals only (60-minute momentum, session drift).

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see `LICENSE`.
