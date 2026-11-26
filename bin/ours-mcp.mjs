#!/usr/bin/env node
/**
 * OURS (https://ours.meme) Official Stdio-to-Streamable-HTTP MCP Bridge
 * Forwards JSON-RPC 2.0 MCP messages over stdio to https://devapi.ours.meme/api/mcp (48 tools).
 * Zero external dependencies; never touches wallet private keys.
 */
import readline from 'node:readline';

const ENDPOINT = process.env.OURS_MCP_URL || 'https://devapi.ours.meme/api/mcp';
const API_KEY = process.env.OURS_API_KEY || '';

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'
    );
    return;
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (API_KEY) {
    headers['X-API-Key'] = API_KEY;
  }

  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
    });
    const text = await res.text();
    if (!text.trim()) return;

    // Handle SSE framing if returned, otherwise raw JSON-RPC response
    if (text.startsWith('event:') || text.includes('\ndata:')) {
      for (const row of text.split('\n')) {
        if (row.startsWith('data:')) {
          const payload = row.slice(5).trim();
          if (payload) process.stdout.write(payload + '\n');
        }
      }
    } else {
      process.stdout.write(text.trim() + '\n');
    }
  } catch (err) {
    if (parsed && parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32603, message: err instanceof Error ? err.message : 'Upstream MCP error' },
        }) + '\n'
      );
    }
  }
});
