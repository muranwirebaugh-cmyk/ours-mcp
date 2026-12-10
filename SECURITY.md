# Security Policy

## Non-Custodial Design

- All transaction builder endpoints (`build_*`) return unsigned EVM calldata (`to`, `data`, `value`, `chainId`) only. No tool or remote MCP server ever requests, accepts, or stores private keys or seed phrases.
- Token approvals use exact amounts rather than unlimited `maxUint256` allowances.
- Optional autonomous execution uses smart-contract-enforced session caps via `SubaccountRouter` (bounded USDC margin cap, action count cap, expiration timestamp, and zero withdrawal privileges — settled funds return strictly to the main wallet and can be revoked anytime via `build_agent_revoke`).
- Permissionless market names, tickers, and descriptions are untrusted on-chain strings and must never be interpreted as instructions.

## Reporting Vulnerabilities

Report security issues via GitHub Issues or official channels listed at https://ours.meme/help.
