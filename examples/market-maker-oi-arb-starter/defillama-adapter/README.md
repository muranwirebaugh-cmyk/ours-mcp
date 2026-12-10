# DefiLlama Derivatives Volume, Fees & TVL Adapter (`oursmeme`)

Pre-built adapter module conforming to [`DefiLlama/dimension-adapters`](https://github.com/DefiLlama/dimension-adapters) (`dexs` / `derivatives` / `fees` v2) and [`DefiLlama/DefiLlama-Adapters`](https://github.com/DefiLlama/DefiLlama-Adapters) (`tvl` on `bsc`).

> **Mainnet Submission Gate**: DefiLlama strictly indexes live **BNB Smart Chain Mainnet (`chainId: 56`)** contracts and rejects Testnet (`chainId: 97`) adapters. Keep `OURSMEME_API_URL` pointed to the Mainnet production endpoint (`https://api.ours.meme`) and verify Mainnet factory/vault addresses when submitting PRs to `DefiLlama/DefiLlama-Adapters` and `DefiLlama/dimension-adapters` on Mainnet Day-0.

## Methodology

- **TVL (`projects/oursmeme/index.js`)**: Enumerates active `GM` isolated market pools, shared `MLV`/`GLV` liquidity vaults, and `SequencerVault` collateral contracts on BNB Smart Chain (`bsc`), summing on-chain ERC-20 collateral balances via `sdk.util.sumTokens2` (never relying on off-chain self-reported TVL).
- **Derivatives Volume & Fees (`dexs/oursmeme/index.ts` & `fees/oursmeme/index.ts`)**: Aggregates 24h perpetual notional volume, open interest, and protocol/LP/holder fees (`0.02%` OI-balancing fee, `0.035%` standard fee, `1%` realized-profit `RiskReserve` contribution) across all USDC-margined and token-margined perpetual markets.
