# Hourly Solana Trading Bot

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Ngntier/hourly-solana-c7512e04/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Ngntier/hourly-solana-c7512e04/reward.svg)

A deterministic TypeScript bot for the [Hourly Solana Trading Bot Challenge](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04) on make.fun. It trades hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF in the offline bars-replay sandbox.

## Strategy

- Starts from a diversified core basket, then tilts target weights toward the strongest volatility-normalised 3h/8h/20h momentum and EMA trend, capped per name.
- Scales gross exposure with market breadth and the median 8h move: near fully invested in a broad advance, stepped back hard in a broad decline.
- Exits positions on a trailing-stop break or a deep loss with a negative score, with a cooldown before re-entry.
- Rebalances on a 6-bar cadence past a wide drift band to keep fees small, guards pool impact, and de-risks as portfolio drawdown grows. Scores are smoothed bar to bar so hourly noise does not churn the book.

No network, clock or randomness: decisions depend only on the bars and account state the harness sends, so two runs produce byte-identical action logs.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim. Node 22.18 or later, nothing to install.
