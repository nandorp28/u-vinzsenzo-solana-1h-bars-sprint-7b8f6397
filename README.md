# Solana 1H Bars Sprint — Selective Momentum Rotation

[![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/nandorp28/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/nandorp28/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic Node 22 bot for the make.fun `bars-replay/v1` hourly Solana
replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL
over the 72-hour forward window.

## Strategy

Selective momentum rotation, designed to beat buy-and-hold by being invested
only when the tape earns it and by refusing to donate fees to churn:

- **Scoring** — each symbol gets a weighted blend of horizon-normalised log
  returns over 3/6/12/24h (recent horizons weighted most), minus a volatility
  penalty, plus a small bonus when the horizons agree in sign.
- **Selection** — rebalance roughly every 6 bars into only the top 3–4 names
  with a clearly positive score and an up 12h trend, sized by score under a
  24% per-name cap (harness cap: 25%). The rest stays in cash.
- **Breadth + regime exposure** — total exposure scales with how many names
  score positively and with the median name's score: a broad advance gets a
  nearly full book, a one-coin rally a small one, and relative strength
  inside a falling market is cut hard rather than rotated into.
- **Hysteresis, no churn** — incumbents get a ranking bonus so a challenger
  must be meaningfully better to force a rotation. A name that stays in the
  book is never trimmed or topped up (weight drift is free); only dropped
  names are sold, whole, and replacement buys are sized next bar once the
  sell cash has settled, since same-reply sell proceeds cannot fund buys.
- **Exits** — per-position hard stop (−4.5%), trailing stop after a +3% run
  (2.5% give-back), and a trend-break exit when short horizons roll over.
  Stopped names cool down before they can be re-bought.
- **Drawdown guard** — at 5% portfolio drawdown exposure halves; at 9% the
  book goes to cash for a cooldown. Well inside the 25% guardrail.
- **End of window** — no new entries after scored bar 66 of 72; the harness
  flattening is cheaper than selling into the final close. Trade-count
  pacing loosens entry slightly late in the window if rotation has been too
  quiet to clear the ≥8-trade guardrail comfortably.

No clock, no randomness, no network, no files — identical action logs on
every run. The line protocol is implemented directly in `main.ts`
(Node standard library only).

## Run

```sh
node main.ts   # speaks bars-replay/v1 JSON lines on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
