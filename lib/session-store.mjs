/**
 * Local non-custodial session storage (`~/.ours/session.json`, chmod 0600),
 * risk guardrail enforcement, and 1-click browser loopback pairing server.
 *
 * Security invariants:
 * - Never stores main wallet private keys — only scoped TradingSession keys (0 withdrawal power on-chain).
 * - Never prints or returns `privateKey` in any MCP response or log.
 * - Loopback pairing callback requires an exact 256-bit random `state` token and allowed CORS origin.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { generateSessionPrivateKey, getAddress, privateKeyToAddress } from './crypto.mjs';

export const PAIRING_TOKEN_PREFIX = 'ours_pair_v1_';
export const PENDING_PAIR_TTL_MS = 10 * 60_000;

export const DEFAULT_GUARDRAILS = {
  paused: false,
  maxMarginPerOrderUsdc: 200,
  maxLeverage: 50,
  dailyMarginCapUsdc: 1000,
  minCreatorPoolUsdc: 5000,
  maxSlippagePct: 2,
  allowedMarkets: [],
};

const ALLOWED_HTTPS_CORS_HOSTS = new Set([
  'ours.meme',
  'www.ours.meme',
  'perp.ours.meme',
  'memeperp.xyz',
  'www.memeperp.xyz',
]);

function finitePos(val, fallback, minVal = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minVal, n);
}

export function normalizeGuardrails(raw = {}, base = DEFAULT_GUARDRAILS) {
  const b = { ...DEFAULT_GUARDRAILS, ...(base || {}) };
  if (!raw || typeof raw !== 'object') return { ...b, allowedMarkets: Array.isArray(b.allowedMarkets) ? b.allowedMarkets.map(String) : [] };
  return {
    paused: raw.paused !== undefined ? Boolean(raw.paused) : Boolean(b.paused),
    maxMarginPerOrderUsdc:
      raw.maxMarginPerOrderUsdc !== undefined ? finitePos(raw.maxMarginPerOrderUsdc, b.maxMarginPerOrderUsdc, 1) : b.maxMarginPerOrderUsdc,
    maxLeverage:
      raw.maxLeverage !== undefined ? Math.min(50, finitePos(raw.maxLeverage, b.maxLeverage, 1)) : b.maxLeverage,
    dailyMarginCapUsdc:
      raw.dailyMarginCapUsdc !== undefined ? finitePos(raw.dailyMarginCapUsdc, b.dailyMarginCapUsdc, 1) : b.dailyMarginCapUsdc,
    minCreatorPoolUsdc:
      raw.minCreatorPoolUsdc !== undefined ? finitePos(raw.minCreatorPoolUsdc, b.minCreatorPoolUsdc, 0) : b.minCreatorPoolUsdc,
    maxSlippagePct:
      raw.maxSlippagePct !== undefined ? Math.min(50, finitePos(raw.maxSlippagePct, b.maxSlippagePct, 0.01)) : b.maxSlippagePct,
    allowedMarkets: Array.isArray(raw.allowedMarkets)
      ? raw.allowedMarkets.map((x) => String(x).trim()).filter(Boolean)
      : Array.isArray(b.allowedMarkets)
        ? b.allowedMarkets.map((x) => String(x).trim()).filter(Boolean)
        : [],
  };
}

export function clampGuardrailsToStricter(candidateRaw, ceilingRaw) {
  const candidate = normalizeGuardrails(candidateRaw);
  const ceiling = normalizeGuardrails(ceilingRaw);
  let allowedMarkets = candidate.allowedMarkets;
  if (ceiling.allowedMarkets.length > 0) {
    if (candidate.allowedMarkets.length === 0) {
      allowedMarkets = [...ceiling.allowedMarkets];
    } else {
      const ceilingSet = new Set(ceiling.allowedMarkets.map((x) => x.toLowerCase()));
      const intersection = candidate.allowedMarkets.filter((x) => ceilingSet.has(x.toLowerCase()));
      allowedMarkets = intersection.length > 0 ? intersection : [...ceiling.allowedMarkets];
    }
  }
  return {
    paused: Boolean(candidate.paused || ceiling.paused),
    maxMarginPerOrderUsdc: Math.min(candidate.maxMarginPerOrderUsdc, ceiling.maxMarginPerOrderUsdc),
    maxLeverage: Math.min(candidate.maxLeverage, ceiling.maxLeverage),
    dailyMarginCapUsdc: Math.min(candidate.dailyMarginCapUsdc, ceiling.dailyMarginCapUsdc),
    minCreatorPoolUsdc: Math.max(candidate.minCreatorPoolUsdc, ceiling.minCreatorPoolUsdc),
    maxSlippagePct: Math.min(candidate.maxSlippagePct, ceiling.maxSlippagePct),
    allowedMarkets,
  };
}

export function resolveSessionFilePath(env = process.env) {
  if (env.OURS_SESSION_FILE && env.OURS_SESSION_FILE.trim()) {
    return path.resolve(env.OURS_SESSION_FILE.trim());
  }
  return path.join(os.homedir(), '.ours', 'session.json');
}

function currentUtcDay() {
  return new Date().toISOString().slice(0, 10);
}

export function loadSessionState(env = process.env) {
  const filePath = resolveSessionFilePath(env);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveSessionState(state, env = process.env) {
  const filePath = resolveSessionFilePath(env);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return filePath;
}

export function redactSessionForDisplay(state) {
  if (!state) return { paired: false };
  const nowSec = Math.floor(Date.now() / 1000);
  const active = Boolean(
    state.account &&
      state.privateKey &&
      state.sessionAddress &&
      Number(state.expiresAt || 0) > nowSec
  );
  const utcDay = currentUtcDay();
  const usage =
    state.usage && state.usage.utcDay === utcDay
      ? state.usage
      : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
  return {
    paired: Boolean(state.account && state.sessionAddress),
    active,
    expired: Boolean(state.expiresAt && Number(state.expiresAt) <= nowSec),
    account: state.account || null,
    chainId: state.chainId || null,
    sessionAddress: state.sessionAddress || null,
    expiresAt: state.expiresAt || null,
    remainingSeconds: state.expiresAt ? Math.max(0, Number(state.expiresAt) - nowSec) : 0,
    hasApiKey: Boolean(state.apiKey),
    apiKeyPrefix: state.apiKey ? `${String(state.apiKey).slice(0, 14)}…` : null,
    pendingSessionAddress: state.pending?.sessionAddress || null,
    guardrails: normalizeGuardrails(state.guardrails),
    dailyUsage: usage,
  };
}

export function checkAndReserveGuardrails(
  state,
  { market, collateralUsdc = 0, leverage = 1, slippagePct, requirePositiveCollateral = false },
  env = process.env
) {
  const latestState = loadSessionState(env) || state || {};
  const guard = normalizeGuardrails(latestState.guardrails || state?.guardrails);
  if (guard.paused) {
    throw new Error(
      'Local AI Kill-Switch is active (`guardrails.paused = true`). Re-pair in browser via `ours_pair_start` to resume trading.'
    );
  }
  if (!Number.isFinite(collateralUsdc) || collateralUsdc < 0 || (requirePositiveCollateral && collateralUsdc <= 0)) {
    throw new Error(`Invalid collateralUsdc (${String(collateralUsdc)}): must be a finite positive number.`);
  }
  if (!Number.isFinite(leverage) || leverage < 1) {
    throw new Error(`Invalid leverage (${String(leverage)}): must be a finite number >= 1.`);
  }
  if (slippagePct !== undefined && slippagePct !== null) {
    const slip = Number(slippagePct);
    if (!Number.isFinite(slip) || slip <= 0) {
      throw new Error(`Invalid slippagePct (${String(slippagePct)}): must be a finite positive number.`);
    }
    if (slip > guard.maxSlippagePct) {
      throw new Error(
        `Slippage ${slip}% exceeds local guardrail maxSlippagePct (${guard.maxSlippagePct}%).`
      );
    }
  }
  if (collateralUsdc > 0 && collateralUsdc > guard.maxMarginPerOrderUsdc) {
    throw new Error(
      `Order margin ${collateralUsdc} USDC exceeds local guardrail maxMarginPerOrderUsdc (${guard.maxMarginPerOrderUsdc} USDC).`
    );
  }
  if (leverage > guard.maxLeverage) {
    throw new Error(`Leverage ${leverage}x exceeds local guardrail maxLeverage (${guard.maxLeverage}x).`);
  }
  if (Array.isArray(guard.allowedMarkets) && guard.allowedMarkets.length > 0 && market) {
    const mLower = String(market).trim().toLowerCase();
    const ok = guard.allowedMarkets.some((x) => String(x).trim().toLowerCase() === mLower);
    if (!ok) {
      throw new Error(`Market "${market}" is not in local guardrail allowedMarkets: [${guard.allowedMarkets.join(', ')}].`);
    }
  }
  const utcDay = currentUtcDay();
  const prevUsage =
    latestState.usage && latestState.usage.utcDay === utcDay
      ? latestState.usage
      : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
  if (collateralUsdc > 0 && prevUsage.marginUsedUsdc + collateralUsdc > guard.dailyMarginCapUsdc) {
    throw new Error(
      `Order margin ${collateralUsdc} USDC would exceed UTC dailyMarginCapUsdc (${prevUsage.marginUsedUsdc}/${guard.dailyMarginCapUsdc} USDC used today).`
    );
  }

  let reserved = false;
  let released = false;
  let dispatched = false;
  let countCommitted = false;

  // Immediately reserve margin synchronously in memory + disk BEFORE any async network call
  if (collateralUsdc > 0) {
    reserved = true;
    countCommitted = true;
    const nextUsage = {
      utcDay,
      marginUsedUsdc: Number((prevUsage.marginUsedUsdc + collateralUsdc).toFixed(6)),
      ordersPlaced: prevUsage.ordersPlaced + 1,
    };
    latestState.usage = nextUsage;
    if (state && typeof state === 'object') state.usage = nextUsage;
    if (latestState.account || latestState.privateKey || fs.existsSync(resolveSessionFilePath(env))) {
      saveSessionState(latestState, env);
    }
  }

  return {
    markDispatched() {
      dispatched = true;
    },
    isDispatched() {
      return dispatched;
    },
    release(targetEnv = env) {
      if (!reserved || released) return;
      released = true;
      const curState = loadSessionState(targetEnv) || latestState;
      const cur =
        curState.usage && curState.usage.utcDay === utcDay
          ? curState.usage
          : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
      const nextUsage = {
        utcDay,
        marginUsedUsdc: Math.max(0, Number((cur.marginUsedUsdc - collateralUsdc).toFixed(6))),
        ordersPlaced: Math.max(0, cur.ordersPlaced - 1),
      };
      curState.usage = nextUsage;
      if (state && typeof state === 'object') state.usage = nextUsage;
      if (curState.account || curState.privateKey || fs.existsSync(resolveSessionFilePath(targetEnv))) {
        saveSessionState(curState, targetEnv);
      }
    },
    commit(targetEnv = env) {
      if (released) return;
      if (countCommitted) return;
      countCommitted = true;
      const curState = loadSessionState(targetEnv) || latestState;
      const cur =
        curState.usage && curState.usage.utcDay === utcDay
          ? curState.usage
          : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
      curState.usage = {
        utcDay,
        marginUsedUsdc: Number((cur.marginUsedUsdc + Math.max(0, collateralUsdc)).toFixed(6)),
        ordersPlaced: cur.ordersPlaced + 1,
      };
      saveSessionState(curState, targetEnv);
    },
  };
}

export function encodePairingToken(payload) {
  return PAIRING_TOKEN_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodePairingToken(token) {
  const clean = String(token || '').trim();
  const raw = clean.startsWith(PAIRING_TOKEN_PREFIX) ? clean.slice(PAIRING_TOKEN_PREFIX.length) : clean;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid pairing token format');
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.account || !parsed.sessionAddress || !parsed.expiresAt) {
    throw new Error('Pairing token is missing required fields (account, sessionAddress, expiresAt)');
  }
  return parsed;
}

export function applyPairingPayload(payload, env = process.env, opts = {}) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid pairing payload');
  }
  const source = opts.source || 'token';
  const current = loadSessionState(env) || {};
  const account = getAddress(payload.account);
  const sessionAddress = getAddress(payload.sessionAddress);
  const pending = current.pending;

  const hasValidPending = Boolean(
    pending &&
      typeof pending.state === 'string' &&
      pending.state.length >= 16 &&
      pending.privateKey &&
      Number.isFinite(Number(pending.expiresAt)) &&
      Date.now() < Number(pending.expiresAt)
  );
  if (!hasValidPending) {
    throw new Error(
      'No active, non-expired pending pairing session found. Run ours_pair_start on this machine first.'
    );
  }

  if (!payload.state || typeof payload.state !== 'string' || payload.state !== pending.state) {
    throw new Error('Pairing state mismatch or missing state token (CSRF check failed)');
  }

  const expectedSessionAddress = privateKeyToAddress(pending.privateKey);
  if (
    expectedSessionAddress.toLowerCase() !== sessionAddress.toLowerCase() ||
    (pending.sessionAddress && String(pending.sessionAddress).toLowerCase() !== sessionAddress.toLowerCase())
  ) {
    throw new Error(
      `Session address ${sessionAddress} does not match the locally generated pending key. Run ours_pair_start on this machine first.`
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = Number(payload.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowSec) {
    throw new Error('Pairing payload expiresAt must be a future unix timestamp');
  }

  const resetGuardrails =
    env.OURS_MCP_RESET_GUARDRAILS === '1' || String(env.OURS_MCP_RESET_GUARDRAILS || '').toLowerCase() === 'true';
  const hadActiveSession = Boolean(
    current.account &&
      current.privateKey &&
      current.sessionAddress &&
      (!current.expiresAt || Number(current.expiresAt) > nowSec)
  );
  const currentGuardrails = normalizeGuardrails(current.guardrails);
  const pendingGuardrails = normalizeGuardrails(pending.guardrails, currentGuardrails);

  let nextGuardrails;
  if (source === 'loopback' || resetGuardrails) {
    nextGuardrails = normalizeGuardrails(
      {
        ...pendingGuardrails,
        ...(payload.guardrails || {}),
        paused: Boolean(payload.guardrails?.paused ?? false),
      },
      pendingGuardrails
    );
  } else {
    if (currentGuardrails.paused) {
      throw new Error(
        'Guardrail ratchet: cannot unpause a Kill-Switched session via unsigned MCP pairing token. Complete 1-click pairing in your local browser (127.0.0.1 callback) or set OURS_MCP_RESET_GUARDRAILS=1.'
      );
    }
    const requested = normalizeGuardrails(
      {
        ...pendingGuardrails,
        ...(payload.guardrails || {}),
        paused: Boolean(payload.guardrails?.paused ?? pendingGuardrails.paused ?? false),
      },
      pendingGuardrails
    );
    nextGuardrails = clampGuardrailsToStricter(requested, pendingGuardrails);
    if (hadActiveSession) {
      nextGuardrails = clampGuardrailsToStricter(nextGuardrails, currentGuardrails);
    }
  }

  const nextState = {
    version: 1,
    account,
    chainId: Number(payload.chainId || pending?.chainId || current.chainId || 97),
    sessionAddress,
    privateKey: pending.privateKey,
    expiresAt,
    apiKey: payload.apiKey || current.apiKey || '',
    siteUrl: payload.siteUrl || pending?.siteUrl || current.siteUrl || 'https://ours.meme',
    pairedAt: nowSec,
    guardrails: nextGuardrails,
    usage: current.usage || { utcDay: currentUtcDay(), marginUsedUsdc: 0, ordersPlaced: 0 },
  };
  saveSessionState(nextState, env);
  return nextState;
}

let activeLoopback = null;

export function isAllowedCorsOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1') {
      return u.protocol === 'http:' || u.protocol === 'https:';
    }
    if (u.protocol !== 'https:') return false;
    return ALLOWED_HTTPS_CORS_HOSTS.has(h);
  } catch {
    return false;
  }
}

export async function startPairingSession(opts = {}, env = process.env) {
  if (activeLoopback) {
    try {
      activeLoopback.close();
    } catch {}
    activeLoopback = null;
  }

  const current = loadSessionState(env) || {};
  const nowSec = Math.floor(Date.now() / 1000);
  const resetGuardrails =
    env.OURS_MCP_RESET_GUARDRAILS === '1' || String(env.OURS_MCP_RESET_GUARDRAILS || '').toLowerCase() === 'true';
  const hasActiveOrPausedSession = Boolean(
    (current.account &&
      current.privateKey &&
      current.sessionAddress &&
      (!current.expiresAt || Number(current.expiresAt) > nowSec)) ||
      current.guardrails?.paused === true
  );

  const privateKey = generateSessionPrivateKey();
  const sessionAddress = privateKeyToAddress(privateKey);
  const stateToken = crypto.randomBytes(24).toString('base64url');
  const days = Math.max(1, Math.min(30, Number(opts.days) || 7));
  const depositUsdc = Math.max(0, Number.isFinite(Number(opts.depositUsdc)) ? Number(opts.depositUsdc) : 100);
  const siteUrl = String(opts.siteUrl || env.OURS_SITE_URL || 'https://ours.meme').replace(/\/$/, '');

  const requestedGuardrails = normalizeGuardrails({
    paused: false,
    ...(opts.maxMarginPerOrderUsdc !== undefined ? { maxMarginPerOrderUsdc: opts.maxMarginPerOrderUsdc } : {}),
    ...(opts.maxLeverage !== undefined ? { maxLeverage: opts.maxLeverage } : {}),
    ...(opts.dailyMarginCapUsdc !== undefined ? { dailyMarginCapUsdc: opts.dailyMarginCapUsdc } : {}),
    ...(opts.minCreatorPoolUsdc !== undefined ? { minCreatorPoolUsdc: opts.minCreatorPoolUsdc } : {}),
    ...(opts.maxSlippagePct !== undefined ? { maxSlippagePct: opts.maxSlippagePct } : {}),
    ...(Array.isArray(opts.allowedMarkets) ? { allowedMarkets: opts.allowedMarkets.map(String) } : {}),
  });

  const guardrails =
    hasActiveOrPausedSession && !resetGuardrails
      ? clampGuardrailsToStricter(requestedGuardrails, normalizeGuardrails(current.guardrails))
      : requestedGuardrails;

  let callbackPort = null;
  if (opts.listenLoopback !== false) {
    try {
      const server = http.createServer((req, res) => {
        const origin = req.headers.origin;
        const originOk = Boolean(origin && isAllowedCorsOrigin(origin));
        if (originOk) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.setHeader('Access-Control-Allow-Private-Network', 'true');
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(originOk ? 204 : 403);
          res.end();
          return;
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/callback')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
          return;
        }
        if (!originOk) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Disallowed CORS origin' }));
          return;
        }
        let body = '';
        let tooLarge = false;
        req.on('data', (chunk) => {
          if (body.length + chunk.length > 16_384) {
            tooLarge = true;
            return;
          }
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          if (tooLarge) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
            return;
          }
          try {
            const payload = JSON.parse(body);
            if (!payload || payload.state !== stateToken) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'Invalid pairing state token' }));
              return;
            }
            const saved = applyPairingPayload(payload, env, { source: 'loopback' });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, account: saved.account, sessionAddress: saved.sessionAddress }));
            setTimeout(() => {
              try {
                server.close();
              } catch {}
              if (activeLoopback === server) activeLoopback = null;
            }, 150);
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Bad payload' }));
          }
        });
      });

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      server.unref();
      const closeTimer = setTimeout(() => {
        try {
          server.close();
        } catch {}
        if (activeLoopback === server) activeLoopback = null;
      }, PENDING_PAIR_TTL_MS);
      closeTimer.unref?.();
      activeLoopback = server;
      callbackPort = server.address().port;
    } catch {
      callbackPort = null;
    }
  }

  current.pending = {
    sessionAddress,
    privateKey,
    state: stateToken,
    createdAt: nowSec,
    expiresAt: Date.now() + PENDING_PAIR_TTL_MS,
    siteUrl,
    guardrails,
  };
  saveSessionState(current, env);

  const params = new URLSearchParams({
    pair: '1',
    session: sessionAddress,
    state: stateToken,
    days: String(days),
    usdc: String(depositUsdc),
    maxOrder: String(guardrails.maxMarginPerOrderUsdc),
    maxLev: String(guardrails.maxLeverage),
  });
  if (callbackPort) {
    params.set('port', String(callbackPort));
  }

  return {
    pairingUrl: `${siteUrl}/agent?${params.toString()}`,
    sessionAddress,
    days,
    depositUsdc,
    callbackPort,
    guardrails,
    instructions: [
      `1. Open the pairing URL in your browser and connect your wallet (MetaMask / Rabby / OKX):`,
      `   ${siteUrl}/agent?${params.toString()}`,
      `2. Click "One-Click Pair AI Session" — platform pays the BNB gas (0 BNB needed in your wallet).`,
      callbackPort
        ? `3. If your browser is on this machine, pairing completes automatically via 127.0.0.1:${callbackPort}; if on a remote server/phone, copy the Pairing Token shown on the page and pass it to \`ours_pair_complete\`.`
        : `3. Copy the Pairing Token shown on the page and pass it to \`ours_pair_complete\`.`,
    ].join('\n'),
  };
}
