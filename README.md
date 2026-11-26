# OURS MCP Server (`ours-mcp`)

[![muranwirebaugh-cmyk/ours-mcp MCP server](https://glama.ai/mcp/servers/muranwirebaugh-cmyk/ours-mcp/badges/score.svg)](https://glama.ai/mcp/servers/muranwirebaugh-cmyk/ours-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![ARD 1.0](https://img.shields.io/badge/ARD_1.0-100%2F100-brightgreen)](https://ours.meme/.well-known/ai-catalog.json)

Official **Model Context Protocol (MCP)** server and zero-dependency stdio bridge for **[OURS (`ours.meme`)](https://ours.meme/en)** — an AI-native, isolated token-margined perpetual DEX on **BNB Smart Chain (BSC)** featuring `0%` open/close/stop-loss fees, pure **Pyth Network** `BTC / ETH / 24x7 Gold (XAU)` bid/ask execution, and isolated LP vaults for established BNB Chain meme communities.

- **English Portal**: [https://ours.meme/en](https://ours.meme/en) | **简体中文**: [https://ours.meme](https://ours.meme) | **日本語**: [https://ours.meme/ja](https://ours.meme/ja) | **한국어**: [https://ours.meme/ko](https://ours.meme/ko)
- **48-Tool Agent & MCP Specification**: [https://ours.meme/agent.md](https://ours.meme/agent.md)
- **OpenAPI 3.1 Schema**: `https://devapi.ours.meme/api/agent/openapi.json`
- **Official X**: [@OursPerp](https://x.com/OursPerp)

---

## Quick Start

### Option A — Remote Streamable HTTP (Zero Install)

Connect Claude Code, Cursor, Windsurf, or any Streamable-HTTP MCP client directly to the hosted endpoint:

```bash
claude mcp add --transport http oursmeme https://devapi.ours.meme/api/mcp
```

Or add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "oursmeme": {
      "url": "https://devapi.ours.meme/api/mcp"
    }
  }
}
```

### Option B — Local Stdio Bridge (Claude Desktop / Smithery / Glama)

For stdio-only MCP hosts (such as local Claude Desktop configs), run this zero-dependency Node.js (`>=18`) bridge:

```bash
git clone https://github.com/muranwirebaugh-cmyk/ours-mcp.git
cd ours-mcp
npm test
```

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "oursmeme": {
      "command": "node",
      "args": ["/absolute/path/to/ours-mcp/bin/ours-mcp.mjs"],
      "env": {
        "OURS_API_KEY": "optional_mpk_key_from_ours_meme_agent"
      }
    }
  }
}
```

---

## What the 48 MCP Tools Cover

1. **Market & Pure Pyth Quotes (`get_rules`, `list_markets`, `get_price`, `get_trending`)**: Query live Pyth `BTC`, `ETH`, and **24/7 Gold (`XAU`)** bid/ask quotes (`0` platform spread markup), funding skews, and 7-day realized LP / Coin-Days dividend APRs.
2. **Orderflow & Risk Telemetry (`get_market_positions`, `get_market_series`, `get_leaderboard`, `get_token_holders`)**: Inspect long/short open interest distribution, liquidation levels, and isolated BNB Chain meme vault depth.
3. **Non-Custodial Transaction Builders (`build_*`)**: Construct unsigned EVM transactions (`to / data / value / chainId`) for `0%`-entry/exit-fee perpetual orders, LP deposits, and market creation. **No tool ever requests or touches private keys.**
4. **Scoped On-Chain Agent Guardrails ([`ours.meme/agent`](https://ours.meme/en/agent))**: Authorize bounded session keys with hard `USDC` margin caps, order-count expiries, and smart-contract-enforced settlement strictly back to your main wallet.

---

## Multilingual Documentation

- **Protocol Academy (EN / 简 / 繁 / 日 / 한)**: [https://ours.meme/en/learn](https://ours.meme/en/learn)
- **Transparent On-Chain Fee Simulator**: [https://ours.meme/en/calculator](https://ours.meme/en/calculator)
