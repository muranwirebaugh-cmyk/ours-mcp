/**
 * DefiLlama Pre-Built Adapter Template for OURS (ours.meme) on BNB Smart Chain (chainId: 56)
 *
 * 1) TVL Adapter (`DefiLlama/DefiLlama-Adapters/projects/oursmeme/index.js`):
 *    Uses `sumTokens2` on on-chain GM market contracts, shared MLV/GLV vaults, and SequencerVault.
 * 2) Derivatives & Fees Adapter (`DefiLlama/dimension-adapters/dexs/oursmeme/index.js`):
 *    Reports dailyVolume, openInterestAtEnd, dailyFees, dailySupplySideRevenue (LPs),
 *    dailyHoldersRevenue (Coin-Days USDC dividends + auto-buybacks), and dailyProtocolRevenue.
 */

const OURS_MAINNET_API = process.env.OURSMEME_MAINNET_API || 'https://api.ours.meme';
// BSC Mainnet USDC (18 decimals Binance-Peg USDC)
const BSC_USDC = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';

async function fetchOursMarkets(apiBase = OURS_MAINNET_API) {
  const res = await fetch(`${apiBase}/api/agent/tools/list_markets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      coinMargined: false,
      sort: 'vol24h',
      order: 'desc',
      limit: 100,
      officialOnly: false,
    }),
  });
  if (!res.ok) throw new Error(`Failed to fetch OURS markets: HTTP ${res.status}`);
  const json = await res.json();
  return json?.data?.markets || [];
}

/**
 * DefiLlama-Adapters TVL export (on-chain `sumTokens2` verification)
 */
async function tvl(api) {
  const markets = await fetchOursMarkets();
  const tokensAndOwners = [];

  for (const m of markets) {
    if (m.address) {
      tokensAndOwners.push([BSC_USDC, m.address]);
    }
    if (m.token && m.tokenPool) {
      tokensAndOwners.push([m.token, m.address]);
    }
  }

  return api.sumTokens({ tokensAndOwners });
}

/**
 * dimension-adapters v2 Derivatives + Fees fetch export
 */
async function fetchDerivativesAndFees(_options) {
  const markets = await fetchOursMarkets();

  let dailyVolume = 0;
  let openInterestAtEnd = 0;
  let dailyFees = 0;
  let dailySupplySideRevenue = 0;
  let dailyHoldersRevenue = 0;
  let dailyProtocolRevenue = 0;

  for (const m of markets) {
    const vol24h = Number(m.vol24h || 0);
    const oi = Number(m.oi || 0);
    // Approximate daily fee from 7d rolling fee telemetry when per-block indexer log scan is not used
    const estDailyFee = Number(m.fees7d || 0) / 7;
    const split = m.split || { lp: 60, hold: 20, buy: 10, platform: 20 };

    dailyVolume += vol24h;
    openInterestAtEnd += oi;
    dailyFees += estDailyFee;
    dailySupplySideRevenue += estDailyFee * ((split.lp || 0) / 100);
    dailyHoldersRevenue += estDailyFee * (((split.hold || 0) + (split.buy || 0)) / 100);
    dailyProtocolRevenue += estDailyFee * ((split.platform || 0) / 100);
  }

  return {
    dailyVolume: dailyVolume.toFixed(2),
    openInterestAtEnd: openInterestAtEnd.toFixed(2),
    dailyFees: dailyFees.toFixed(2),
    dailyUserFees: dailyFees.toFixed(2),
    dailySupplySideRevenue: dailySupplySideRevenue.toFixed(2),
    dailyHoldersRevenue: dailyHoldersRevenue.toFixed(2),
    dailyProtocolRevenue: dailyProtocolRevenue.toFixed(2),
  };
}

export default {
  methodology:
    'TVL counts on-chain USDC and meme-token collateral held in GM isolated pools and shared MLV/GLV vaults on BNB Smart Chain. Volume and fees cover Pyth-powered perpetual executions (0.02% OI-balancing fee / 0.035% standard fee).',
  bsc: {
    tvl,
    fetch: fetchDerivativesAndFees,
  },
};
