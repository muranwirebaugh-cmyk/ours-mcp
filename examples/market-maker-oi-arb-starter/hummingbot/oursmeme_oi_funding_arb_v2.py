#!/usr/bin/env python3
"""
OURS (ours.meme) x Hummingbot V2 — 2-bps OI-Balancing & Funding Basis Arbitrage Strategy

Drop this file into your Hummingbot `scripts/` folder and run:
    start --script oursmeme_oi_funding_arb_v2.py

Or verify live against the OURS OpenAPI 3.1 endpoint from any terminal (no Hummingbot install needed):
    python3 oursmeme_oi_funding_arb_v2.py --standalone-check

Architecture:
- Scans OURS perpetual markets across 11 real-time Pyth Network feeds on BNB Smart Chain:
  BTC, ETH, XAU, XAG, BNB, SOL, XRP, DOGE, HYPE, TRX, PYTH
- Targets directional OI skew (`|longPct - 50%| >= min_oi_skew_pct`) where opening on the
  minority OI side qualifies for the 0.02% (2 bps) OI-balancing fee (vs 0.035% standard fee)
  with 0% profit haircut and positive net hourly funding carry.
- Pairs the OURS 2-bps minority-side position (via bounded non-custodial `SubaccountRouter`
  session key) with an automatic delta-neutral hedge leg on any Hummingbot perpetual connector
  (e.g., `binance_perpetual`, `okx_perpetual`, `bybit_perpetual`, `hyperliquid_perpetual`).
"""

from __future__ import annotations

import argparse
import dataclasses
from decimal import Decimal
import json
import logging
import os
import subprocess
import time
from typing import Any

# Native Hummingbot imports with standalone pre-flight fallback so desks can test
# connectivity and calldata generation outside the Hummingbot container.
try:
    from pydantic import Field  # type: ignore
    from hummingbot.client.config.config_data_types import BaseClientModel  # type: ignore
    from hummingbot.connector.connector_base import ConnectorBase  # type: ignore
    from hummingbot.core.data_type.common import (  # type: ignore
        OrderType,
        PositionAction,
        PositionMode,
        TradeType,
    )
    from hummingbot.strategy.script_strategy_base import ScriptStrategyBase  # type: ignore

    HUMMINGBOT_RUNTIME = True
except ImportError:
    HUMMINGBOT_RUNTIME = False

    def Field(default: Any = None, **_kwargs: Any) -> Any:  # type: ignore
        return default

    class BaseClientModel:  # type: ignore
        def __init__(self, **kwargs: Any) -> None:
            for k, v in kwargs.items():
                setattr(self, k, v)

    class ConnectorBase:  # type: ignore
        pass

    class OrderType:  # type: ignore
        MARKET = "MARKET"
        LIMIT = "LIMIT"

    class PositionAction:  # type: ignore
        OPEN = "OPEN"
        CLOSE = "CLOSE"

    class PositionMode:  # type: ignore
        ONEWAY = "ONEWAY"
        HEDGE = "HEDGE"

    class TradeType:  # type: ignore
        BUY = "BUY"
        SELL = "SELL"

    class ScriptStrategyBase:  # type: ignore
        markets: dict[str, set[str]] = {}

        def __init__(self, connectors: dict[str, Any], config: Any = None) -> None:
            self.connectors = connectors
            self.config = config
            self._logger = logging.getLogger("OursMemeOiFundingArbStrategy")

        def logger(self) -> logging.Logger:
            return self._logger

        @property
        def current_timestamp(self) -> float:
            return time.time()

        def buy(self, **_kwargs: Any) -> str:
            return "standalone-dry-run-buy"

        def sell(self, **_kwargs: Any) -> str:
            return "standalone-dry-run-sell"


SUPPORTED_PYTH_FEEDS = (
    "BTC",
    "ETH",
    "XAU",
    "XAG",
    "BNB",
    "SOL",
    "XRP",
    "DOGE",
    "HYPE",
    "TRX",
    "PYTH",
)


@dataclasses.dataclass(frozen=True)
class OursOiSignal:
    market_address: str
    symbol: str
    underlying: str
    pool_usdc: float
    oi_usd: float
    long_pct: float
    skew_pct: float
    ours_side: str
    cex_hedge_side: str
    entry_fee_bps: float
    net_hourly_carry_pct: float
    annualized_carry_pct: float


class OursOpenApiClient:
    """Zero-custody REST client for OURS OpenAPI 3.1 agent tools."""

    def __init__(self, api_base_url: str = "https://devapi.ours.meme", timeout_sec: float = 12.0) -> None:
        self.api_base_url = api_base_url.rstrip("/")
        self.timeout_sec = timeout_sec

    def call_tool(self, tool_name: str, payload: dict[str, Any]) -> Any:
        clean = {k: v for k, v in payload.items() if v is not None}
        url = f"{self.api_base_url}/api/agent/tools/{tool_name}"
        raw = self._post_json(url, clean)
        body = json.loads(raw)
        if body.get("code") != 0:
            raise RuntimeError(f"OURS tool {tool_name} error ({body.get('code')}): {body.get('msg')}")
        return body["data"]

    def _post_json(self, url: str, payload: dict[str, Any]) -> str:
        encoded = json.dumps(payload)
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
            proc = subprocess.run(
                [
                    "curl",
                    "-sS",
                    "--max-time",
                    str(int(self.timeout_sec)),
                    "-X",
                    "POST",
                    url,
                    "-H",
                    "Content-Type: application/json",
                    "-d",
                    encoded,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            return proc.stdout

    def list_markets(self, under: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        data = self.call_tool(
            "list_markets",
            {
                "under": under,
                "coinMargined": False,
                "sort": "vol24h",
                "order": "desc",
                "limit": limit,
                "officialOnly": False,
            },
        )
        return data.get("markets", [])

    def get_price(self, market_address: str) -> dict[str, Any]:
        return self.call_tool("get_price", {"market": market_address})

    def scan_signals(
        self,
        underlying: str | None = None,
        min_skew_pct: float = 5.0,
        min_pool_usdc: float = 10000.0,
    ) -> list[OursOiSignal]:
        out: list[OursOiSignal] = []
        for m in self.list_markets(under=underlying, limit=50):
            pool = float(m.get("pool") or 0.0)
            oi = float(m.get("oi") or 0.0)
            long_pct = float(m.get("longPct") or 50.0)
            skew = abs(long_pct - 50.0)
            if pool < min_pool_usdc or oi <= 0 or skew < min_skew_pct:
                continue

            ours_side = "long" if long_pct < 50.0 else "short"
            cex_side = "short" if ours_side == "long" else "long"
            funding_hourly = float(m.get("fundingHourly") or 0.0)
            signed_funding = funding_hourly if ours_side == "short" else -funding_hourly
            borrow_hourly = float(
                m.get("borrowHourlyShort" if ours_side == "short" else "borrowHourlyLong") or 0.0
            )
            net_hourly = signed_funding - borrow_hourly

            out.append(
                OursOiSignal(
                    market_address=str(m["address"]),
                    symbol=str(m["sym"]),
                    underlying=str(m["under"]),
                    pool_usdc=pool,
                    oi_usd=oi,
                    long_pct=long_pct,
                    skew_pct=skew,
                    ours_side=ours_side,
                    cex_hedge_side=cex_side,
                    entry_fee_bps=2.0,
                    net_hourly_carry_pct=net_hourly,
                    annualized_carry_pct=net_hourly * 24.0 * 365.0,
                )
            )
        out.sort(key=lambda s: (s.net_hourly_carry_pct, s.skew_pct), reverse=True)
        return out

    def build_open_position(
        self,
        account: str,
        market_address: str,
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
                "market": market_address,
                "side": side,
                "collateralUsdc": collateral_usdc,
                "leverage": leverage,
                "slippagePct": slippage_pct,
                "agent": agent,
            },
        )


def broadcast_ours_steps_web3(rpc_url: str, hot_private_key: str, steps: list[dict[str, Any]]) -> list[str]:
    """Broadcasts SubaccountRouter calldata via web3.py while honoring maxGasPriceWei."""
    from web3 import Web3  # type: ignore

    w3 = Web3(Web3.HTTPProvider(rpc_url))
    acct = w3.eth.account.from_key(hot_private_key)
    nonce = w3.eth.get_transaction_count(acct.address)
    tx_hashes: list[str] = []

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
        tx_hashes.append(tx_hash.hex())
    return tx_hashes


class OursMemeOiArbConfig(BaseClientModel):
    script_file_name: str = Field(default=os.path.basename(__file__))
    cex_connector: str = Field(
        default="binance_perpetual",
        description="Hummingbot perpetual connector used for the delta-neutral hedge leg",
    )
    cex_trading_pair: str = Field(
        default="BTC-USDT",
        description="Trading pair on the Hummingbot CEX perpetual connector",
    )
    underlying: str = Field(
        default="BTC",
        description="OURS Pyth underlying feed (BTC, ETH, XAU, XAG, BNB, SOL, XRP, DOGE, HYPE, TRX, PYTH) or ALL",
    )
    collateral_usdc: Decimal = Field(
        default=Decimal("100"),
        description="USDC collateral per OURS 2-bps OI-balancing entry",
    )
    leverage: int = Field(default=5, description="Target leverage on both legs")
    min_oi_skew_pct: Decimal = Field(
        default=Decimal("5.0"),
        description="Minimum |longPct - 50%| skew required to enter at 0.02% (2 bps)",
    )
    min_net_hourly_carry_pct: Decimal = Field(
        default=Decimal("-0.05"),
        description="Minimum net hourly carry (%) on OURS minority side after borrow fees",
    )
    min_pool_usdc: Decimal = Field(
        default=Decimal("10000"),
        description="Minimum OURS GM/MLV pool depth in USDC",
    )
    cex_taker_fee_bps: Decimal = Field(
        default=Decimal("4.0"),
        description="Estimated taker fee (bps) on the CEX hedge leg",
    )
    rebalance_interval_sec: int = Field(
        default=60,
        description="Polling & signal evaluation interval in seconds",
    )
    ours_api_url: str = Field(
        default=os.environ.get("OURSMEME_API_URL", "https://devapi.ours.meme"),
        description="OURS OpenAPI 3.1 base URL (Testnet sandbox: https://devapi.ours.meme)",
    )
    bsc_rpc_url: str = Field(
        default=os.environ.get("BSC_RPC_URL", "https://data-seed-prebsc-1-s1.binance.org:8545"),
        description="BNB Smart Chain JSON-RPC URL matching OURS chainId",
    )
    ours_account_address: str = Field(
        default=os.environ.get("OURS_ACCOUNT_ADDRESS", "0x1111111111111111111111111111111111111111"),
        description="Master cold/MPC wallet address owning settled PnL",
    )
    ours_agent_address: str = Field(
        default=os.environ.get("OURS_AGENT_ADDRESS", ""),
        description="Optional SubaccountRouter bounded hot session key address",
    )
    dry_run: bool = Field(
        default=True,
        description="If True, builds and logs unsigned 2-bps OURS calldata without broadcasting",
    )


class OursMemeOiFundingArbStrategy(ScriptStrategyBase):
    """
    Hummingbot V2 ScriptStrategyBase pairing OURS 0.02% (2 bps) minority-side OI rebalancing
    with an external Hummingbot CEX perpetual delta hedge.
    """

    markets = {"binance_perpetual": {"BTC-USDT"}}

    @classmethod
    def init_markets(cls, config: OursMemeOiArbConfig) -> None:
        cls.markets = {config.cex_connector: {config.cex_trading_pair}}

    def __init__(
        self,
        connectors: dict[str, ConnectorBase],
        config: OursMemeOiArbConfig | None = None,
    ) -> None:
        super().__init__(connectors)
        self.cfg = config or OursMemeOiArbConfig()
        self.ours = OursOpenApiClient(api_base_url=self.cfg.ours_api_url)
        self._last_scan_ts: float = 0.0
        self._has_open_arb: bool = False
        self._latest_signals: list[OursOiSignal] = []
        self._last_quote_price: float | None = None
        self._last_plan_summary: str = "No calldata built yet"

    def on_start(self) -> None:
        connector = self.connectors.get(self.cfg.cex_connector)
        if connector is not None and hasattr(connector, "set_leverage"):
            try:
                connector.set_leverage(self.cfg.cex_trading_pair, int(self.cfg.leverage))
                if hasattr(connector, "set_position_mode"):
                    connector.set_position_mode(PositionMode.ONEWAY)
            except Exception as exc:
                self.logger().warning(f"Could not pre-configure CEX leverage: {exc}")

    def on_tick(self) -> None:
        now = self.current_timestamp
        if now - self._last_scan_ts < float(self.cfg.rebalance_interval_sec):
            return
        self._last_scan_ts = now

        try:
            self.evaluate_and_execute()
        except Exception as exc:
            self.logger().error(f"[OURS 2-bps OI Arb] Tick evaluation error: {exc}")

    def _get_cex_mid_and_hourly_funding(self) -> tuple[float | None, float]:
        connector = self.connectors.get(self.cfg.cex_connector)
        if connector is None:
            return None, 0.0
        mid_price: float | None = None
        hourly_funding_pct = 0.0
        try:
            raw_mid = connector.get_mid_price(self.cfg.cex_trading_pair)
            if raw_mid is not None and float(raw_mid) > 0:
                mid_price = float(raw_mid)
        except Exception:
            pass
        try:
            if hasattr(connector, "get_funding_info"):
                f_info = connector.get_funding_info(self.cfg.cex_trading_pair)
                if f_info is not None and getattr(f_info, "rate", None) is not None:
                    # Standard CEX perp funding settles every 8h; normalize to 1h %
                    hourly_funding_pct = (float(f_info.rate) * 100.0) / 8.0
        except Exception:
            pass
        return mid_price, hourly_funding_pct

    def evaluate_and_execute(self) -> dict[str, Any]:
        under_filter = None if self.cfg.underlying.upper() == "ALL" else self.cfg.underlying.upper()
        signals = self.ours.scan_signals(
            underlying=under_filter,
            min_skew_pct=float(self.cfg.min_oi_skew_pct),
            min_pool_usdc=float(self.cfg.min_pool_usdc),
        )
        self._latest_signals = signals
        if not signals:
            self._last_plan_summary = "No markets currently exceed min_oi_skew_pct"
            return {"signals": 0}

        top = signals[0]
        target_cex_pair = (
            f"{top.underlying.upper()}-USDT"
            if self.cfg.underlying.upper() == "ALL"
            else self.cfg.cex_trading_pair
        )
        quote = self.ours.get_price(top.market_address)
        ours_price = float(quote.get("price") or quote.get("markPrice") or 0.0)
        self._last_quote_price = ours_price

        cex_mid, cex_hourly_funding_pct = self._get_cex_mid_and_hourly_funding()
        cex_signed_carry = (
            cex_hourly_funding_pct if top.cex_hedge_side == "short" else -cex_hourly_funding_pct
        )
        combined_hourly_carry_pct = top.net_hourly_carry_pct + cex_signed_carry
        roundtrip_entry_cost_bps = top.entry_fee_bps + float(self.cfg.cex_taker_fee_bps)

        if top.net_hourly_carry_pct < float(self.cfg.min_net_hourly_carry_pct):
            self._last_plan_summary = (
                f"Top market {top.symbol} carry {top.net_hourly_carry_pct:+.4f}%/hr below threshold"
            )
            return {"signals": len(signals), "top": dataclasses.asdict(top), "executed": False}

        max_safe_collateral = max(10.0, float(int((top.pool_usdc * 0.10) / float(self.cfg.leverage))))
        sized_collateral = min(float(self.cfg.collateral_usdc), max_safe_collateral)
        active_agent = self.cfg.ours_agent_address.strip() or None
        if active_agent:
            try:
                access = self.ours.call_tool(
                    "get_agent_access",
                    {"account": self.cfg.ours_account_address, "agent": active_agent},
                )
                if not (access.get("authorized") or access.get("active")):
                    active_agent = None
            except RuntimeError:
                active_agent = None

        plan = self.ours.build_open_position(
            account=self.cfg.ours_account_address,
            market_address=top.market_address,
            side=top.ours_side,
            collateral_usdc=sized_collateral,
            leverage=float(self.cfg.leverage),
            agent=active_agent,
        )
        steps = plan.get("steps", [])
        self._last_plan_summary = (
            f"{top.symbol} ({top.underlying}) | OURS {top.ours_side.upper()} @ 2 bps "
            f"(${sized_collateral:.0f} x {self.cfg.leverage}x, {len(steps)} tx step(s)) "
            f"+ {self.cfg.cex_connector} {target_cex_pair} {top.cex_hedge_side.upper()} | "
            f"Combined Carry: {combined_hourly_carry_pct:+.4f}%/hr | "
            f"Combined Entry Cost: {roundtrip_entry_cost_bps:.1f} bps"
        )

        if self.cfg.dry_run or self._has_open_arb:
            self.logger().info(f"[DRY-RUN / MONITOR] {self._last_plan_summary}")
            return {
                "signals": len(signals),
                "top": dataclasses.asdict(top),
                "ours_price": ours_price,
                "cex_mid": cex_mid,
                "plan_steps": steps,
                "executed": False,
            }

        hot_pk = os.environ.get("OURS_AGENT_PRIVATE_KEY", "").strip()
        if not hot_pk:
            self.logger().warning("OURS_AGENT_PRIVATE_KEY not set; skipping live broadcast.")
            return {"signals": len(signals), "plan_steps": steps, "executed": False}

        # 1) Broadcast OURS 2-bps minority-side leg via bounded SubaccountRouter key
        tx_hashes = broadcast_ours_steps_web3(self.cfg.bsc_rpc_url, hot_pk, steps)
        self.logger().info(f"Broadcasted OURS 2-bps {top.ours_side} leg: {tx_hashes}")

        # 2) Submit matching delta-neutral market hedge on Hummingbot CEX connector
        ref_price = cex_mid or ours_price
        if ref_price > 0 and top.underlying.upper() == self.cfg.cex_trading_pair.split("-")[0].upper():
            notional_usd = Decimal(str(sized_collateral)) * Decimal(str(self.cfg.leverage))
            base_amount = notional_usd / Decimal(str(ref_price))
            if top.cex_hedge_side == "long":
                self.buy(
                    connector_name=self.cfg.cex_connector,
                    trading_pair=self.cfg.cex_trading_pair,
                    amount=base_amount,
                    order_type=OrderType.MARKET,
                    position_action=PositionAction.OPEN,
                )
            else:
                self.sell(
                    connector_name=self.cfg.cex_connector,
                    trading_pair=self.cfg.cex_trading_pair,
                    amount=base_amount,
                    order_type=OrderType.MARKET,
                    position_action=PositionAction.OPEN,
                )
            self._has_open_arb = True

        return {
            "signals": len(signals),
            "top": dataclasses.asdict(top),
            "tx_hashes": tx_hashes,
            "executed": True,
        }

    def format_status(self) -> str:
        lines = [
            "==========================================================================",
            "  OURS (ours.meme) x Hummingbot — 2-bps OI-Balancing Basis Arbitrage",
            f"  API: {self.cfg.ours_api_url} | Mode: {'DRY-RUN' if self.cfg.dry_run else 'LIVE'}",
            f"  CEX Hedge Connector: {self.cfg.cex_connector} ({self.cfg.cex_trading_pair})",
            "==========================================================================",
            f"  Latest Plan: {self._last_plan_summary}",
            "",
            "  Top OI-Imbalanced OURS Markets (0.02% [2 bps] Minority Entry | 0% Haircut):",
            "  Symbol     Feed   Pool USDC     Long OI   OURS Leg        CEX Hedge   Net Carry/hr",
            "  ---------- ------ ------------- --------- --------------- ----------- ------------",
        ]
        if not self._latest_signals:
            lines.append("  (No markets scanned yet or none above min_oi_skew_pct)")
        else:
            for sig in self._latest_signals[:6]:
                lines.append(
                    f"  {sig.symbol:<10} {sig.underlying:<6} "
                    f"${sig.pool_usdc:>11,.0f} {sig.long_pct:>8.1f}% "
                    f"{sig.ours_side.upper():<5} @ 2 bps   "
                    f"{sig.cex_hedge_side.upper():<11} "
                    f"{sig.net_hourly_carry_pct:+.4f}%/hr"
                )
        return "\n".join(lines)


def _run_standalone_check() -> None:
    parser = argparse.ArgumentParser(
        description="OURS x Hummingbot V2 2-bps OI-Balancing Strategy Pre-Flight Check"
    )
    parser.add_argument("--standalone-check", action="store_true", help="Run live OpenAPI pre-flight check")
    parser.add_argument(
        "--api-url",
        default=os.environ.get("OURSMEME_API_URL", "https://devapi.ours.meme"),
        help="OURS OpenAPI 3.1 base URL",
    )
    parser.add_argument("--underlying", default="ALL", help="Pyth feed filter (e.g., BTC, ETH, XAU, or ALL)")
    parser.add_argument("--min-skew", type=float, default=5.0, help="Minimum |longPct - 50%%| OI skew")
    parser.add_argument("--min-pool", type=float, default=10000.0, help="Minimum pool depth in USDC")
    parser.add_argument("--collateral", type=float, default=100.0, help="Collateral in USDC")
    parser.add_argument("--leverage", type=int, default=5, help="Target leverage")
    args = parser.parse_args()

    cfg = OursMemeOiArbConfig(
        ours_api_url=args.api_url,
        underlying=args.underlying,
        min_oi_skew_pct=Decimal(str(args.min_skew)),
        min_pool_usdc=Decimal(str(args.min_pool)),
        collateral_usdc=Decimal(str(args.collateral)),
        leverage=args.leverage,
        dry_run=True,
    )
    strategy = OursMemeOiFundingArbStrategy(connectors={}, config=cfg)
    result = strategy.evaluate_and_execute()
    print(strategy.format_status())
    steps = result.get("plan_steps") or []
    if steps:
        print("\n  Unsigned Non-Custodial Calldata Preview:")
        for step in steps:
            print(
                f"    Step {step['step']} [chainId={step['chainId']}]: "
                f"to={step['to']} value={step['value']} "
                f"maxGasPriceWei={step.get('maxGasPriceWei', 'auto')}"
            )


if __name__ == "__main__":
    _run_standalone_check()
