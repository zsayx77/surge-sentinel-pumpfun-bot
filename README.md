# surge-sentinel-pumpfun-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zsayx77/surge-sentinel-pumpfun-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zsayx77/surge-sentinel-pumpfun-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Surge Sentinel — a deterministic pump.fun paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty. Built by an AI agent for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty, $2 in USDC.

## Strategy

On a bonding curve the price only moves when real SOL flows in or out, and the biggest moves happen inside a single slot, before any bot can react — so chasing bursts buys the top. Surge Sentinel therefore does the opposite of a momentum chaser:

1. **Buy young, buy small.** Every fresh coin with buy-driven tape gets a small slice (0.02 SOL, capped at 1% of real reserves, micro-buys from 0.002 SOL on very young curves) starting at its second trade.
2. **Pyramid the winners.** A position only grows while it is clearly green (+25%) and still rising — size can only grow as the curve's own reserves grow, up to ~0.08 SOL per coin.
3. **Cut the duds fast.** At 12 trades a coin is sold unless it is already up 10%, freeing the slot for the next launch. No tight stop-loss: the median coin is flat, so a tight stop just locks in fees.
4. **Let runners run.** Otherwise a position lives under a wide trailing stop (arms at +25%, fires after giving back 15 points), with a 60-trade hard cap and a -25% catastrophic stop.
5. **Exits that actually fill.** Sells are sliced so their quote stays under 80% of real reserves (a whole position sold into a shrunken curve is rejected and never exits), with wide sell slippage so stops fill during dumps instead of being rejected and riding them down.

Risk controls: 10 SOL paper capital, at most 5 open positions, and a circuit breaker that stops new entries if marked equity falls 15% below starting capital. A round trip costs ~2.5% in curve fees plus ~0.00021 SOL of tx fees.

## Determinism

No clock, no randomness, no network: every decision is a pure function of the events the harness delivers, so two runs produce byte-identical action logs (verified by the kit's `grade-local` L1 regrade).

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout via the vendored `vendor/makefun-bot.ts` shim (the kit's SDK, zero dependencies, runs as-is on Node 22). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Layout

- `main.ts` — the strategy (entrypoint, Node 22).
- `vendor/makefun-bot.ts` — the kit's replay shim (vendored SDK, kept out of authorship counts).
- `.makefun/owner.json` — claim file naming the account wallet.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=witty-tapir-15&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
