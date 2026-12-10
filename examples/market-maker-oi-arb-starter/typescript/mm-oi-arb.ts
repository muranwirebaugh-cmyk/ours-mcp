/**
 * OURS (ours.meme) — Institutional Market-Maker & 2-bps OI-Balancing Arbitrage Starter (TypeScript)
 *
 * Capabilities:
 * 1. Scans active perpetual markets across all 11 Pyth Network feeds
 *    (BTC, ETH, XAU, XAG, BNB, SOL, XRP, DOGE, HYPE, TRX, PYTH).
 * 2. Ranks OI-imbalanced markets where entering the minority side pays only 0.02% (2 bps)
 *    instead of 0.035% (3.5 bps) and captures positive hourly funding carry (0% profit haircut).
 * 3. Builds deterministic, non-custodial unsigned EVM transaction steps (`to`, `data`, `value`, `maxGasPriceWei`)
 *    for SubaccountRouter session delegation, 2-bps OI-balancing entry, and 0-lockup GM/MLV LP deposits.
 */

export interface OursMarket {
  id: string;
  slug: string;
  sym: string;
  name: string;
  under: string;
  official: boolean;
  pool: number;
  oi: number;
  longPct: number;
  fundingHourly: number;
  borrowHourlyLong: number;
  borrowHourlyShort: number;
  maxLev: number;
  address: string;
}

export interface UnsignedTxStep {
  step: number;
  description: string;
  chainId: number;
  from: string;
  to: `0x${string}`;
  data: `0x${string}`;
  value: string;
  maxGasPriceWei?: string;
}

export interface TxPlanResponse {
  summary: string;
  signer?: string;
  estimatedPrice?: number;
  acceptablePrice?: number;
  bid?: number;
  ask?: number;
  executionFeeNative?: number;
  steps: UnsignedTxStep[];
}

export interface OiArbOpportunity {
  marketAddress: string;
  symbol: string;
  underlying: string;
  poolUsdc: number;
  openInterestUsd: number;
  longPct: number;
  skewFromNeutralPct: number;
  minoritySide: 'long' | 'short';
  cexHedgeSide: 'short' | 'long';
  entryFeeBps: number;
  netHourlyCarryPct: number;
  annualizedCarryPct: number;
}

const API_BASE = (process.env.OURSMEME_API_URL ?? 'https://devapi.ours.meme').replace(/\/+$/, '');
const ACCOUNT_ADDRESS =
  process.env.ACCOUNT_ADDRESS ?? '0x1111111111111111111111111111111111111111';
const AGENT_ADDRESS = process.env.AGENT_ADDRESS;
const MIN_SKEW_PCT = Number(process.env.MIN_SKEW_PCT ?? '5');
const MIN_POOL_USDC = Number(process.env.MIN_POOL_USDC ?? '10000');
const COLLATERAL_USDC = Number(process.env.COLLATERAL_USDC ?? '100');
const LEVERAGE = Number(process.env.LEVERAGE ?? '5');
const LP_DEPOSIT_USDC = Number(process.env.LP_DEPOSIT_USDC ?? '500');

export async function callOursTool<T>(
  toolName: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const clean = Object.fromEntries(
    Object.entries(payload).filter(([_, v]) => v !== undefined),
  );
  const res = await fetch(`${API_BASE}/api/agent/tools/${toolName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(clean),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${toolName}: ${await res.text()}`);
  }

  const body = (await res.json()) as { code: number; msg?: string; data: T };
  if (body.code !== 0) {
    throw new Error(`Tool ${toolName} error (${body.code}): ${body.msg ?? 'unknown'}`);
  }
  return body.data;
}

/**
 * Evaluates OI skew and net hourly funding carry for a market.
 * Convention: positive `fundingHourly` means longs pay shorts; negative means shorts pay longs.
 */
export function evaluateOiArb(market: OursMarket): OiArbOpportunity | null {
  const skew = Math.abs(market.longPct - 50);
  if (skew === 0) return null;

  const minoritySide: 'long' | 'short' = market.longPct < 50 ? 'long' : 'short';
  const cexHedgeSide: 'short' | 'long' = minoritySide === 'long' ? 'short' : 'long';

  // Funding received by minority side minus hourly borrow rate (% per hour)
  const rawFundingReceivedPct =
    minoritySide === 'short' ? market.fundingHourly : -market.fundingHourly;
  const borrowCostPct =
    minoritySide === 'short' ? market.borrowHourlyShort : market.borrowHourlyLong;
  const netHourlyCarryPct = rawFundingReceivedPct - borrowCostPct;

  return {
    marketAddress: market.address,
    symbol: market.sym,
    underlying: market.under,
    poolUsdc: market.pool,
    openInterestUsd: market.oi,
    longPct: market.longPct,
    skewFromNeutralPct: skew,
    minoritySide,
    cexHedgeSide,
    entryFeeBps: 2, // 0.02% OI-balancing fee on minority open
    netHourlyCarryPct,
    annualizedCarryPct: netHourlyCarryPct * 24 * 365,
  };
}

async function main(): Promise<void> {
  console.log(`[OURS Quant Desk] Scanning Pyth perpetual markets via ${API_BASE}...`);

  const { markets } = await callOursTool<{ total: number; markets: OursMarket[] }>(
    'list_markets',
    {
      coinMargined: false,
      sort: 'vol24h',
      order: 'desc',
      limit: 50,
      officialOnly: false,
    },
  );

  const opportunities = markets
    .filter((m) => m.pool >= MIN_POOL_USDC && m.oi > 0)
    .map(evaluateOiArb)
    .filter((op): op is OiArbOpportunity => op !== null && op.skewFromNeutralPct >= MIN_SKEW_PCT)
    .sort((a, b) => b.netHourlyCarryPct - a.netHourlyCarryPct || b.skewFromNeutralPct - a.skewFromNeutralPct);

  console.log(
    `Found ${opportunities.length} OI-imbalanced market(s) with |longPct - 50%| >= ${MIN_SKEW_PCT}%:\n`,
  );

  for (const op of opportunities.slice(0, 5)) {
    console.log(
      `  • ${op.symbol.padEnd(8)} (${op.underlying.padEnd(4)}) | Long OI: ${op.longPct.toFixed(1).padStart(5)}% | ` +
        `OURS Leg: ${op.minoritySide.toUpperCase().padEnd(5)} @ ${op.entryFeeBps} bps + CEX Hedge: ${op.cexHedgeSide.toUpperCase().padEnd(5)} | ` +
        `Net Carry: ${op.netHourlyCarryPct >= 0 ? '+' : ''}${op.netHourlyCarryPct.toFixed(4)}%/hr`,
    );
  }

  const top = opportunities[0];
  if (!top) {
    console.log('No markets currently exceed MIN_SKEW_PCT. Lower MIN_SKEW_PCT=1 to inspect near-neutral markets.');
    return;
  }

  console.log(`\n[Quote Check] Fetching live Pyth bid/ask for top target ${top.symbol} (${top.marketAddress})...`);
  const quote = await callOursTool<Record<string, unknown>>('get_price', {
    market: top.marketAddress,
  });
  console.log('  Pyth Quote:', JSON.stringify(quote));

  let activeAgentSigner: string | undefined;
  if (AGENT_ADDRESS) {
    const access = await callOursTool<{ authorized?: boolean; active?: boolean }>(
      'get_agent_access',
      { account: ACCOUNT_ADDRESS, agent: AGENT_ADDRESS },
    ).catch(() => ({ authorized: false }));

    if (access.authorized || access.active) {
      activeAgentSigner = AGENT_ADDRESS;
      console.log(`\n[SubaccountRouter] Verified active on-chain authorization for hot key ${AGENT_ADDRESS}.`);
    } else {
      console.log(
        `\n[SubaccountRouter] Hot key ${AGENT_ADDRESS} not yet authorized on-chain; building bounded treasury authorization steps...`,
      );
      const authPlan = await callOursTool<TxPlanResponse>('build_agent_authorize', {
        account: ACCOUNT_ADDRESS,
        agent: AGENT_ADDRESS,
        maxActions: 500,
        days: 7,
        usdcBudget: 25000,
        gasBudgetBnb: 0.05,
        topUpPerActionBnb: 0.003,
        seedAgentBnb: 0.01,
      });
      console.log(`  Generated ${authPlan.steps.length} treasury authorization step(s) (sign once from cold/MPC wallet).`);
    }
  }

  // Cap order notional to 10% of pool liquidity for safe execution sizing
  const maxSafeCollateral = Math.max(10, Math.floor((top.poolUsdc * 0.1) / LEVERAGE));
  const sizedCollateral = Math.min(COLLATERAL_USDC, maxSafeCollateral);

  console.log(
    `\n[Order Builder] Building 2-bps OI-balancing ${top.minoritySide.toUpperCase()} order (${sizedCollateral} USDC x ${LEVERAGE}x)...`,
  );
  const openPlan = await callOursTool<TxPlanResponse>('build_open_position', {
    account: ACCOUNT_ADDRESS,
    market: top.marketAddress,
    side: top.minoritySide,
    collateralUsdc: sizedCollateral,
    leverage: LEVERAGE,
    slippagePct: 0.3,
    agent: activeAgentSigner,
  });

  for (const s of openPlan.steps) {
    console.log(
      `  Step ${s.step} [chainId=${s.chainId}]: to=${s.to} value=${s.value} maxGasPriceWei=${s.maxGasPriceWei ?? 'auto'} (${(s.data.length - 2) / 2}B calldata)`,
    );
  }

  console.log(`\n[0-Lockup LP Builder] Building ${LP_DEPOSIT_USDC} USDC deposit into zero-lockup GM/MLV vault...`);
  const lpPlan = await callOursTool<TxPlanResponse>('build_deposit_lp', {
    account: ACCOUNT_ADDRESS,
    market: top.marketAddress,
    usdc: LP_DEPOSIT_USDC,
  });

  for (const s of lpPlan.steps) {
    console.log(
      `  LP Step ${s.step} [chainId=${s.chainId}]: to=${s.to} value=${s.value} (${(s.data.length - 2) / 2}B calldata)`,
    );
  }
}

main().catch((err) => {
  console.error('Market-maker starter failed:', err);
  process.exit(1);
});
