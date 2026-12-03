/**
 * Local 0-Gas Order Execution & Session Tools for `ours-mcp`.
 *
 * Bridges AI Agent intents -> server-validated `build_*` calldata -> local TradingSession EIP-712 signing ->
 * Sequencer (`POST /v1/sequencer/intents`, ~250ms fill) or Gasless Relayer (`POST /v1/relay`, Limit/TP/SL/Cancel).
 */
import crypto from 'node:crypto';
import {
  ZERO_ADDRESS,
  ZERO_HASH,
  decodeExchangeRouterSteps,
  hashGaslessCancelOrders,
  hashGaslessCreateOrders,
  hashSequencerCreateOrder,
  signDigest,
} from './crypto.mjs';
import {
  DEFAULT_GUARDRAILS,
  applyPairingPayload,
  checkAndReserveGuardrails,
  decodePairingToken,
  loadSessionState,
  normalizeGuardrails,
  redactSessionForDisplay,
  saveSessionState,
  startPairingSession,
} from './session-store.mjs';

export function deriveApiBase(mcpEndpoint) {
  // e.g. https://devapi.ours.meme/api/mcp -> https://devapi.ours.meme/api
  return String(mcpEndpoint || 'https://devapi.ours.meme/api/mcp').replace(/\/mcp\/?$/, '');
}

async function fetchApiJson(apiBase, path, init = {}, apiKey = '', timeoutMs = 15_000) {
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
    ...(init.headers || {}),
  };
  const res = await fetch(`${apiBase}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const err = new Error(`HTTP ${res.status} non-JSON from ${path}: ${text.slice(0, 140)}`);
    err.status = res.status;
    err.preSubmission4xx = res.status >= 400 && res.status < 500;
    throw err;
  }
  if (
    !res.ok ||
    (typeof json.code === 'number' && json.code !== 0) ||
    (json?.data && typeof json.data === 'object' && json.data.ok === false)
  ) {
    const msg =
      json?.data?.message ||
      json?.data?.error ||
      json?.data?.reason ||
      json?.msg ||
      json?.message ||
      `HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.reason = json?.data?.reason;
    err.status = res.status;
    err.extra = json?.data;
    const explicitHttp4xx = res.status >= 400 && res.status < 500;
    const explicitApp4xx = typeof json.code === 'number' && json.code >= 400 && json.code < 500;
    const relayPreSubmitReject = Boolean(
      json?.data &&
        typeof json.data === 'object' &&
        json.data.ok === false &&
        json.data.nonceConsumed === false &&
        !json.data.txHash
    );
    err.preSubmission4xx = explicitHttp4xx || explicitApp4xx || relayPreSubmitReject;
    throw err;
  }
  return json.data !== undefined ? json.data : json;
}

const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

function requireActiveSession(env) {
  const state = loadSessionState(env);
  if (!state || !state.account || !state.privateKey || !state.sessionAddress) {
    throw new Error(
      'No active OURS TradingSession is paired on this machine. Call `ours_pair_start` first to generate a 1-click browser pairing link.'
    );
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (state.expiresAt && Number(state.expiresAt) <= nowSec + 30) {
    throw new Error(
      `Local OURS TradingSession expired at ${new Date(Number(state.expiresAt) * 1000).toISOString()}. Call \`ours_pair_start\` to renew in 1 click.`
    );
  }
  return state;
}

function randomOrderNonce() {
  const rand = crypto.randomBytes(4).readUInt32BE(0) % 1_000_000;
  return BigInt(Date.now()) * 1_000_000n + BigInt(rand);
}

async function waitSequencerIntent(apiBase, digest, apiKey, timeoutMs = 25_000) {
  const start = Date.now();
  const until = start + timeoutMs;
  while (Date.now() <= until) {
    const waitMs = Date.now() - start < 4_000 ? 2_500 : 0;
    const qs = waitMs > 0 ? `?waitMs=${waitMs}` : '';
    const rec = await fetchApiJson(apiBase, `/v1/sequencer/intents/${digest}${qs}`, { method: 'GET' }, apiKey).catch(
      () => null
    );
    if (rec?.status === 'settled') return rec;
    if (rec?.status === 'failed') {
      throw new Error(`Sequencer order failed: ${rec.reason || 'execution reverted'}`);
    }
    if (rec?.status === 'stranded') return rec;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { digest, status: 'received' };
}

async function submitViaSequencer({
  apiBase,
  state,
  env = process.env,
  chainId,
  order,
  collateralRaw,
  allowVaultClose = true,
  onDispatched,
}) {
  const apiKey = env.OURS_API_KEY || state.apiKey || '';
  const [status, fee] = await Promise.all([
    fetchApiJson(apiBase, '/v1/sequencer/status', { method: 'GET' }, apiKey),
    fetchApiJson(apiBase, '/v1/sequencer/fee', { method: 'GET' }, apiKey),
  ]);
  if (!status?.enabled || !status?.leader || !status?.router || !status?.vault) {
    throw new Error('Sequencer is currently unavailable on this endpoint');
  }
  let feeAmount = BigInt(fee.amount);
  if (fee.sessionMaxServiceFee !== undefined) {
    const cap = BigInt(fee.sessionMaxServiceFee);
    if (feeAmount > cap) {
      if (BigInt(fee.minAccepted) <= cap) feeAmount = cap;
      else throw new Error('Current network gas exceeds TradingSession maxServiceFee cap');
    }
  }
  const usdc = order.addresses.initialCollateralToken;
  const increase = order.orderType === 2;
  const margin = await fetchApiJson(
    apiBase,
    `/v1/sequencer/margin?account=${state.account}&token=${usdc}`,
    { method: 'GET' },
    apiKey
  );
  const avail = BigInt(margin.available || '0');
  const need = increase ? collateralRaw + feeAmount : BigInt(fee.minAccepted || fee.amount);
  if (avail < need) {
    throw new Error(
      `Insufficient SequencerVault USDC margin (available raw: ${avail.toString()}, required raw: ${need.toString()}). Deposit more USDC into SequencerVault at ${state.siteUrl || 'https://ours.meme'}/agent.`
    );
  }

  const sendAttempt = async (vaultClose) => {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const relayParams = {
      oracleParams: { tokens: [], providers: [], data: [] },
      externalCalls: {
        sendTokens: [],
        sendAmounts: [],
        externalCallTargets: [],
        externalCallDataList: [],
        refundTokens: [],
        refundReceivers: [],
      },
      tokenPermits: [],
      fee: { feeToken: fee.token, feeAmount, feeSwapPath: [] },
      userNonce: randomOrderNonce(),
      deadline,
      desChainId: BigInt(chainId),
    };
    const params = {
      addresses: {
        receiver: !increase && vaultClose ? status.router : state.account,
        cancellationReceiver: state.account,
        callbackContract: status.router,
        uiFeeReceiver: ZERO_ADDRESS,
        market: order.addresses.market,
        initialCollateralToken: usdc,
        swapPath: [],
      },
      numbers: {
        sizeDeltaUsd: order.numbers.sizeDeltaUsd,
        initialCollateralDeltaAmount: increase ? collateralRaw : order.numbers.initialCollateralDeltaAmount,
        triggerPrice: 0n,
        acceptablePrice: order.numbers.acceptablePrice,
        executionFee: 0n,
        callbackGasLimit: 0n,
        minOutputAmount: 0n,
        validFromTime: 0n,
      },
      orderType: order.orderType,
      decreasePositionSwapType: 0,
      isLong: order.isLong,
      shouldUnwrapNativeToken: false,
      autoCancel: false,
      referralCode: ZERO_HASH,
      dataList: [],
    };
    const digestToSign = hashSequencerCreateOrder(chainId, status.router, relayParams, params);
    const signature = signDigest(digestToSign, state.privateKey);
    onDispatched?.();
    const submitted = await fetchApiJson(
      apiBase,
      '/v1/sequencer/intents',
      {
        method: 'POST',
        body: JSON.stringify({ account: state.account, relayParams: { ...relayParams, signature }, params }, bigReplacer),
      },
      apiKey
    );
    return submitted.digest;
  };

  let digest;
  if (!increase && allowVaultClose) {
    try {
      digest = await sendAttempt(true);
    } catch (err) {
      if (err?.reason === 'receiver' || err?.reason === 'session' || /receiver/i.test(String(err?.message || ''))) {
        digest = await sendAttempt(false);
      } else {
        throw err;
      }
    }
  } else {
    digest = await sendAttempt(false);
  }

  const settled = await waitSequencerIntent(apiBase, digest, apiKey);
  return {
    channel: 'sequencer',
    gasPaidByUser: '0 BNB',
    digest,
    status: settled.status,
    txHash: settled.txHash || null,
    orderKey: settled.orderKey || null,
    executionPrice: settled.executionPrice || null,
    blockNumber: settled.blockNumber || null,
  };
}

async function submitViaGaslessRelay({
  apiBase,
  state,
  env = process.env,
  chainId,
  createOrders,
  sendTokensCalls,
  cancelKeys = [],
  onDispatched,
}) {
  const apiKey = env.OURS_API_KEY || state.apiKey || '';
  let quote = await fetchApiJson(apiBase, `/v1/relay/quote?account=${state.account}`, { method: 'GET' }, apiKey);
  const effectiveChainId = Number(quote?.chainId || chainId || state.chainId || 97);
  const gaslessOrders = quote.gaslessOrders;

  let cancelTxHash = null;
  if (Array.isArray(cancelKeys) && cancelKeys.length > 0) {
    const cancelNonce = BigInt(quote.nonce);
    const cancelMessage = {
      account: state.account,
      nonce: cancelNonce,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
      keys: cancelKeys,
    };
    const cancelDigest = hashGaslessCancelOrders(effectiveChainId, gaslessOrders, cancelMessage);
    const cancelSignature = signDigest(cancelDigest, state.privateKey);
    const cancelRes = await fetchApiJson(
      apiBase,
      '/v1/relay',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'cancelOrders', intent: { ...cancelMessage, signature: cancelSignature } }, bigReplacer),
      },
      apiKey
    );
    cancelTxHash = cancelRes?.txHash || null;
    if (createOrders.length > 0) {
      const refreshed = await fetchApiJson(
        apiBase,
        `/v1/relay/quote?account=${state.account}`,
        { method: 'GET' },
        apiKey
      ).catch(() => null);
      if (refreshed && BigInt(refreshed.nonce) > cancelNonce) {
        quote = refreshed;
      } else {
        quote = { ...quote, ...(refreshed || {}), nonce: (cancelNonce + 1n).toString() };
      }
    }
  }

  const nonce = BigInt(quote.nonce);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const serviceFeePerOrder = BigInt(quote.serviceFeePerOrder);
  const incExecFee = BigInt(quote.executionFee.increase);
  const decExecFee = BigInt(quote.executionFee.decrease);

  const collateralPool = sendTokensCalls.reduce((sum, c) => sum + c.amount, 0n);
  let assignedCollateral = false;

  const orders = createOrders.map((o) => {
    const isIncrease = o.orderType === 2 || o.orderType === 3 || o.orderType === 8;
    const collateral = isIncrease && !assignedCollateral ? ((assignedCollateral = true), collateralPool) : o.numbers.initialCollateralDeltaAmount;
    return {
      addresses: {
        receiver: state.account,
        cancellationReceiver: state.account,
        callbackContract: gaslessOrders,
        uiFeeReceiver: ZERO_ADDRESS,
        market: o.addresses.market,
        initialCollateralToken: o.addresses.initialCollateralToken,
        swapPath: [],
      },
      numbers: {
        sizeDeltaUsd: o.numbers.sizeDeltaUsd,
        initialCollateralDeltaAmount: collateral,
        triggerPrice: o.numbers.triggerPrice,
        acceptablePrice: o.numbers.acceptablePrice,
        executionFee: isIncrease ? incExecFee : decExecFee,
        callbackGasLimit: 0n,
        minOutputAmount: 0n,
        validFromTime: 0n,
      },
      orderType: BigInt(o.orderType),
      decreasePositionSwapType: 0n,
      isLong: o.isLong,
      shouldUnwrapNativeToken: false,
      autoCancel: Boolean(o.autoCancel),
      referralCode: ZERO_HASH,
      dataList: [],
    };
  });

  const message = {
    account: state.account,
    nonce,
    deadline,
    serviceFee: serviceFeePerOrder * BigInt(orders.length),
    orders,
    permit: {
      token: ZERO_ADDRESS,
      owner: ZERO_ADDRESS,
      spender: ZERO_ADDRESS,
      value: 0n,
      deadline: 0n,
      v: 0,
      r: ZERO_HASH,
      s: ZERO_HASH,
    },
  };
  const digest = hashGaslessCreateOrders(effectiveChainId, gaslessOrders, message);
  const signature = signDigest(digest, state.privateKey);
  onDispatched?.();
  const res = await fetchApiJson(
    apiBase,
    '/v1/relay',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'createOrders', intent: { ...message, signature } }, bigReplacer),
    },
    apiKey
  );
  return {
    channel: 'gasless_relay',
    gasPaidByUser: '0 BNB',
    txHash: res.txHash,
    orderKeys: res.orderKeys || [],
    blockNumber: res.blockNumber || null,
    ...(cancelKeys.length > 0 ? { cancelledOrderKeys: cancelKeys, cancelTxHash } : {}),
  };
}

export const LOCAL_TOOLS = [
  {
    name: 'ours_session_status',
    description:
      'Inspect local OURS 0-Gas TradingSession pairing status, SequencerVault available USDC balance, on-chain session expiry, and local risk guardrails (kill-switch, per-order cap, max leverage, daily cap, max slippage). Never exposes private keys.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ours_pair_start',
    description:
      'Generate a local non-custodial TradingSession key (~/.ours/session.json, 0600) and return a 1-click browser pairing URL (`https://ours.meme/agent?pair=1...`). User signs once in browser (platform pays BNB gas); unlocks 0-Gas 250ms market/limit/TP/SL trading.',
    inputSchema: {
      type: 'object',
      properties: {
        depositUsdc: { type: 'number', description: 'Suggested USDC to deposit into SequencerVault during pairing (0 if vault already funded). Default 100.' },
        days: { type: 'number', description: 'Session validity in days (1–30). Default 7.' },
        maxMarginPerOrderUsdc: { type: 'number', description: 'Local guardrail: max USDC margin per order. Default 200.' },
        maxLeverage: { type: 'number', description: 'Local guardrail: max leverage allowed. Default 50.' },
        dailyMarginCapUsdc: { type: 'number', description: 'Local guardrail: max cumulative USDC margin opened per UTC day. Default 1000.' },
        maxSlippagePct: { type: 'number', description: 'Local guardrail: max allowed slippage % per order. Default 2.' },
        allowedMarkets: { type: 'array', items: { type: 'string' }, description: 'Optional market whitelist (e.g. ["BTC", "ETH", "XAU", "GROK"]). Empty = all.' },
        siteUrl: { type: 'string', description: 'Optional OURS web origin override (defaults to https://ours.meme).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_pair_complete',
    description:
      'Complete or verify pairing: if paired on the same machine, checks whether the browser callback already arrived; if paired on a remote server/phone, imports the `ours_pair_v1_...` Pairing Token copied from the browser.',
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: 'Optional `ours_pair_v1_...` token copied from the OURS /agent pairing card (for remote/SSH agents).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_set_guardrails',
    description:
      'Tighten local AI trading safety guardrails or activate the emergency kill-switch (`paused: true` immediately blocks all local order execution). While an active TradingSession is paired, limits are one-way (can only tighten, never loosen or unpause without browser re-pairing via `ours_pair_start`).',
    inputSchema: {
      type: 'object',
      properties: {
        paused: { type: 'boolean', description: 'Set true to immediately pause all autonomous trading.' },
        maxMarginPerOrderUsdc: { type: 'number', description: 'Max USDC margin per single order (can only be lowered while paired).' },
        maxLeverage: { type: 'number', description: 'Max leverage 1–50 (can only be lowered while paired).' },
        dailyMarginCapUsdc: { type: 'number', description: 'Max cumulative USDC margin per UTC day (can only be lowered while paired).' },
        minCreatorPoolUsdc: { type: 'number', description: 'Min USDC TVL required for non-allowlisted community markets (can only be raised while paired).' },
        maxSlippagePct: { type: 'number', description: 'Max slippage % allowed per order (can only be lowered while paired).' },
        allowedMarkets: { type: 'array', items: { type: 'string' }, description: 'Allowed market symbols/slugs/addresses (can only be narrowed while paired).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_open_position',
    description:
      'Execute a 0-BNB-Gas perpetual open order (MarketIncrease in ~250ms via SequencerVault, or LimitIncrease / MarketIncrease+TP/SL via GaslessOrders) using the locally paired TradingSession key, subject to local risk guardrails.',
    inputSchema: {
      type: 'object',
      required: ['market', 'side', 'leverage'],
      properties: {
        market: { type: 'string', description: 'Market slug, symbol, token address, or official asset (`BTC`, `ETH`, `XAU`).' },
        side: { type: 'string', enum: ['long', 'short'], description: 'Position direction (`long` or `short`).' },
        collateralUsdc: { type: 'number', description: 'Margin in USDC (e.g. 50).' },
        collateral: { type: 'number', description: 'Alias for collateralUsdc: margin in USDC (e.g. 50).' },
        leverage: { type: 'number', description: 'Leverage multiplier (1–50).' },
        limitPrice: { type: 'number', description: 'Optional limit entry price in USD (omit for instant 250ms sequenced market order).' },
        takeProfit: { type: 'number', description: 'Optional take-profit trigger price in USD.' },
        stopLoss: { type: 'number', description: 'Optional stop-loss trigger price in USD.' },
        slippagePct: { type: 'number', description: 'Max slippage % (default 0.3).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_close_position',
    description:
      'Execute an immediate 0-BNB-Gas ~250ms MarketDecrease perpetual close order (returning margin + PnL directly to SequencerVault) using the paired TradingSession key. For target/stop exit prices, call `ours_set_tp_sl` instead.',
    inputSchema: {
      type: 'object',
      required: ['market', 'side'],
      properties: {
        market: { type: 'string', description: 'Market slug, symbol, token address, or official asset (`BTC`, `ETH`, `XAU`).' },
        side: { type: 'string', enum: ['long', 'short'], description: 'Side of the open position to close (`long` or `short`).' },
        sizeUsd: { type: 'number', description: 'Optional partial close size in USD (omit to close 100% of position).' },
        slippagePct: { type: 'number', description: 'Max slippage % (default 0.3).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_set_tp_sl',
    description:
      'Place or update 0-BNB-Gas Take-Profit and/or Stop-Loss orders on an existing position via GaslessOrders using the paired TradingSession key.',
    inputSchema: {
      type: 'object',
      required: ['market', 'side'],
      properties: {
        market: { type: 'string', description: 'Market slug, symbol, token address, or `BTC`/`ETH`/`XAU`.' },
        side: { type: 'string', enum: ['long', 'short'], description: 'Position side (`long` or `short`).' },
        takeProfit: { type: 'number', description: 'Take-profit trigger price in USD.' },
        stopLoss: { type: 'number', description: 'Stop-loss trigger price in USD.' },
        slippagePct: { type: 'number', description: 'Max slippage % (default 0.5).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ours_cancel_orders',
    description: 'Cancel one or more pending limit / TP / SL orders with 0 BNB Gas using the paired TradingSession key.',
    inputSchema: {
      type: 'object',
      required: ['orderKeys'],
      properties: {
        orderKeys: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Array of 0x-prefixed bytes32 order keys (from `get_account` pending orders).',
        },
      },
      additionalProperties: false,
    },
  },
];

export const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOLS.map((t) => t.name));

let localToolQueue = Promise.resolve();

export function handleLocalToolCall(name, args = {}, ctx = {}) {
  const run = () => executeLocalToolInternal(name, args, ctx);
  const next = localToolQueue.then(run, run);
  localToolQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function executeLocalToolInternal(name, args = {}, { mcpEndpoint, env = process.env }) {
  const apiBase = deriveApiBase(mcpEndpoint);

  if (name === 'ours_session_status') {
    const state = loadSessionState(env);
    const summary = redactSessionForDisplay(state);
    if (state?.account && state?.sessionAddress) {
      const apiKey = env.OURS_API_KEY || state.apiKey || '';
      const [onChainSession, seqStatus] = await Promise.all([
        fetchApiJson(
          apiBase,
          `/v1/sequencer/session?account=${state.account}&session=${state.sessionAddress}`,
          { method: 'GET' },
          apiKey
        ).catch(() => null),
        fetchApiJson(apiBase, '/v1/sequencer/status', { method: 'GET' }, apiKey).catch(() => null),
      ]);
      const feeToken = seqStatus?.params?.serviceFeeToken;
      const margin = feeToken
        ? await fetchApiJson(
            apiBase,
            `/v1/sequencer/margin?account=${state.account}&token=${feeToken}`,
            { method: 'GET' },
            apiKey
          ).catch(() => null)
        : null;
      return {
        ...summary,
        onChainExpiresAt: onChainSession?.expiresAt ? Number(onChainSession.expiresAt) : null,
        sequencerReady: Boolean(seqStatus?.enabled && seqStatus?.leader),
        vaultMarginRaw: margin || null,
      };
    }
    return summary;
  }

  if (name === 'ours_pair_start') {
    return startPairingSession(args, env);
  }

  if (name === 'ours_pair_complete') {
    if (args.token) {
      const decoded = decodePairingToken(args.token);
      const saved = applyPairingPayload(decoded, env, { source: 'token' });
      return redactSessionForDisplay(saved);
    }
    const state = loadSessionState(env);
    return redactSessionForDisplay(state);
  }

  if (name === 'ours_set_guardrails') {
    const state = loadSessionState(env) || { version: 1, guardrails: { ...DEFAULT_GUARDRAILS } };
    const prev = normalizeGuardrails(state.guardrails);
    const nowSec = Math.floor(Date.now() / 1000);
    const hasActiveSession = Boolean(
      state.account &&
        state.privateKey &&
        state.sessionAddress &&
        (!state.expiresAt || Number(state.expiresAt) > nowSec)
    );

    for (const [k, minVal] of [
      ['maxMarginPerOrderUsdc', 1],
      ['maxLeverage', 1],
      ['dailyMarginCapUsdc', 1],
      ['minCreatorPoolUsdc', 0],
      ['maxSlippagePct', 0.01],
    ]) {
      if (args[k] !== undefined) {
        const v = Number(args[k]);
        if (!Number.isFinite(v) || v < minVal) {
          throw new Error(`Invalid guardrail ${k}: must be a finite number >= ${minVal}`);
        }
      }
    }

    if (hasActiveSession || prev.paused) {
      if (prev.paused && args.paused === false) {
        throw new Error(
          'Guardrail ratchet: cannot unpause an active TradingSession via MCP tool (anti-prompt-injection protection). Re-pair in browser via `ours_pair_start` to resume.'
        );
      }
      if (args.maxMarginPerOrderUsdc !== undefined && Number(args.maxMarginPerOrderUsdc) > prev.maxMarginPerOrderUsdc) {
        throw new Error(
          `Guardrail ratchet: cannot raise maxMarginPerOrderUsdc above paired limit (${prev.maxMarginPerOrderUsdc} USDC) without re-pairing via \`ours_pair_start\`.`
        );
      }
      if (args.dailyMarginCapUsdc !== undefined && Number(args.dailyMarginCapUsdc) > prev.dailyMarginCapUsdc) {
        throw new Error(
          `Guardrail ratchet: cannot raise dailyMarginCapUsdc above paired limit (${prev.dailyMarginCapUsdc} USDC) without re-pairing via \`ours_pair_start\`.`
        );
      }
      if (args.maxLeverage !== undefined && Number(args.maxLeverage) > prev.maxLeverage) {
        throw new Error(
          `Guardrail ratchet: cannot raise maxLeverage above paired limit (${prev.maxLeverage}x) without re-pairing via \`ours_pair_start\`.`
        );
      }
      if (args.maxSlippagePct !== undefined && Number(args.maxSlippagePct) > prev.maxSlippagePct) {
        throw new Error(
          `Guardrail ratchet: cannot raise maxSlippagePct above paired limit (${prev.maxSlippagePct}%) without re-pairing via \`ours_pair_start\`.`
        );
      }
      if (args.minCreatorPoolUsdc !== undefined && Number(args.minCreatorPoolUsdc) < prev.minCreatorPoolUsdc) {
        throw new Error(
          `Guardrail ratchet: cannot lower minCreatorPoolUsdc below paired floor (${prev.minCreatorPoolUsdc} USDC) without re-pairing via \`ours_pair_start\`.`
        );
      }
      if (Array.isArray(args.allowedMarkets) && prev.allowedMarkets.length > 0) {
        if (args.allowedMarkets.length === 0) {
          throw new Error(
            'Guardrail ratchet: cannot clear allowedMarkets on an active TradingSession without re-pairing via `ours_pair_start`.'
          );
        }
        const prevSet = new Set(prev.allowedMarkets.map((x) => String(x).trim().toLowerCase()));
        for (const item of args.allowedMarkets) {
          if (!prevSet.has(String(item).trim().toLowerCase())) {
            throw new Error(
              `Guardrail ratchet: cannot add unlisted market "${item}" to allowedMarkets on an active TradingSession without re-pairing via \`ours_pair_start\`.`
            );
          }
        }
      }
    }

    state.guardrails = {
      paused: args.paused !== undefined ? Boolean(args.paused) : prev.paused,
      maxMarginPerOrderUsdc:
        args.maxMarginPerOrderUsdc !== undefined ? Math.max(1, Number(args.maxMarginPerOrderUsdc)) : prev.maxMarginPerOrderUsdc,
      maxLeverage: args.maxLeverage !== undefined ? Math.max(1, Math.min(50, Number(args.maxLeverage))) : prev.maxLeverage,
      dailyMarginCapUsdc:
        args.dailyMarginCapUsdc !== undefined ? Math.max(1, Number(args.dailyMarginCapUsdc)) : prev.dailyMarginCapUsdc,
      minCreatorPoolUsdc:
        args.minCreatorPoolUsdc !== undefined ? Math.max(0, Number(args.minCreatorPoolUsdc)) : prev.minCreatorPoolUsdc,
      maxSlippagePct:
        args.maxSlippagePct !== undefined ? Math.max(0.01, Math.min(50, Number(args.maxSlippagePct))) : prev.maxSlippagePct,
      allowedMarkets: Array.isArray(args.allowedMarkets) ? args.allowedMarkets.map(String) : prev.allowedMarkets,
    };
    saveSessionState(state, env);
    return redactSessionForDisplay(state);
  }

  if (name === 'ours_open_position') {
    const state = requireActiveSession(env);
    const guard = normalizeGuardrails(state.guardrails);
    const rawCollateral = args.collateralUsdc ?? args.collateral;
    const collateralUsdc = Number(rawCollateral);
    const leverage = Number(args.leverage);
    const guardTicket = checkAndReserveGuardrails(
      state,
      {
        market: args.market,
        collateralUsdc,
        leverage,
        slippagePct: args.slippagePct,
        requirePositiveCollateral: true,
      },
      env
    );
    const apiKey = env.OURS_API_KEY || state.apiKey || '';
    try {
      const built = await fetchApiJson(
        apiBase,
        '/agent/tools/build_open_position',
        {
          method: 'POST',
          body: JSON.stringify({
            account: state.account,
            market: args.market,
            side: args.side,
            collateralUsdc,
            leverage,
            ...(args.limitPrice !== undefined ? { limitPrice: args.limitPrice } : {}),
            ...(args.takeProfit !== undefined ? { takeProfit: args.takeProfit } : {}),
            ...(args.stopLoss !== undefined ? { stopLoss: args.stopLoss } : {}),
            ...(args.slippagePct !== undefined ? { slippagePct: args.slippagePct } : {}),
          }),
        },
        apiKey
      );
      if (
        built?.market &&
        built.market.official === false &&
        typeof built.poolUsdc === 'number' &&
        Number.isFinite(built.poolUsdc) &&
        guard.minCreatorPoolUsdc > 0 &&
        built.poolUsdc < guard.minCreatorPoolUsdc
      ) {
        const candidates = [args.market, built.market.slug, built.market.market, built.market.symbol, built.market.token]
          .filter(Boolean)
          .map((x) => String(x).trim().toLowerCase());
        const allowSet = new Set(
          Array.isArray(guard.allowedMarkets) ? guard.allowedMarkets.map((x) => String(x).trim().toLowerCase()) : []
        );
        const explicitlyAllowed = allowSet.size > 0 && candidates.some((c) => allowSet.has(c));
        if (!explicitlyAllowed) {
          throw new Error(
            `Guardrail blocked thin creator market "${built.market.slug || args.market}" (pool TVL ${built.poolUsdc.toFixed(2)} USDC < minCreatorPoolUsdc ${guard.minCreatorPoolUsdc} USDC). Add this market to allowedMarkets via \`ours_pair_start\` if intentional.`
          );
        }
      }
      const { sendTokensCalls, createOrders, cancelKeys } = decodeExchangeRouterSteps(built.steps);
      if (!createOrders.length) throw new Error('build_open_position returned no createOrder call');
      const chainId = Number(built.steps?.[0]?.chainId || state.chainId || 97);
      const collateralRaw = sendTokensCalls.reduce((s, c) => s + c.amount, 0n);

      let execution;
      if (createOrders.length === 1 && createOrders[0].orderType === 2 && (!cancelKeys || cancelKeys.length === 0)) {
        execution = await submitViaSequencer({
          apiBase,
          state,
          env,
          chainId,
          order: createOrders[0],
          collateralRaw,
          onDispatched: () => guardTicket.markDispatched(),
        });
      } else {
        execution = await submitViaGaslessRelay({
          apiBase,
          state,
          env,
          chainId,
          createOrders,
          sendTokensCalls,
          cancelKeys,
          onDispatched: () => guardTicket.markDispatched(),
        });
      }
      guardTicket.commit(env);
      return { summary: built.summary, execution };
    } catch (err) {
      if (!guardTicket.isDispatched() || err?.preSubmission4xx) {
        guardTicket.release(env);
      }
      throw err;
    }
  }

  if (name === 'ours_close_position') {
    if (args.limitPrice !== undefined && args.limitPrice !== null) {
      throw new Error(
        'ours_close_position executes an immediate MarketDecrease; to place a target/stop exit price, call ours_set_tp_sl instead.'
      );
    }
    const state = requireActiveSession(env);
    const guardTicket = checkAndReserveGuardrails(
      state,
      {
        market: args.market,
        collateralUsdc: 0,
        leverage: 1,
        slippagePct: args.slippagePct,
      },
      env
    );
    const apiKey = env.OURS_API_KEY || state.apiKey || '';
    const built = await fetchApiJson(
      apiBase,
      '/agent/tools/build_close_position',
      {
        method: 'POST',
        body: JSON.stringify({
          account: state.account,
          market: args.market,
          side: args.side,
          ...(args.sizeUsd !== undefined ? { sizeUsd: args.sizeUsd } : {}),
          ...(args.slippagePct !== undefined ? { slippagePct: args.slippagePct } : {}),
        }),
      },
      apiKey
    );
    const { sendTokensCalls, createOrders } = decodeExchangeRouterSteps(built.steps);
    if (!createOrders.length) throw new Error('build_close_position returned no createOrder call');
    const chainId = Number(built.steps?.[0]?.chainId || state.chainId || 97);

    let execution;
    if (createOrders.length === 1 && createOrders[0].orderType === 4) {
      execution = await submitViaSequencer({
        apiBase,
        state,
        env,
        chainId,
        order: createOrders[0],
        collateralRaw: 0n,
        allowVaultClose: true,
      });
    } else {
      execution = await submitViaGaslessRelay({
        apiBase,
        state,
        env,
        chainId,
        createOrders,
        sendTokensCalls,
      });
    }
    guardTicket.commit(env);
    return { summary: built.summary, execution };
  }

  if (name === 'ours_set_tp_sl') {
    const state = requireActiveSession(env);
    const guardTicket = checkAndReserveGuardrails(
      state,
      {
        market: args.market,
        collateralUsdc: 0,
        leverage: 1,
        slippagePct: args.slippagePct,
      },
      env
    );
    const apiKey = env.OURS_API_KEY || state.apiKey || '';
    const built = await fetchApiJson(
      apiBase,
      '/agent/tools/build_set_tp_sl',
      {
        method: 'POST',
        body: JSON.stringify({
          account: state.account,
          market: args.market,
          side: args.side,
          ...(args.takeProfit !== undefined ? { takeProfit: args.takeProfit } : {}),
          ...(args.stopLoss !== undefined ? { stopLoss: args.stopLoss } : {}),
          ...(args.slippagePct !== undefined ? { slippagePct: args.slippagePct } : {}),
        }),
      },
      apiKey
    );
    const { sendTokensCalls, createOrders, cancelKeys } = decodeExchangeRouterSteps(built.steps);
    if (!createOrders.length) throw new Error('build_set_tp_sl returned no createOrder call');
    const chainId = Number(built.steps?.[0]?.chainId || state.chainId || 97);
    const execution = await submitViaGaslessRelay({
      apiBase,
      state,
      env,
      chainId,
      createOrders,
      sendTokensCalls,
      cancelKeys,
    });
    guardTicket.commit(env);
    return { summary: built.summary, execution };
  }

  if (name === 'ours_cancel_orders') {
    const state = requireActiveSession(env);
    checkAndReserveGuardrails(state, { collateralUsdc: 0, leverage: 1 }, env);
    const apiKey = env.OURS_API_KEY || state.apiKey || '';
    const quote = await fetchApiJson(apiBase, `/v1/relay/quote?account=${state.account}`, { method: 'GET' }, apiKey);
    const chainId = Number(quote?.chainId || state.chainId || 97);
    const message = {
      account: state.account,
      nonce: BigInt(quote.nonce),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
      keys: args.orderKeys,
    };
    const digest = hashGaslessCancelOrders(chainId, quote.gaslessOrders, message);
    const signature = signDigest(digest, state.privateKey);
    const res = await fetchApiJson(
      apiBase,
      '/v1/relay',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'cancelOrders', intent: { ...message, signature } }, bigReplacer),
      },
      apiKey
    );
    return {
      channel: 'gasless_relay',
      gasPaidByUser: '0 BNB',
      txHash: res.txHash,
      cancelledCount: args.orderKeys.length,
    };
  }

  throw new Error(`Unknown local tool: ${name}`);
}
