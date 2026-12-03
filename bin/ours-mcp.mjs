#!/usr/bin/env node
/**
 * OURS (https://ours.meme) Official Stdio-to-Streamable-HTTP MCP Bridge + 0-Gas Session Executor
 * - Forwards all 48 upstream MCP tools over Streamable HTTP (auto-injecting paired `mpk_*` API key when present).
 * - Augments `tools/list` and handles `tools/call` locally for 8 non-custodial TradingSession tools
 *   (`ours_session_status`, `ours_pair_start`, `ours_pair_complete`, `ours_set_guardrails`,
 *    `ours_open_position`, `ours_close_position`, `ours_set_tp_sl`, `ours_cancel_orders`).
 * - Zero external npm dependencies; never touches main wallet private keys.
 */
import readline from 'node:readline';
import { LOCAL_TOOLS, LOCAL_TOOL_NAMES, handleLocalToolCall } from '../lib/executor.mjs';
import { loadSessionState } from '../lib/session-store.mjs';

const ENDPOINT = process.env.OURS_MCP_URL || 'https://devapi.ours.meme/api/mcp';
const TIMEOUT_MS = Math.max(1_000, Number(process.env.OURS_MCP_TIMEOUT_MS) || 30_000);

function resolveEffectiveApiKey() {
  if (process.env.OURS_API_KEY) return process.env.OURS_API_KEY;
  const saved = loadSessionState(process.env);
  return saved?.apiKey || '';
}

function hasValidId(msg) {
  return Boolean(msg && typeof msg === 'object' && (typeof msg.id === 'string' || typeof msg.id === 'number'));
}

function replyError(parsed, code, message) {
  const cleanMsg = String(message || 'Upstream MCP error').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (Array.isArray(parsed)) {
    const errs = parsed
      .filter(hasValidId)
      .map((item) => ({ jsonrpc: '2.0', id: item.id, error: { code, message: cleanMsg } }));
    if (errs.length > 0) {
      process.stdout.write(JSON.stringify(errs) + '\n');
    } else {
      process.stderr.write(`[ours-mcp] ${code}: ${cleanMsg}\n`);
    }
    return;
  }
  if (hasValidId(parsed)) {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: { code, message: cleanMsg } }) + '\n'
    );
  } else {
    process.stderr.write(`[ours-mcp] ${code}: ${cleanMsg}\n`);
  }
}

function augmentToolsListIfNeeded(obj, parsedReq) {
  const isListSingle =
    parsedReq && !Array.isArray(parsedReq) && parsedReq.method === 'tools/list' && obj && !Array.isArray(obj) && Array.isArray(obj.result?.tools);
  if (!isListSingle) return obj;
  const existing = new Set(obj.result.tools.map((t) => t?.name));
  const merged = [...LOCAL_TOOLS.filter((t) => !existing.has(t.name)), ...obj.result.tools];
  return { ...obj, result: { ...obj.result, tools: merged } };
}

function writeValidatedJsonRpc(raw, parsedReq) {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    replyError(parsedReq, -32603, `Non-JSON response from upstream: ${raw.slice(0, 120)}`);
    return;
  }
  const isValidSingle = (x) =>
    Boolean(x && typeof x === 'object' && x.jsonrpc === '2.0' && ('result' in x || 'error' in x || 'method' in x));
  const isRpc = Array.isArray(obj) ? obj.length > 0 && obj.every(isValidSingle) : isValidSingle(obj);
  if (!isRpc) {
    const msg =
      (obj && typeof obj === 'object' && (obj.msg || obj.message || obj.error)) || 'Unexpected upstream payload';
    replyError(parsedReq, -32000, typeof msg === 'string' ? msg : JSON.stringify(msg));
    return;
  }
  const finalObj = augmentToolsListIfNeeded(obj, parsedReq);
  process.stdout.write(JSON.stringify(finalObj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let pending = 0;
let stdinClosed = false;
let localSerialQueue = Promise.resolve();

function enqueueSerial(fn) {
  const next = localSerialQueue.then(fn, fn);
  localSerialQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function maybeFinish() {
  if (stdinClosed && pending === 0) {
    process.exitCode = process.exitCode || 0;
  }
}

rl.on('close', () => {
  stdinClosed = true;
  maybeFinish();
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stderr.write('[ours-mcp] Ignored malformed JSON line on stdin\n');
    return;
  }

  // Handle local 0-Gas TradingSession tools directly (serialized via mutex queue) without round-tripping private session state
  if (
    parsed &&
    !Array.isArray(parsed) &&
    parsed.method === 'tools/call' &&
    parsed.params &&
    LOCAL_TOOL_NAMES.has(parsed.params.name)
  ) {
    pending++;
    await enqueueSerial(async () => {
      try {
        const data = await handleLocalToolCall(parsed.params.name, parsed.params.arguments || {}, {
          mcpEndpoint: ENDPOINT,
          env: process.env,
        });
        if (hasValidId(parsed)) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
                structuredContent: data,
              },
            }) + '\n'
          );
        }
      } catch (err) {
        if (hasValidId(parsed)) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
              },
            }) + '\n'
          );
        }
      } finally {
        pending--;
        maybeFinish();
      }
    });
    return;
  }

  const apiKey = resolveEffectiveApiKey();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  pending++;
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(text);
        const reason = errJson?.msg || errJson?.message || errJson?.error?.message || errJson?.error;
        if (reason) detail += `: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`;
      } catch {
        const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (snippet) detail += `: ${snippet}`;
      }
      const rpcCode = res.status === 401 || res.status === 403 ? -32001 : res.status === 429 ? -32029 : -32603;
      replyError(parsed, rpcCode, detail);
      return;
    }

    if (!text.trim()) return;

    if (text.startsWith('event:') || text.includes('\ndata:')) {
      for (const row of text.split('\n')) {
        if (row.startsWith('data:')) {
          const payload = row.slice(5).trim();
          if (payload) writeValidatedJsonRpc(payload, parsed);
        }
      }
    } else {
      writeValidatedJsonRpc(text.trim(), parsed);
    }
  } catch (err) {
    replyError(parsed, -32603, err instanceof Error ? err.message : 'Upstream MCP network error');
  } finally {
    pending--;
    maybeFinish();
  }
});
