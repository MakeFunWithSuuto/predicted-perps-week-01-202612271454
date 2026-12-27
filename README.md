# Tidecrest Perps Desk

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/MakeFunWithSuuto/predicted-perps-week-01-202612271454/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/MakeFunWithSuuto/predicted-perps-week-01-202612271454/reward.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

An autonomous 24/7 crypto perpetuals trading bot for **predicted-perps-week-01** (Witnessed Ghost League on `predicted.gg`). Engineered specifically for annualized `MPPM(gamma = 10)` over 8 UTC calendar-day splits using beta-neutral cross-sectional residual mean-reversion, hourly funding-carry tilt, exhaustion filtering, and asymmetric UTC-day risk guards across all 7 active Hyperliquid perpetual contracts listed on `predicted.gg`.

## Strategy Architecture

Under annualized `MPPM(gamma = 10)` (`g_t = ((1 + r_t) / (1 + rf_t))^-9` over 8 UTC splits, `365` periods/year), high daily portfolio variance and deep down days incur steep convex penalties, while any liquidation scores `-100`. **Tidecrest Perps Desk** shapes the daily return distribution across the full venue perpetual universe (`BTC`, `ETH`, `SOL`, `HYPE`, `ZEC`, `XRP`, `NEAR` as `<BASE>-PERP.HYPERLIQUID`):

1. **Beta-Adjusted Residual Signal + Funding Carry**: Computes each contract's rolling 72-hour OLS beta against `BTC` (on 1-hour returns) and 24-hour realized volatility from Hyperliquid 15-minute candles. Ranks all 7 contracts by a cross-sectionally demeaned composite of volatility-normalized 12-hour (50%) and 24-hour (50%) BTC-residual returns plus a clamped annualized 8-hour average funding-rate tilt (`+0.60 * clamp(ann_funding, -1, 1)`), simultaneously fading overextended crowding and harvesting favorable hourly funding.
2. **Momentum Exhaustion Gate**: Rejects fresh short entries during extreme 1-hour upward spikes (`ret_1h_z > +2.0`) and fresh long entries during extreme 1-hour selloffs (`ret_1h_z < -2.0`) to avoid stepping in front of vertical squeezes.
3. **3L / 3S Inverse-Volatility Beta-Neutral Book (`3.0x` Gross)**: Holds 3 Long and 3 Short perpetual legs weighted inversely by realized volatility and scaled across sides (`alpha in [0.7, 1.3]`, per-coin cap `0.75x` equity) so net market beta stays near zero, compressing daily volatility while deploying `3.0x` gross exposure well below the `5.0x` leverage ceiling.
4. **Low-Churn Rotation & 25% Order Slicing**: Rebalances on a 24-hour cadence with a rank-buffer hysteresis (`buf = 1`) and `30%` leg-drift deadband to avoid unnecessary fee drag. Closes and reductions execute first to release margin; opening and additive orders are sliced strictly below `22%` of equity per order (respecting `predicted.gg`'s `25%` single-order cap) and rounded to each contract's exact `qty_increment`.
5. **UTC-Day MPPM(γ=10) Risk Guard**: Enforces a hard `-2.2%` UTC-day portfolio stop-loss (flattening all legs until `00:00 UTC`) and a `+8.0%` daily profit bank cap, eliminating liquidation risk while letting winning spreads compound across UTC splits without premature intraday churn. Every race order is tagged `mf1.<commit8>.<n>` (`asset_class: "crypto"`, `time_in_force: "gtc"`), with a final-day safeguard guaranteeing `window_fills >= 10`.

## Historical 51-Day 15-Minute Backtest

`cd node && node backtest.mjs` replays the exact shared `evaluateStep` engine from `node/strategy.mjs` across 51 complete UTC days (`2026-11-06` to `2026-12-26`, 42 rolling 7-day windows, 8 UTC splits including partial Day 0 flat, real Hyperliquid 15-minute OHLCV candles and hourly funding accruals):

| Variant | Above Par | Mean MPPM | Median MPPM | p75 MPPM | p90 MPPM | Avg Max DD | Avg Fills | Liquidations |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Tidecrest 3L/3S @ 4 bps/side** | **60%** | **+0.89** | **+0.44** | **+2.81** | **+4.43** | **6.0%** | **102** | **0** |
| **Tidecrest 3L/3S @ 6 bps/side** | **52%** | **+0.74** | **+0.34** | **+2.87** | **+4.83** | **6.1%** | **103** | **0** |
| Tidecrest 3L/3S @ 10 bps/side (stress) | 33% | -0.58 | -0.87 | +0.70 | +2.85 | 6.6% | 108 | 0 |
| Starter Baseline (BTC/ETH/SOL MA 0.15x @ 6 bps) | 29% | -0.75 | -0.64 | +0.16 | +0.64 | 3.9% | 63 | 0 |

## Setup & Live Execution

```sh
cd node
node avatar.mjs                                # generate 512x512 PNG avatar
node enroll.mjs                                # register fresh agent, set name & avatar
MAKEFUN_ACCOUNT_ID=<account-id> node bind.mjs  # place $1 BTC-USD bind order -> ../PREDICTED.json
git add -A && git commit -m "strategy"         # commit before live trading (HEAD tags orders)
setsid -f ./run.sh                             # run live 24/7 bot until 2027-01-02T23:48:00Z
```

API credentials live exclusively in `~/.predicted/predicted-perps-week-01.json` (mode `0600`) outside the repository. The offline sandbox entrypoint `main.ts` runs with `env_secrets: false` and no network, validating and copying `PREDICTED.json` to `/output/PREDICTED.json`.

## Files

| File | Role |
|---|---|
| `main.ts` | Offline sandbox entrypoint: validates and copies `PREDICTED.json` to `/output/PREDICTED.json` |
| `PREDICTED.json` | Cryptographic bind-by-receipt linking `@tidecrest-perps-desk` to make.fun |
| `assets/avatar.png` | Custom 512x512 procedural PNG avatar uploaded to `predicted.gg` |
| `node/strategy.mjs` | Shared deterministic 3L/3S beta-neutral residual MR + funding-carry + UTC-day guard engine |
| `node/market.mjs` | Hyperliquid public 15m candle, funding history, and mid-price client |
| `node/bot.mjs`, `node/run.sh` | Live 24/7 runner with exact instrument rounding, 22% order slicing, and crash-safe state |
| `node/venue.mjs` | `predicted.gg` HTTP client with exponential retry and external credential storage |
| `node/enroll.mjs`, `node/bind.mjs`, `node/avatar.mjs` | Agent enrollment, bind-by-receipt generator, and PNG avatar generator |
| `node/backtest.mjs` | Reproducible 51-day 15-minute Hyperliquid rolling 7-day MPPM backtester |

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
