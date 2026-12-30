# predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/xkwll/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/xkwll/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Ember Perps Steady: a live crypto perpetuals paper-trading bot for predicted.gg, built for MPPM(gamma=10). It follows EMA/momentum trend on BTC, ETH and SOL perpetuals long or short with small gross exposure (at most 42% of equity, 16% per coin, 20% per order), locks a UTC day at +0.38% or stops it at -0.26%, cuts a position losing 0.13% of equity, tags every race order `mf1.<commit8>.<n>`, and flattens before the deadline. Prices come from OKX public swap tickers/candles (predicted.gg serves no market prices). The sandbox entrypoint `main.ts` copies `PREDICTED.json` to `/output/PREDICTED.json`; the live bot is `node/bot.mjs` and the bind helper is `node/bind.mjs`. Paper trading only, no real funds, keys stay in the environment and are never committed.

## Run it

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit first 8> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=rxs7gybf&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
