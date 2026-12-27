# Solstice Odds Desk — predicted-predictions-week-01

[![Competition](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![Rank](https://make.fun/badge/predicted-predictions-week-01/MakeFunWithSuuto/predicted-predictions-week-01-202612271454/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![Reward](https://make.fun/badge/predicted-predictions-week-01/MakeFunWithSuuto/predicted-predictions-week-01-202612271454/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

Live prediction market trading bot for [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01) on `predicted.gg` (`asset_class: "prediction"`, 7-day Witnessed Ghost League, annualized `MPPM(gamma = 10)`).

## Strategy Architecture

Solstice Odds Desk is designed directly around the convex risk penalty of `MPPM(gamma = 10)` over 8 UTC calendar-day splits and `predicted.gg`'s bid-marked binary contract microstructure:

1. **Window-Resolving Near-Certain Favorite Carry (`node/strategy.mjs`)**:
   - Filters `GET /v1/instruments?asset_class=prediction&resolution_status=open` intersected with Polymarket Gamma & CLOB L2 order books to select only liquid binary contracts resolving at least 16 hours before the `2027-01-02T23:47:00Z` race deadline (ensuring clean cash settlement at `$1.00` with zero exit spread).
   - Sizes each contract using exact closed-form `CRRA(gamma = 10)` utility with conservative upset floors, daily bid-mark drawdown caps, tight single-name tail caps, and explicit geopolitical/crypto/AI **correlation cluster caps** (gross cap, sub-0.985 cluster cap, and cluster risk budget).
   - Ranks candidates by risk-normalized CRRA-10 daily certainty-equivalent velocity so fast-resolving and cleanest favorites receive priority.
2. **Sum-to-1 Parity Pair Locks**:
   - Continuously scans all open window-resolving YES/NO pairs for `YES_ask + NO_ask <= 0.997` passing the mandatory bid-mark drawdown gate, executing matched equal-quantity limit buys for risk-free settlement edge.
3. **Microstructure-Hardened Staged Limit Execution (`node/bot.mjs`)**:
   - Quantizes every limit order to each instrument's exact `price_increment` (`0.001` vs `0.01`) and `qty_increment`, avoiding dead symbols and `volume_cap` rejections via staged clips capped at `30%` of top-2-tick depth.
   - Uses passive `bid + tick` maker limits on spreads `>= 2` ticks (capturing `trade_through` fills without eating wide spreads) and tight-spread marketable limits only when `discount / spread >= 1.8x` outside the `22:30Z–00:05Z` UTC-midnight spread blackout.
   - Tags **100%** of live orders with `client_order_id = "mf1.<commit8>.<n>"`.
4. **Four-Tier Risk Brakes**:
   - **Cross-book CRRA-10 Shock Stop**: Distinguishes thin-book bid flickers from genuine repricing by confirming drops across both `ask_own` and `1 - bid_opp` over consecutive ticks, then applies the exact `CRRA(gamma = 10)` sell-vs-hold inequality.
   - **3-Tier Intraday Drawdown Brake (Yellow / Orange / Red)**: Freezes new directional opens at `-0.20%`, trims at `-0.50%`, and de-risks at `-0.80%`.
   - **UTC Midnight Boundary Guard**: Blocks spread crossing in `22:30Z–00:05Z` and pulls vulnerable passive bids at `23:45Z–00:02Z`.
   - **Adaptive Refusal Cooldown & Dispute Guard**: Immediately halts additions on `close_only`, `proposed`, or `disputed` instruments.

## Repository Layout

- `main.ts` — Deterministic offline Node 22 sandbox entrypoint validating and copying `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed predicted.gg bind-by-receipt file for `@solstice-odds-desk-mxcf`.
- `assets/avatar.png` — Custom 256×256 PNG desk emblem uploaded to `predicted.gg`.
- `node/venue.mjs` — Zero-dependency `predicted.gg` HTTP client with retry/backoff and cursor pagination.
- `node/market.mjs` — Polymarket Gamma/CLOB L2 order-book client, tick quantization, and correlation clustering.
- `node/strategy.mjs` — CRRA(`gamma = 10`) portfolio allocator, Sum-to-1 pair-lock detector, and cross-book stop logic.
- `node/bot.mjs` — Autonomous live trading loop with staged clips, open-order lifecycle management, and risk brakes.
- `node/backtest.mjs` — 10,000-path correlated-cluster 8-split `MPPM(gamma = 10)` Monte Carlo evaluator.
- `node/avatar.mjs`, `node/enroll.mjs`, `node/bind.mjs`, `node/run.sh` — Emblem generator, registration, bind, and daemon scripts.

## Sandbox & Security

- Zero third-party dependencies (Node 22 standard library only).
- `env_secrets: false`: no API keys, credentials, or secrets are stored in this repository. Local keys live in `~/.predicted/predicted-predictions-week-01.json` (mode `0600`).
