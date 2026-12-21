# sol-1h-bar-paper-dec21

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/takhao666/sol-1h-bar-paper-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/takhao666/sol-1h-bar-paper-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

Solana 1H Bar Paper Sprint (Dec 21) entry — paper-trading bot for the
`solana-bars-1h` template (`bars-forward-72h`, ranked by net PnL; a prize
requires beating the equal-weight buy-and-hold house baseline, ≥8 trades,
max drawdown ≤25%).

## Strategy

Long-only, deterministic, no network/clock/randomness (`node main.ts`,
bars-replay/v1 protocol on stdin/stdout, vendored SDK in `vendor/`).

- Stays ~99% invested in the whole 7-symbol universe from the first
  tradable bar, like buy-and-hold — in a 72h forward window cash drag is
  the surest way to lose to a fully invested baseline in a rally.
- Every 6 bars it tilts cross-sectionally **against** the recent
  6h/12h/24h move (volatility-penalised score, weights ∝ exp(-K·score),
  water-filled to 99% and capped just under the 25% per-symbol limit):
  systematically selling strength and buying weakness. On the kit dev
  window a momentum tilt lost to buy-and-hold while the reversal tilt beat
  it on the dev window, on a sign-mirrored copy, and on most rolling 72h
  sub-windows.
- A 3%-of-equity no-trade band keeps turnover (10bp fee + 5bp slippage
  per side plus pool impact) low; sells go first and the buys they fund
  follow on the next bar.
- Drawdown guard: past 18% drawdown from peak equity (guardrail 25%),
  half of every position is sold and rebalancing pauses 12 bars. A
  late-window safeguard guarantees the 8-trade minimum.

## Run it

```sh
node main.ts  # bars-replay protocol on stdin/stdout
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
