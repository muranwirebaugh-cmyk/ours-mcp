# Market-Maker & 2-bps OI-Balancing Arbitrage Starter Kit

Production-ready **TypeScript** and **Python** reference engines for quantitative market makers, delta-neutral basis desks, and algorithmic liquidity providers integrating with **OURS (`ours.meme`)** on **BNB Smart Chain**.

- **OpenAPI 3.1 Specification**: `https://devapi.ours.meme/api/agent/openapi.json`
- **Streamable HTTP MCP Endpoint**: `https://devapi.ours.meme/api/mcp`
- **Supported Pyth Network Oracle Feeds (11 Real-Time Feeds)**: `BTC`, `ETH`, `XAU` (24/7 Gold), `XAG` (24/7 Silver), `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`

> **Network Note**: The public sandbox (`https://devapi.ours.meme`) currently runs on **BNB Smart Chain Testnet (`chainId: 97`)**. Set `OURSMEME_API_URL` to the production endpoint on Mainnet (`chainId: 56`) without changing any client logic.

---

## 1. Quantitative Execution & Fee Architecture (`v18`)

| Parameter | Specification | Desk Implication |
| --- | --- | --- |
| **OI-Balancing Fee** | **`0.02%` (`2 bps`)** | Paid when **opening on the minority OI side** or **closing on the majority OI side** |
| **Standard Execution Fee** | **`0.035%` (`3.5 bps`)** | Paid when opening on the majority OI side or closing on the minority OI side |
| **Profit Haircut** | **`0%`** | Zero extra profit fee (`1%` of realized net profit on profitable closes routes to on-chain `RiskReserve`) |
| **Oracle Pricing** | **Pure Pyth Network Bid/Ask** | Zero artificial platform spread markup on Pyth oracle quotes |
| **LP Vault Lockup** | **`0` Lockup (`GM` & `MLV`)** | Zero cooldown or lockup for all LPs (isolated `GM` pools and shared `MLV` vaults) |
| **Gasless Order Routing** | **`SequencerVault` (`0.1 USDC/order`)** | Optional `0 BNB` gas order execution (~250ms sequenced fills) |
| **Non-Custodial Session Keys** | **`SubaccountRouter`** | Master cold/MPC wallet authorizes a hot trading key with hard on-chain `maxActions`, `days`, `usdcBudget`, and **zero withdrawal rights** |

---

## 2. Core Desk Strategies Implemented Here

### Strategy A: `2-bps` Minority-Side OI Rebalancing + Funding Carry Arbitrage
Permissionless community and official perpetual markets on OURS frequently develop directional open-interest skew (for example, `longPct > 75%` during retail rallies or `< 25%` during selloffs).
1. **Scan Skew (`list_markets`)**: Identify markets across the 11 Pyth feeds where `|longPct - 50%| >= threshold` and pool depth exceeds your desk minimum.
2. **Enter Minority Side at `2 bps` (`build_open_position`)**:
   - If `longPct > 50%`, open **short** on OURS at **`0.02%` (`2 bps`)** and hedge **long** delta on an external venue (Binance/OKX/Bybit perp or spot).
   - If `longPct < 50%`, open **long** on OURS at **`0.02%` (`2 bps`)** and hedge **short** delta externally.
3. **Collect Skew Funding Carry**: Capture net hourly funding paid by the crowded side (`fundingHourly` adjusted for `borrowHourlyLong` / `borrowHourlyShort`) with `0%` profit haircut upon exit.

### Strategy B: `0-Lockup` `GM` / `MLV` LP Vault Inventory Cycling
1. **Deposit Liquidity (`build_deposit_lp`)**: Mint native unlocked `GM` (isolated market) or `MLV` (shared multi-market) LP shares with **`0` lockup**.
2. **Hedge Net Pool Exposure**: Monitor `longPct` and `oi` via `get_market` to delta-hedge residual pool exposure on external CEX venues while earning LP fee share.

### Strategy C: Non-Custodial Cold/Hot Key Separation (`SubaccountRouter`)
Never place master treasury keys on an execution server:
1. Run `build_agent_authorize` once from your MPC / Safe / hardware treasury wallet (`account`) to authorize a dedicated hot execution address (`agent`) with strict on-chain bounds (`maxActions`, `days`, `usdcBudget`, `gasBudgetBnb`).
2. Pass `agent: "0xHotExecutionKey"` to `build_open_position` and `build_close_position`. The hot key signs order calldata directly, while all settled PnL can **only** return to `account` on-chain.
3. Revoke instantly anytime via `build_agent_revoke`.

---

## 3. Directory Layout & Quick Start

```text
examples/market-maker-oi-arb-starter/
├── README.md
├── typescript/
│   ├── package.json
│   └── mm-oi-arb.ts          # Runnable TypeScript OI-skew scanner + calldata/viem executor
├── python/
│   ├── requirements.txt
│   └── mm_oi_arb.py          # Runnable Python 3.10+ quant client + web3.py signing loop
├── hummingbot/
│   ├── README.md
│   ├── oursmeme_oi_funding_arb_v2.py           # Drop-in Hummingbot V2 ScriptStrategyBase + standalone check
│   └── HGP-oursmeme-perpetual-connector-spec.md # HGP & PerpetualDerivativePyBase native connector blueprint
└── defillama-adapter/
    ├── README.md
    └── index.js              # Pre-built DefiLlama dimension-adapters (volume/fees) & TVL module
```

### Run TypeScript Engine (Zero-Install on Node 22+)

```bash
cd examples/market-maker-oi-arb-starter/typescript
node --experimental-strip-types mm-oi-arb.ts

# Customize collateral, leverage, skew filter, or delegated SubaccountRouter hot key:
MIN_SKEW_PCT=10 COLLATERAL_USDC=500 LEVERAGE=5 \
  ACCOUNT_ADDRESS=0xYourTreasuryWallet \
  AGENT_ADDRESS=0xYourHotSessionKey \
  node --experimental-strip-types mm-oi-arb.ts
```

### Run Python Quant Engine

```bash
cd examples/market-maker-oi-arb-starter/python
python3 mm_oi_arb.py --min-skew 10 --collateral 500 --leverage 5
```

### Run Hummingbot V2 2-bps OI-Balancing Strategy (`ScriptStrategyBase`)

Drop [`hummingbot/oursmeme_oi_funding_arb_v2.py`](./hummingbot/oursmeme_oi_funding_arb_v2.py) directly into your Hummingbot `scripts/` folder (`start --script oursmeme_oi_funding_arb_v2.py`), or run the standalone live pre-flight check from any terminal:

```bash
python3 examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py \
  --standalone-check --underlying ALL --min-skew 5 --collateral 100 --leverage 5
```

See [`hummingbot/HGP-oursmeme-perpetual-connector-spec.md`](./hummingbot/HGP-oursmeme-perpetual-connector-spec.md) for the native `PerpetualDerivativePyBase` (`oursmeme_perpetual`) connector specification and Hummingbot Governance Proposal (HGP) blueprint.
