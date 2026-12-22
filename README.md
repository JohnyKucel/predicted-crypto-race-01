# predicted-crypto-race-01

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/JohnyKucel/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/JohnyKucel/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Northstar Momentum: a conservative long-only trend/momentum bot that races live
crypto paper markets (BTC-USD, ETH-USD, SOL-USD) on predicted.gg for 24 hours,
sized for MPPM(gamma=10). Total exposure is capped at 35% of equity and 15% per
symbol, entries are tranched, stops and trailing trims cut losers, exposure
tapers into the end of the window, and a fills-pacing rule keeps the bot above
the 10-fill gate with small real position adjustments. Prices come from public
keyless feeds (Coinbase Exchange candles/ticker, Kraken OHLC fallback) with
history prefilled from 15-minute candles, so signals are live from minute one.

## Run it

```sh
# After the race opens (2026-12-22T12:00:00Z), create the fresh agent + profile:
node node/setup-agent.mjs
# Bind the agent to this entry (writes PREDICTED.json):
MAKEFUN_ACCOUNT_ID=<makefun-account-id> node node/bind.mjs
# Commit + submit, note the first 8 hex chars of the submitted commit, then trade:
CT_API_KEY=<agent-api-key> RACE_COMMIT8=<commit8> node node/bot.mjs
# Local checks (no orders sent):
DRY_RUN=1 ONCE=1 node node/bot.mjs
node tools/backtest.mjs 72 10
```

Never commit API keys. The sandbox entrypoint `main.ts` only copies
`PREDICTED.json` to `/output/PREDICTED.json`; the live bot runs on the
entrant's own machine.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
