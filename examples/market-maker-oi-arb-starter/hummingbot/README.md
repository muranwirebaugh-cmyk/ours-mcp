# OURS (`ours.meme`) x Hummingbot — V2 Strategy & Native Connector Blueprint

Ready-to-run **Hummingbot V2 `ScriptStrategyBase`** implementation and **Hummingbot Governance Proposal (`HGP`)** specification for running **`0.02%` (`2 bps`) OI-balancing & hourly funding carry arbitrage** on **OURS (`ours.meme`)** paired with any Hummingbot CEX perpetual connector (`binance_perpetual`, `okx_perpetual`, `bybit_perpetual`, `hyperliquid_perpetual`).

## Included Files

| File | Purpose |
| --- | --- |
| [`oursmeme_oi_funding_arb_v2.py`](./oursmeme_oi_funding_arb_v2.py) | Drop-in Hummingbot `scripts/` strategy (`ScriptStrategyBase` + `BaseClientModel` config) **and** standalone CLI pre-flight scanner (`--standalone-check`) |
| [`HGP-oursmeme-perpetual-connector-spec.md`](./HGP-oursmeme-perpetual-connector-spec.md) | Engineering specification & HGP governance blueprint for the native `PerpetualDerivativePyBase` (`oursmeme_perpetual`) connector |

---

## 1. Test Standalone Pre-Flight Check (Zero Install)

Verify live connectivity, 11-feed Pyth OI-skew ranking, `0.02%` (`2 bps`) minority-side entry pricing, and unsigned `SubaccountRouter` calldata generation from any Python 3.10+ terminal:

```bash
python3 examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py \
  --standalone-check \
  --underlying ALL \
  --min-skew 5 \
  --collateral 100 \
  --leverage 5
```

---

## 2. Run Inside Hummingbot (`scripts/` Directory, Zero HGP Wait)

1. Copy [`oursmeme_oi_funding_arb_v2.py`](./oursmeme_oi_funding_arb_v2.py) into your Hummingbot `scripts/` directory:
   ```bash
   cp examples/market-maker-oi-arb-starter/hummingbot/oursmeme_oi_funding_arb_v2.py /path/to/hummingbot/scripts/
   ```
2. (Optional, for live execution when `dry_run: false`) Export your non-custodial `SubaccountRouter` hot session key (authorized via `build_agent_authorize` with hard `maxActions`, `days`, `usdcBudget`, and **zero withdrawal permissions**):
   ```bash
   export OURS_ACCOUNT_ADDRESS="0xYourColdTreasuryOrSafeAddress"
   export OURS_AGENT_ADDRESS="0xYourDelegatedHotSessionKey"
   export OURS_AGENT_PRIVATE_KEY="0x..."
   ```
3. Start the strategy inside the Hummingbot CLI:
   ```text
   >>> connect binance_perpetual
   >>> start --script oursmeme_oi_funding_arb_v2.py
   >>> status
   ```

By default, `dry_run` is `True`, so Hummingbot continuously scans OURS 11 Pyth feeds (`BTC`, `ETH`, `XAU`, `XAG`, `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`), compares net hourly funding carry against your connected CEX perpetual, builds deterministic `2-bps` calldata, and renders the live opportunity matrix in `status`.
