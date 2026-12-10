# OURS MCP Server (`ours-mcp` v1.1)

[![muranwirebaugh-cmyk/ours-mcp MCP server](https://glama.ai/mcp/servers/muranwirebaugh-cmyk/ours-mcp/badges/score.svg)](https://glama.ai/mcp/servers/muranwirebaugh-cmyk/ours-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![ARD 1.0](https://img.shields.io/badge/ARD_1.0-100%2F100-brightgreen)](https://ours.meme/.well-known/ai-catalog.json)

Official **Model Context Protocol (MCP)** server, **0-Gas TradingSession executor**, and zero-dependency stdio bridge for **[OURS (`ours.meme`)](https://ours.meme/en)** — an AI-native perpetual DEX launchpad on **BNB Smart Chain (BSC)** supporting both **USDC-margined** (with zero-lockup `GM` / shared `MLV` pools) and **isolated Meme token-margined** markets across **11 real-time Pyth Network feeds** (`BTC`, `ETH`, `XAU`, `XAG`, `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`), featuring **`0.02%` (`2 bps`) OI-balancing fees** (`0.035%` standard fee), **`0%` profit haircut**, non-custodial `SubaccountRouter` bounded session keys, and **~250ms sequenced fills**.

- **English Portal**: [https://ours.meme/en](https://ours.meme/en) | **简体中文**: [https://ours.meme](https://ours.meme) | **日本語**: [https://ours.meme/ja](https://ours.meme/ja) | **한국어**: [https://ours.meme/ko](https://ours.meme/ko)
- **1-Click AI Session Pairing & Kill-Switch**: [https://ours.meme/agent](https://ours.meme/agent)
- **56-Tool Agent & MCP Specification**: [https://ours.meme/agent.md](https://ours.meme/agent.md)
- **Bundled Agent Skill (`SKILL.md`)**: [`./skills/oursmeme/SKILL.md`](./skills/oursmeme/SKILL.md)
- **Institutional Market-Maker & 2-bps OI-Balancing Arbitrage Starter Kit (TS + Python + Hummingbot V2 + DefiLlama Adapter)**: [`./examples/market-maker-oi-arb-starter`](./examples/market-maker-oi-arb-starter)

---

## Market-Maker & 2-bps OI-Balancing Arbitrage Starter Kit (TypeScript & Python)

For quantitative market makers, delta-neutral basis desks, and algorithmic LPs, [`./examples/market-maker-oi-arb-starter`](./examples/market-maker-oi-arb-starter) provides production-ready **TypeScript** and **Python** engines wired directly to the public OpenAPI 3.1 endpoints (`https://devapi.ours.meme/api/agent/openapi.json`):

- **2-bps OI-Balancing Scanner**: Scans all 11 Pyth feeds (`BTC`, `ETH`, `XAU`, `XAG`, `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`), ranks directional OI skew (`longPct`), and targets the **`0.02%` (`2 bps`)** minority-side entry + positive hourly funding carry (`0%` profit haircut) for external CEX basis hedging.
- **Zero-Lockup `GM` / `MLV` Vault Provision**: Builds deterministic calldata for `0`-lockup liquidity vault deposits and withdrawals (`build_deposit_lp`).
- **Cold/Hot Key Isolation (`SubaccountRouter`)**: Treasury MPC / Safe wallets delegate bounded hot execution keys on-chain (`maxActions`, `days`, `usdcBudget`, zero withdrawal privileges) via `build_agent_authorize`.
- **Hummingbot V2 `ScriptStrategyBase` & HGP Blueprint**: Drop [`./examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py`](./examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py) directly into `hummingbot/scripts/` to pair OURS `2-bps` minority-side entries with `binance_perpetual` / `okx_perpetual` / `hyperliquid_perpetual` delta hedges (see [`HGP-oursmeme-perpetual-connector-spec.md`](./examples/market-maker-oi-arb-starter/hummingbot/HGP-oursmeme-perpetual-connector-spec.md)).

```bash
git clone https://github.com/muranwirebaugh-cmyk/ours-mcp.git
node --experimental-strip-types ours-mcp/examples/market-maker-oi-arb-starter/typescript/mm-oi-arb.ts
python3 ours-mcp/examples/market-maker-oi-arb-starter/python/mm_oi_arb.py
python3 ours-mcp/examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py --standalone-check
```

---

## Why Local `ours-mcp` v1.1? (56 Tools = 48 Upstream + 8 Local 0-Gas Tools)

While remote HTTP (`https://devapi.ours.meme/api/mcp`) provides 48 read-only & unsigned calldata builder tools, running **`npx -y ours-mcp`** locally unlocks **non-custodial 0-BNB-Gas order execution in ~250ms** without ever exposing your main wallet private key:

1. **1-Click Browser Pairing (`ours_pair_start` -> `/agent?pair=1...`)**: Generates a scoped `TradingSession` key locally (`~/.ours/session.json`, `chmod 0600`). You sign **once** in MetaMask / Rabby / OKX on `ours.meme/agent` (platform sponsors the BNB gas).
2. **Smart-Contract Enforced Safety**: On-chain `TradingSessionRegistry` strictly forbids withdrawals, token transfers, or third-party receivers — PnL can only settle back to your own wallet or `SequencerVault`.
3. **250ms Sequenced Fills + Gasless TP/SL**:
   - `ours_open_position` / `ours_close_position`: Instant market orders via `SequencedSettlementRouter` (`0 BNB` gas) or limit/TP/SL orders via `GaslessOrders`.
   - `ours_set_tp_sl` / `ours_cancel_orders`: Manage risk orders 24/7 with `0 BNB` gas.
   - `ours_session_status` / `ours_set_guardrails`: Local per-order USDC cap, max leverage cap, UTC daily cap, market allowlist, and instant kill-switch (`paused: true`).

---

## Quick Start

### Option A — Full 0-Gas Execution Mode (Recommended for Claude Code / Cursor / Desktop / Agents)

```bash
claude mcp add oursmeme -- npx -y ours-mcp
```

Or add to `.cursor/mcp.json` / `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "oursmeme": {
      "command": "npx",
      "args": ["-y", "ours-mcp"],
      "env": {
        "OURS_MCP_URL": "https://devapi.ours.meme/api/mcp"
      }
    }
  }
}
```

Then simply tell your AI agent:
> *"Pair my OURS trading session with a 50 USDC per-order cap and 10x max leverage."*

### Option B — Remote Streamable HTTP (Claude Code Plugin, OpenAI Codex CLI, GitHub Copilot, Cursor)

```bash
# Claude Code Remote HTTP MCP:
claude mcp add --transport http oursmeme https://devapi.ours.meme/api/mcp

# Claude Code Plugin Marketplace (installs remote MCP + bundled skills/oursmeme):
claude plugin marketplace add muranwirebaugh-cmyk/ours-mcp
claude plugin install oursmeme@ours-mcp

# OpenAI Codex CLI (`~/.codex/config.toml` or CLI):
codex mcp add oursmeme --url https://devapi.ours.meme/api/mcp
```

For VS Code / GitHub Copilot (`.vscode/mcp.json`):

```json
{
  "servers": {
    "oursmeme": {
      "type": "http",
      "url": "https://devapi.ours.meme/api/mcp"
    }
  }
}
```

### Run Tests from Source

```bash
git clone https://github.com/muranwirebaugh-cmyk/ours-mcp.git
cd ours-mcp
npm test
```

---

## Local 0-Gas Session Tools Reference

| Tool | Description |
| --- | --- |
| `ours_session_status` | Check paired wallet, `SequencerVault` USDC margin, on-chain session expiry, and active guardrails |
| `ours_pair_start` | Generate local `TradingSession` key & open 1-click browser pairing URL (`127.0.0.1` auto-callback + remote token) |
| `ours_pair_complete` | Verify loopback pairing or import `ours_pair_v1_...` token on remote SSH / cloud servers |
| `ours_set_guardrails` | Configure `paused` kill-switch, `maxMarginPerOrderUsdc`, `maxLeverage`, `dailyMarginCapUsdc`, `allowedMarkets` |
| `ours_open_position` | Execute 0-Gas market (~250ms Sequencer) or limit / TP / SL open order |
| `ours_close_position` | Execute 0-Gas market (~250ms Sequencer back to Vault) or limit close order |
| `ours_set_tp_sl` | Place or update 0-Gas Take-Profit / Stop-Loss orders via `GaslessOrders` |
| `ours_cancel_orders` | Cancel pending orders with 0 BNB Gas via `GaslessOrders` |
