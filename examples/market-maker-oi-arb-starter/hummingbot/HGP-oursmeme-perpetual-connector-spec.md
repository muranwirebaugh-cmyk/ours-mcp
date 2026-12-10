# Hummingbot Governance Proposal (HGP) & Technical Specification: `oursmeme_perpetual` Connector

> **Status**: Pre-HGP Engineering Blueprint & Runnable V2 Strategy Ready
> **Target Repository**: [`hummingbot/hummingbot`](https://github.com/hummingbot/hummingbot) (`development` branch, `hummingbot/connector/derivative/oursmeme_perpetual/`)
> **Immediate Zero-Wait Usage**: Run [`oursmeme_oi_funding_arb_v2.py`](./oursmeme_oi_funding_arb_v2.py) directly in Hummingbot `scripts/` today alongside any CEX perpetual connector (`binance_perpetual`, `okx_perpetual`, `bybit_perpetual`, `hyperliquid_perpetual`).

---

## 1. Proposal Overview (HGP Template)

- **Connector Name**: `oursmeme_perpetual` (Mainnet `chainId: 56`) / `oursmeme_perpetual_testnet` (BNB Smart Chain Testnet `chainId: 97`)
- **Connector Category**: Perpetual DEX (`PerpetualDerivativePyBase`, Python-native async REST + EVM session-key / EIP-712 intent signing, same architectural family as `hyperliquid_perpetual` and `reya_perpetual`)
- **Chain**: BNB Smart Chain (`BSC`)
- **OpenAPI 3.1 Specification**: `https://devapi.ours.meme/api/agent/openapi.json`
- **Streamable HTTP MCP**: `https://devapi.ours.meme/api/mcp`

### Why `ours.meme` Matters for Hummingbot Market Makers & Arbitrageurs

OURS (`ours.meme`) is an AI-native perpetual DEX launchpad on BNB Smart Chain combining **USDC-margined pools** (`GM` isolated pools and `MLV` shared multi-market vaults) with **isolated Meme token-margined perpetuals** across **11 real-time Pyth Network price feeds** (`BTC`, `ETH`, `XAU`, `XAG`, `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`):

1. **`0.02%` (`2 bps`) OI-Balancing Fee Advantage**: Opening on the minority OI side or closing on the majority OI side pays **`0.02%` (`2 bps`)** (vs **`0.035%` (`3.5 bps`)** standard execution fee), creating structural positive basis + hourly funding arbitrage against Binance/OKX/Hyperliquid perpetuals whenever retail sentiment skews `longPct`.
2. **`0%` Profit Haircut & Pure Pyth Pricing**: Zero platform spread markup on Pyth Network bid/ask quotes and `0%` profit haircut (`1%` of realized net profit on profitable closes routes to on-chain `RiskReserve`).
3. **`0` Lockup for All LPs**: Both `GM` and `MLV` liquidity vaults enforce zero deposit/withdrawal cooldowns, allowing algorithmic desks to cycle inventory dynamically.
4. **Non-Custodial Session Keys (`SubaccountRouter`) & ~250ms Gasless Execution (`SequencerVault`)**:
   - Treasury MPC / Safe wallets delegate bounded hot trading keys via `SubaccountRouter` with on-chain `maxActions`, `days`, and `usdcBudget` ceilings and **zero withdrawal permissions** (all settled PnL can only return to the master wallet).
   - `SequencerVault` executes signed EIP-712 trading session orders in **~250ms** with **`0 BNB` gas** (`0.1 USDC/order` flat settlement fee).

---

## 2. Hummingbot Governance & Merge Path

Per [Hummingbot Governance Proposals (`docs/about/proposals.md`)](https://hummingbot.org/about/proposals/) and Connector QA Standards:

1. **Today (Zero Governance Wait)**:
   - Quant desks drop [`oursmeme_oi_funding_arb_v2.py`](./oursmeme_oi_funding_arb_v2.py) directly into `hummingbot/scripts/` to run delta-neutral `2-bps` OI-balancing basis arbitrage paired with Hummingbot's native CEX perpetual connectors.
   - Hummingbot Condor & AI agent users install the [`oursmeme-bnb-perp-arb`](https://github.com/hummingbot/skills) skill to scan 11 Pyth feeds, compare CEX spreads via local `HUMMINGBOT_API_URL`, and build non-custodial calldata.
2. **Mainnet (`chainId: 56`) Cutover & HGP Co-Sponsorship**:
   - Coordinate Exchange Partnership / Bounty HGP co-sponsorship with **Hummingbot Foundation** (`operations@hummingbot.org`), satisfying the 200,000 HBOT proposal threshold, 2+ days Discord `#proposals` review, and 3-day Snapshot vote (`hbot.eth`, 5M HBOT quorum).
   - Submit the core `PerpetualDerivativePyBase` PR against `hummingbot/hummingbot` (`development` branch, prefix `(feat) Add oursmeme_perpetual derivative connector`) with `>= 80%` unit test diff-coverage (`make development-diff-cover`).

---

## 3. `PerpetualDerivativePyBase` Module Blueprint

Target package structure inside `hummingbot/connector/derivative/oursmeme_perpetual/`:

```text
hummingbot/connector/derivative/oursmeme_perpetual/
├── __init__.py
├── oursmeme_perpetual_constants.py               # Domain URLs (mainnet/testnet), rate limits, 2-bps / 3.5-bps fee tiers
├── oursmeme_perpetual_web_utils.py               # Async REST factory & OpenAPI 3.1 tool throttling
├── oursmeme_perpetual_auth.py                    # Non-custodial TradingSession / SubaccountRouter hot-key signer (eth_account)
├── oursmeme_perpetual_utils.py                   # ConfigMap (oursmeme_account_address, oursmeme_session_private_key), fee schema
├── oursmeme_perpetual_api_order_book_data_source.py  # Pyth bid/ask + OI-skew synthetic orderbook & funding info stream
├── oursmeme_perpetual_user_stream_data_source.py     # Position, SequencerVault margin & order state tracker
└── oursmeme_perpetual_derivative.py              # Main PerpetualDerivativePyBase subclass
```

### Endpoint & Method Mapping

| Hummingbot `PerpetualDerivativePyBase` Hook | OURS OpenAPI 3.1 / Sequencer Endpoint | Implementation Notes |
| --- | --- | --- |
| `_initialize_trading_pair_symbol_map` | `POST /api/agent/tools/list_markets` | Maps `{UNDER}-USDC` (e.g., `BTC-USDC`, `XAU-USDC`) and meme-margined `{UNDER}-{TOKEN}` pairs to market contract addresses |
| `_format_trading_rules` | `POST /api/agent/tools/get_market` | Populates `min_order_size`, `max_leverage`, collateral decimals (`USDC` 18/6 decimals on BSC), and dynamic `10%` pool depth cap |
| `OrderBookDataSource._request_order_book_snapshot` | `POST /api/agent/tools/get_price` + `get_market` | Synthesizes deterministic top-of-book & depth tiers from live Pyth Network bid/ask + directional OI impact curve |
| `OrderBookDataSource.get_funding_info` | `POST /api/agent/tools/get_market` | Maps `fundingHourly`, `borrowHourlyLong`, `borrowHourlyShort`, `markPrice`, and `indexPrice` into `FundingInfo` |
| `_place_order` (`MARKET` / `LIMIT`) | `SequencedSettlementRouter` (`0 BNB` gas, ~250ms) or `POST /api/agent/tools/build_open_position` / `build_close_position` | Signs bounded `TradingSession` EIP-712 intent (`0.1 USDC/order`) or broadcasts `SubaccountRouter` transaction capped at `maxGasPriceWei` |
| `_place_cancel` | `GaslessOrders` / `build_cancel_order` | Cancels resting limit / TP / SL orders with `0 BNB` gas |
| `_update_Balances` | `POST /api/agent/tools/get_portfolio` | Reads available `USDC` wallet balance + `SequencerVault` margin balance |
| `_update_positions` | `POST /api/agent/tools/get_positions` | Maps active long/short positions, entry price, unrealized PnL, leverage, and liquidation price into Hummingbot `Position` objects |
| `_get_fee` | Local deterministic fee calculator | Returns `Decimal("0.0002")` (`2 bps`) when order reduces `|longPct - 50%|` skew, else `Decimal("0.00035")` (`3.5 bps`) |

---

## 4. Security & QA Verification Checklist

- [x] **Non-Custodial Key Isolation**: Connector accepts a dedicated `TradingSession` or `SubaccountRouter` hot private key (`oursmeme_session_private_key`) that possesses **zero on-chain withdrawal or token transfer privileges**.
- [x] **Keeper Gas Ceiling Enforcement**: Direct EVM transactions strictly clamp `gasPrice <= int(step["maxGasPriceWei"])` so Pyth keeper fulfillment never reverts.
- [ ] **Mainnet (`chainId: 56`) Production Endpoint Cutover**: Switch default `DEFAULT_DOMAIN` from `devapi.ours.meme` (`chainId: 97` Testnet) to production Mainnet API prior to opening the `hummingbot/hummingbot` core PR.
- [ ] **Unit Test Suite (`>= 80%` Diff Coverage)**: `test/hummingbot/connector/derivative/oursmeme_perpetual/` covering `aioresponses`-mocked REST snapshots, `2-bps` vs `3.5-bps` fee resolution, EIP-712 session signing, and position reconciliation.
