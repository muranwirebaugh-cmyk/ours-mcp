import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '../bin/ours-mcp.mjs');

function runBridge(lines, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdoutLines: stdout.split('\n').filter(Boolean),
        stderr,
      });
    });
    for (const l of lines) {
      child.stdin.write((typeof l === 'string' ? l : JSON.stringify(l)) + '\n');
    }
    child.stdin.end();
  });
}

test('ours-mcp stdio bridge handles 200 JSON-RPC, SSE, 401/429/502 non-JSON-RPC, Batch, and Notifications cleanly', async (t) => {
  let mode = 'ok';
  let capturedApiKey = '';

  const server = http.createServer((req, res) => {
    capturedApiKey = req.headers['x-api-key'] || '';
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (mode === '401-nestjs') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, msg: 'Invalid API Key', data: null }));
        return;
      }
      if (mode === '429-throttle') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 429, message: 'Too Many Requests' }));
        return;
      }
      if (mode === '502-html') {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        res.end('<html>\n<head><title>502 Bad Gateway</title></head>\n<body><h1>Bad Gateway</h1></body>\n</html>');
        return;
      }
      if (mode === 'sse') {
        const parsed = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { ok: true } })}\n\n`);
        return;
      }
      const parsed = JSON.parse(body);
      if (parsed && parsed.id === undefined) {
        res.writeHead(202);
        res.end('');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2024-11-05' } }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/api/mcp`;

  // 1. Standard 200 JSON-RPC + API key header + notification
  mode = 'ok';
  const r1 = await runBridge(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ],
    { OURS_MCP_URL: url, OURS_API_KEY: 'mpk_test_123' }
  );
  assert.equal(r1.code, 0);
  assert.equal(capturedApiKey, 'mpk_test_123');
  assert.equal(r1.stdoutLines.length, 1);
  assert.deepEqual(JSON.parse(r1.stdoutLines[0]), {
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: '2024-11-05' },
  });

  // 2. HTTP 401 NestJS non-JSON-RPC wrapper -> converted to valid JSON-RPC error with matching id; notifications emit nothing to stdout
  mode = '401-nestjs';
  const r2 = await runBridge(
    [
      { jsonrpc: '2.0', id: 42, method: 'tools/call', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ],
    { OURS_MCP_URL: url, OURS_API_KEY: 'bad_key' }
  );
  assert.equal(r2.stdoutLines.length, 1);
  const err401 = JSON.parse(r2.stdoutLines[0]);
  assert.equal(err401.jsonrpc, '2.0');
  assert.equal(err401.id, 42);
  assert.equal(err401.error.code, -32001);
  assert.match(err401.error.message, /HTTP 401: Invalid API Key/);

  // 3. HTTP 502 multi-line HTML -> single-line valid JSON-RPC error (never corrupts stdout with raw HTML)
  mode = '502-html';
  const r3 = await runBridge([{ jsonrpc: '2.0', id: 'req-9', method: 'ping' }], { OURS_MCP_URL: url });
  assert.equal(r3.stdoutLines.length, 1);
  const err502 = JSON.parse(r3.stdoutLines[0]);
  assert.equal(err502.id, 'req-9');
  assert.equal(err502.error.code, -32603);
  assert.match(err502.error.message, /HTTP 502: 502 Bad Gateway/);

  // 4. JSON-RPC Batch on 429 throttle -> returns JSON-RPC error array for items with id
  mode = '429-throttle';
  const r4 = await runBridge(
    [
      [
        { jsonrpc: '2.0', id: 'a', method: 'tools/list' },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
        { jsonrpc: '2.0', id: 'b', method: 'ping' },
      ],
    ],
    { OURS_MCP_URL: url }
  );
  assert.equal(r4.stdoutLines.length, 1);
  const batchErr = JSON.parse(r4.stdoutLines[0]);
  assert.equal(Array.isArray(batchErr), true);
  assert.equal(batchErr.length, 2);
  assert.equal(batchErr[0].id, 'a');
  assert.equal(batchErr[0].error.code, -32029);
  assert.equal(batchErr[1].id, 'b');

  // 5. SSE framing + malformed stdin ignored without emitting id:null to stdout
  mode = 'sse';
  const r5 = await runBridge(['not-json-at-all', { jsonrpc: '2.0', id: 7, method: 'ping' }], { OURS_MCP_URL: url });
  assert.equal(r5.stdoutLines.length, 1);
  assert.deepEqual(JSON.parse(r5.stdoutLines[0]), { jsonrpc: '2.0', id: 7, result: { ok: true } });
  assert.match(r5.stderr, /Ignored malformed JSON/);
});
