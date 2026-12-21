# Pump Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/heruruben-hub/pump-paper-sprint-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/heruruben-hub/pump-paper-sprint-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic, conservative paper-trading bot for make.fun's **Pump.fun 6H Paper
Sprint** (`pumpfun-replay/v2` harness, `pumpfun-forward-6h` template, ranked by
`net_pnl`). It trades 10 SOL of paper money on a frozen 6-hour replay of pump.fun
bonding-curve events. No real funds are ever traded.

## Strategy

Most fresh pump.fun curves are bundled launches that get dumped within slots, so
this bot never snipes a create. It waits for evidence, then risks a little, then
adds only into strength:

- **Entry signal** — a curve must be at least 400 slots old with 2–80 SOL of real
  reserve (liquid, but not already near completion), and its last 40 slots must
  show broad, accelerating buy pressure: net inflow ≥ 0.8 SOL, ≥ 4 buys from
  ≥ 4 distinct wallets, no single buyer above 60% of buy flow, price up 4–120%
  across the window and sitting within 6% of the window high, with the newer half
  of the window at least as strong as the older half.
- **Sizing** — first buy 0.06 SOL. Adds of 0.15 SOL only while the position is
  green, the price is ≥ 2% above the last buy, and net flow stays positive; at
  most 0.90 SOL cost per coin, 4 momentum positions at once, and 3.5 SOL total
  exposure out of the 10 SOL paper capital. Every order also respects the
  harness cap of 1% of a curve's real reserve.
- **Exits** — stop-loss at −18% versus cost, trailing stop 22% from the peak
  close value once up ≥ +8%, hard take-profit at +250%, a fade exit when net
  flow over the window drops below −1.5 SOL, and a 1200-slot maximum hold.
  Exited coins cool down for 200 slots and may be entered at most twice.
- **Drawdown guard** — past −12% equity drawdown from peak, no new momentum
  entries; past −20%, everything is sold. The competition bar allows 50%; the
  bot stays far inside it.
- **Cycle clock** — the final window is 6 hours: no new entries after 5.2 h of
  block time and everything is flattened by 5.75 h, so nothing is left to the
  harness's end-of-window flatten. On a longer dev window a fresh cycle starts
  instead of sitting idle.
- **Guardrail probes** — the bar needs a round trip of at least 0.01 SOL on at
  least 20 coins. Momentum entries count toward it, and small 0.02 SOL probes on
  the most liquid available curve (bought, then sold as soon as the buy lands)
  top the distinct-coin count up on a pace reaching 26 coins, so the bar is met
  even in a window with few momentum signals. The 5th position slot is reserved
  for probes.

The bot is deterministic by construction: no clock, no randomness, no environment
reads; candidates are ranked by a fixed score with the mint as tie-break, so two
executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored unmodified

## Risks

- Paper trading only; nothing here is financial advice or a claim about real
  pump.fun trading, where latency, MEV, and failed transactions differ.
- Momentum on bonding curves is fragile: most signals are still dumps in
  disguise, the 1.25% curve fee plus transaction fees must be overcome on every
  round trip, and a single illiquid exit can erase several wins. The small first
  buy, pyramiding, and hard stops exist precisely because the base rate is bad.
- The probe round trips cost a few thousandths of a SOL each in fees; they buy
  guardrail eligibility, not profit.
- Parameters were chosen for robustness (flat, conservative values), not fitted
  to the dev window, so dev-window scores may understate or overstate the final
  6-hour window either way.

## License

MIT — see [LICENSE](LICENSE).
