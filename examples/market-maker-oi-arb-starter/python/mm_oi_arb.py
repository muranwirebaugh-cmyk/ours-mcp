#!/usr/bin/env python3
"""
OURS (ours.meme) — Institutional Market-Maker & 2-bps OI-Balancing Arbitrage Starter (Python 3.10+)

Features:
- Scans all 11 Pyth Network perpetual feeds (BTC, ETH, XAU, XAG, BNB, SOL, XRP, DOGE, HYPE, TRX, PYTH)
- Identifies OI-skewed markets eligible for 0.02% (2 bps) minority-side entry + positive funding carry (0% profit haircut)
- Builds deterministic, non-custodial EVM calldata for:
  1) SubaccountRouter bounded hot-key session delegation (`build_agent_authorize`)
  2) 2-bps OI-balancing hedge orders (`build_open_position` / `build_close_position`)
  3) Zero-lockup GM / MLV LP vault liquidity provision (`build_deposit_lp`)
- Optional `web3.py` signing helper honoring `maxGasPriceWei` keeper ceilings.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import subprocess
from typing import Any


@dataclasses.dataclass(frozen=True)
class OiArbSignal:
    market_address: str
    symbol: str
    underlying: str
    pool_usdc: float
    oi_usd: float
    long_pct: float
    skew_pct: float
    minority_side: str
    cex_hedge_side: str
    entry_fee_bps: float
    net_hourly_carry_pct: float
    annualized_carry_pct: float


class OursMemeQuantClient:
    """Minimal, zero-custody REST client for OURS OpenAPI 3.1 agent tools."""

    def __init__(self, api_base_url: str = "https://devapi.ours.meme", timeout_sec: float = 15.0) -> None:
        self.api_base_url = api_base_url.rstrip("/")
        self.timeout_sec = timeout_sec

    def call_tool(self, tool_name: str, payload: dict[str, Any]) -> Any:
        clean_payload = {k: v for k, v in payload.items() if v is not None}
        url = f"{self.api_base_url}/api/agent/tools/{tool_name}"
        raw_json = self._post_json(url, clean_payload)
        body = json.loads(raw_json)
        if body.get("code") != 0:
            raise RuntimeError(f"OURS tool {tool_name} failed ({body.get('code')}): {body.get('msg')}")
        return body["data"]

    def _post_json(self, url: str, payload: dict[str, Any]) -> str:
        encoded = json.dumps(payload)
        try:
            import httpx  # type: ignore

            resp = httpx.post(url, content=encoded, headers={"Content-Type": "application/json"}, timeout=self.timeout_sec)
            resp.raise_for_status()
            return resp.text
        except ImportError:
            pass

        try:
            import urllib.request

            req = urllib.request.Request(
                url,
                data=encoded.encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                return resp.read().decode("utf-8")
        except Exception:
            # Fallback to system curl on environments where Python lacks linked OpenSSL
            proc = subprocess.run(
                ["curl", "-sS", "--max-time", str(int(self.timeout_sec)), "-X", "POST", url, "-H", "Content-Type: application/json", "-d", encoded],
                check=True,
                capture_output=True,
                text=True,
            )
            return proc.stdout

    def list_markets(self, under: str | None = None, coin_margined: bool = False, limit: int = 50) -> list[dict[str, Any]]:
        data = self.call_tool(
            "list_markets",
            {
                "under": under,
                "coinMargined": coin_margined,
                "sort": "vol24h",
                "order": "desc",
                "limit": limit,
                "officialOnly": False,
            },
        )
        return data.get("markets", [])

    def scan_oi_arb_opportunities(self, min_skew_pct: float = 5.0, min_pool_usdc: float = 10000.0) -> list[OiArbSignal]:
        signals: list[OiArbSignal] = []
        for m in self.list_markets(limit=50):
            pool = float(m.get("pool") or 0.0)
            oi = float(m.get("oi") or 0.0)
            long_pct = float(m.get("longPct") or 50.0)
            skew = abs(long_pct - 50.0)
            if pool < min_pool_usdc or oi <= 0 or skew < min_skew_pct:
                continue

            minority_side = "long" if long_pct < 50.0 else "short"
            cex_hedge_side = "short" if minority_side == "long" else "long"
            funding_hourly = float(m.get("fundingHourly") or 0.0)
            raw_funding = funding_hourly if minority_side == "short" else -funding_hourly
            borrow_cost = float(m.get("borrowHourlyShort" if minority_side == "short" else "borrowHourlyLong") or 0.0)
            net_hourly = raw_funding - borrow_cost

            signals.append(
                OiArbSignal(
                    market_address=str(m["address"]),
                    symbol=str(m["sym"]),
                    underlying=str(m["under"]),
                    pool_usdc=pool,
                    oi_usd=oi,
                    long_pct=long_pct,
                    skew_pct=skew,
                    minority_side=minority_side,
                    cex_hedge_side=cex_hedge_side,
                    entry_fee_bps=2.0,
                    net_hourly_carry_pct=net_hourly,
                    annualized_carry_pct=net_hourly * 24.0 * 365.0,
                )
            )
        signals.sort(key=lambda s: (s.net_hourly_carry_pct, s.skew_pct), reverse=True)
        return signals

    def get_price(self, market: str) -> dict[str, Any]:
        return self.call_tool("get_price", {"market": market})

    def build_subaccount_auth(
        self,
        account: str,
        agent: str,
        max_actions: int = 500,
        days: int = 7,
        usdc_budget: float = 25000.0,
        gas_budget_bnb: float = 0.05,
    ) -> dict[str, Any]:
        return self.call_tool(
            "build_agent_authorize",
            {
                "account": account,
                "agent": agent,
                "maxActions": max_actions,
                "days": days,
                "usdcBudget": usdc_budget,
                "gasBudgetBnb": gas_budget_bnb,
                "topUpPerActionBnb": 0.003,
                "seedAgentBnb": 0.01,
            },
        )

    def build_open_position(
        self,
        account: str,
        market: str,
        side: str,
        collateral_usdc: float,
        leverage: float,
        slippage_pct: float = 0.3,
        agent: str | None = None,
    ) -> dict[str, Any]:
        return self.call_tool(
            "build_open_position",
            {
                "account": account,
                "market": market,
                "side": side,
                "collateralUsdc": collateral_usdc,
                "leverage": leverage,
                "slippagePct": slippage_pct,
                "agent": agent,
            },
        )

    def build_deposit_lp(self, account: str, market: str, usdc: float) -> dict[str, Any]:
        return self.call_tool("build_deposit_lp", {"account": account, "market": market, "usdc": usdc})


def execute_steps_web3(rpc_url: str, private_key: str, steps: list[dict[str, Any]]) -> list[str]:
    """Optional on-chain broadcaster using web3.py while respecting keeper maxGasPriceWei."""
    from web3 import Web3  # type: ignore

    w3 = Web3(Web3.HTTPProvider(rpc_url))
    acct = w3.eth.account.from_key(private_key)
    hashes: list[str] = []
    nonce = w3.eth.get_transaction_count(acct.address)

    for idx, step in enumerate(steps):
        gas_price = w3.eth.gas_price
        if step.get("maxGasPriceWei"):
            gas_price = min(gas_price, int(step["maxGasPriceWei"]))

        tx: dict[str, Any] = {
            "chainId": int(step["chainId"]),
            "from": acct.address,
            "to": Web3.to_checksum_address(step["to"]),
            "data": step["data"],
            "value": int(step.get("value") or "0"),
            "nonce": nonce + idx,
            "gasPrice": gas_price,
        }
        tx["gas"] = int(w3.eth.estimate_gas(tx) * 12 // 10)
        signed = acct.sign_transaction(tx)
        tx_hash = w3.eth.send_raw_transaction(signed.raw_transaction)
        hashes.append(tx_hash.hex())
    return hashes


def main() -> None:
    parser = argparse.ArgumentParser(description="OURS 2-bps OI-Balancing Market-Maker Starter")
    parser.add_argument("--api-url", default=os.environ.get("OURSMEME_API_URL", "https://devapi.ours.meme"))
    parser.add_argument("--account", default=os.environ.get("ACCOUNT_ADDRESS", "0x1111111111111111111111111111111111111111"))
    parser.add_argument("--agent", default=os.environ.get("AGENT_ADDRESS"))
    parser.add_argument("--min-skew", type=float, default=5.0)
    parser.add_argument("--min-pool", type=float, default=10000.0)
    parser.add_argument("--collateral", type=float, default=100.0)
    parser.add_argument("--leverage", type=float, default=5.0)
    args = parser.parse_args()

    client = OursMemeQuantClient(api_base_url=args.api_url)
    signals = client.scan_oi_arb_opportunities(min_skew_pct=args.min_skew, min_pool_usdc=args.min_pool)
    print(f"[OURS Python Quant] Found {len(signals)} OI-imbalanced market(s) (|longPct - 50%| >= {args.min_skew}%, pool >= ${args.min_pool:,.0f}):")
    for sig in signals[:5]:
        print(
            f"  - {sig.symbol:<8} ({sig.underlying:<4}) | Pool: ${sig.pool_usdc:>10,.0f} | Long OI: {sig.long_pct:5.1f}% | "
            f"OURS: {sig.minority_side.upper():<5} @ 2 bps + CEX Hedge: {sig.cex_hedge_side.upper():<5} | "
            f"Net Carry: {sig.net_hourly_carry_pct:+.4f}%/hr"
        )

    if not signals:
        return

    top = signals[0]
    quote = client.get_price(top.market_address)
    print(f"\n[Pyth Live Quote] {top.symbol}: {json.dumps(quote)}")

    active_agent: str | None = None
    if args.agent:
        try:
            access = client.call_tool("get_agent_access", {"account": args.account, "agent": args.agent})
        except RuntimeError:
            access = {"authorized": False}
        if access.get("authorized") or access.get("active"):
            active_agent = args.agent
        else:
            auth_plan = client.build_subaccount_auth(account=args.account, agent=args.agent)
            print(f"\n[SubaccountRouter] Built {len(auth_plan['steps'])} authorization step(s) for hot key {args.agent}.")

    max_safe_collateral = max(10.0, float(int((top.pool_usdc * 0.1) / args.leverage)))
    sized_collateral = min(args.collateral, max_safe_collateral)

    plan = client.build_open_position(
        account=args.account,
        market=top.market_address,
        side=top.minority_side,
        collateral_usdc=sized_collateral,
        leverage=args.leverage,
        agent=active_agent,
    )
    print(f"\n[Unsigned Calldata] Built {len(plan['steps'])} step(s) for 2-bps {top.minority_side.upper()} entry:")
    for step in plan["steps"]:
        print(
            f"  Step {step['step']} [chainId={step['chainId']}]: to={step['to']} "
            f"value={step['value']} maxGasPriceWei={step.get('maxGasPriceWei', 'auto')}"
        )


if __name__ == "__main__":
    main()
