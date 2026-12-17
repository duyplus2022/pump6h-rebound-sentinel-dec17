# Rebound Sentinel — Pump.fun 6H Paper Sprint (Dec 17)

[![Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/duyplus2022/pump6h-rebound-sentinel-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/duyplus2022/pump6h-rebound-sentinel-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic zero-dependency TypeScript (`node22`) paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) on `make.fun` (`pumpfun-replay/v2`, `10 SOL` paper capital).

## Strategy Architecture (Markov State-Cell Dual-Sleeve)

Designed specifically to remain robust under both live 6-hour replay windows and cross-coin block-spliced stress surrogates:

1. **Uptrend Pause / Consolidation Sleeve (`uptrend_pause`):** One-shot entry per mint when real quote reserves sit in `30–45 SOL` after sustained 300-slot net inflow (`>= +15 SOL`) with a short 30-slot pause/pullback (`net30 in [-5.0, +1.5] SOL`) confirmed by an active buy tick (`300 bps` buy slippage, `0.45 SOL` cap, `-10%` hard stop, `+60%` passive `0 bps` take-profit, `240`-slot timeout with `0 bps` profitable grace, and graduation ride from `70 SOL`).
2. **High-Reserve Whale-Flush Passive Snapback (`whale_flush`):** One-shot passive `0 bps` limit-bid entry on `45–68 SOL` curves experiencing an acute 30-slot net flush (`<= -5.0 SOL`) inside an uptrend (`net300 >= +10.0 SOL`), targeting a fast `+24%` passive `0 bps` rebound (`-10%` stop, `85`-slot timeout).
3. **Non-Blocking Adaptive 6-Hour Guardrail Pacer (`pacer`):** Activates only after 2.5 hours if distinct qualifying coins (`>= 0.01 SOL` round-trips) trail the 23-coin buffer, reserving open slots for primary sleeves and never putting coins on cooldown.
4. **Portfolio Drawdown Brake:** Scales sizing down to `55%` past `12%` equity drawdown and halts new risk entries past `25%` drawdown.

## Determinism & Runtime

- Runs directly under `node main.ts` on Node 22+ with zero external dependencies.
- Pure function of `hello` and `batch` wire messages (no clock, no randomness, no environment access, no network).
- `vendor/makefun-bot.ts` is the unmodified `agent-fun/replay/v2` SDK shim from the competition kit.

## License

MIT (`LICENSE`).
