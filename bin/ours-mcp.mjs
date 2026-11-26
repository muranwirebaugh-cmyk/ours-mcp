#!/usr/bin/env node
/**
 * OURS (https://ours.meme) Official Stdio-to-Streamable-HTTP MCP Bridge
 * Forwards JSON-RPC 2.0 MCP messages over stdio to the OURS MCP HTTP endpoint (48 tools).
 * Zero external dependencies; never touches wallet private keys.
 */
import readline from 'node:readline';

const ENDPOINT = process.env.OURS_MCP_URL || 'https://devapi.ours.meme/api/mcp';
const API_KEY = process.env.OURS_API_KEY || '';
const TIMEOUT_MS = Math.max(1_000, Number(process.env.OURS_MCP_TIMEOUT_MS) || 30_000);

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
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let pending = 0;
let stdinClosed = false;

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

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (API_KEY) {
    headers['X-API-Key'] = API_KEY;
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
