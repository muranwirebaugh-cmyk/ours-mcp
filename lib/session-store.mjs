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

export const DEFAULT_GUARDRAILS = {
  paused: false,
  maxMarginPerOrderUsdc: 200,
  maxLeverage: 50,
  dailyMarginCapUsdc: 1000,
  minCreatorPoolUsdc: 5000,
  allowedMarkets: [],
};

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
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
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
    guardrails: { ...DEFAULT_GUARDRAILS, ...(state.guardrails || {}) },
    dailyUsage: usage,
  };
}

export function checkAndReserveGuardrails(state, { market, collateralUsdc = 0, leverage = 1 }) {
  const guard = { ...DEFAULT_GUARDRAILS, ...(state?.guardrails || {}) };
  if (guard.paused) {
    throw new Error('Local AI Kill-Switch is active (`guardrails.paused = true`). Re-pair in browser via `ours_pair_start` to resume trading.');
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
    state.usage && state.usage.utcDay === utcDay
      ? state.usage
      : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
  if (collateralUsdc > 0 && prevUsage.marginUsedUsdc + collateralUsdc > guard.dailyMarginCapUsdc) {
    throw new Error(
      `Order margin ${collateralUsdc} USDC would exceed UTC dailyMarginCapUsdc (${prevUsage.marginUsedUsdc}/${guard.dailyMarginCapUsdc} USDC used today).`
    );
  }
  return {
    commit(env = process.env) {
      const latest = loadSessionState(env) || state;
      const cur =
        latest.usage && latest.usage.utcDay === utcDay
          ? latest.usage
          : { utcDay, marginUsedUsdc: 0, ordersPlaced: 0 };
      latest.usage = {
        utcDay,
        marginUsedUsdc: Number((cur.marginUsedUsdc + Math.max(0, collateralUsdc)).toFixed(6)),
        ordersPlaced: cur.ordersPlaced + 1,
      };
      saveSessionState(latest, env);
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

export function applyPairingPayload(payload, env = process.env) {
  const current = loadSessionState(env) || {};
  const account = getAddress(payload.account);
  const sessionAddress = getAddress(payload.sessionAddress);
  const pending = current.pending;

  let privateKey = null;
  if (
    pending &&
    pending.privateKey &&
    privateKeyToAddress(pending.privateKey).toLowerCase() === sessionAddress.toLowerCase()
  ) {
    if (pending.state && payload.state && pending.state !== payload.state) {
      throw new Error('Pairing state mismatch (CSRF check failed)');
    }
    privateKey = pending.privateKey;
  } else if (
    current.privateKey &&
    privateKeyToAddress(current.privateKey).toLowerCase() === sessionAddress.toLowerCase()
  ) {
    privateKey = current.privateKey;
  } else {
    throw new Error(
      `Session address ${sessionAddress} does not match the locally generated pending key. Run ours_pair_start on this machine first.`
    );
  }

  const nextGuardrails = {
    ...DEFAULT_GUARDRAILS,
    ...(current.guardrails || {}),
    ...(pending?.guardrails || {}),
    ...(payload.guardrails || {}),
    paused: Boolean(payload.guardrails?.paused ?? pending?.guardrails?.paused ?? false),
  };

  const nextState = {
    version: 1,
    account,
    chainId: Number(payload.chainId || pending?.chainId || current.chainId || 97),
    sessionAddress,
    privateKey,
    expiresAt: Number(payload.expiresAt),
    apiKey: payload.apiKey || current.apiKey || '',
    siteUrl: payload.siteUrl || pending?.siteUrl || current.siteUrl || 'https://ours.meme',
    pairedAt: Math.floor(Date.now() / 1000),
    guardrails: nextGuardrails,
    usage: current.usage || { utcDay: currentUtcDay(), marginUsedUsdc: 0, ordersPlaced: 0 },
  };
  saveSessionState(nextState, env);
  return nextState;
}

let activeLoopback = null;

function isAllowedCorsOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return (
      h === 'ours.meme' ||
      h.endsWith('.ours.meme') ||
      h === 'memeperp.xyz' ||
      h.endsWith('.memeperp.xyz') ||
      h === 'localhost' ||
      h === '127.0.0.1'
    );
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

  const privateKey = generateSessionPrivateKey();
  const sessionAddress = privateKeyToAddress(privateKey);
  const stateToken = crypto.randomBytes(24).toString('base64url');
  const days = Math.max(1, Math.min(30, Number(opts.days) || 7));
  const depositUsdc = Math.max(0, Number(opts.depositUsdc ?? 100));
  const siteUrl = String(opts.siteUrl || env.OURS_SITE_URL || 'https://ours.meme').replace(/\/$/, '');

  const guardrails = {
    ...DEFAULT_GUARDRAILS,
    ...(opts.maxMarginPerOrderUsdc !== undefined ? { maxMarginPerOrderUsdc: Math.max(1, Number(opts.maxMarginPerOrderUsdc)) } : {}),
    ...(opts.maxLeverage !== undefined ? { maxLeverage: Math.max(1, Math.min(50, Number(opts.maxLeverage))) } : {}),
    ...(opts.dailyMarginCapUsdc !== undefined ? { dailyMarginCapUsdc: Math.max(1, Number(opts.dailyMarginCapUsdc)) } : {}),
    ...(opts.minCreatorPoolUsdc !== undefined ? { minCreatorPoolUsdc: Math.max(0, Number(opts.minCreatorPoolUsdc)) } : {}),
    ...(Array.isArray(opts.allowedMarkets) ? { allowedMarkets: opts.allowedMarkets.map(String) } : {}),
  };

  let callbackPort = null;
  if (opts.listenLoopback !== false) {
    try {
      const server = http.createServer((req, res) => {
        const origin = req.headers.origin;
        if (origin && isAllowedCorsOrigin(origin)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.setHeader('Access-Control-Allow-Private-Network', 'true');
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/callback')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
          return;
        }
        let body = '';
        req.on('data', (chunk) => {
          if (body.length <= 16_384) body += chunk.toString('utf8');
        });
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            if (!payload || payload.state !== stateToken) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'Invalid pairing state token' }));
              return;
            }
            const saved = applyPairingPayload(payload, env);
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
      }, 10 * 60_000);
      closeTimer.unref?.();
      activeLoopback = server;
      callbackPort = server.address().port;
    } catch {
      callbackPort = null;
    }
  }

  const current = loadSessionState(env) || {};
  current.pending = {
    sessionAddress,
    privateKey,
    state: stateToken,
    createdAt: Math.floor(Date.now() / 1000),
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
