#!/usr/bin/env node
// MCP server for simbridge. Runs over stdio by default, or Streamable HTTP with --http [host:port].
//
// Examples:
//   node mcp/server.mjs                              # stdio (reads SIMBRIDGE_URL/TOKEN or secrets/api.env)
//   node mcp/server.mjs --read-only                  # stdio, read-only tools only
//   node mcp/server.mjs --http 127.0.0.1:8089        # Streamable HTTP at POST /mcp
//
// Env vars:
//   SIMBRIDGE_URL         Bridge URL (e.g. wss://sim.example.com or ws://100.x.y.z:8088)
//   SIMBRIDGE_TOKEN       Bridge API token
//   SIMBRIDGE_READ_ONLY   Set to "1" or "true" to expose read-only tools only
//   SIMBRIDGE_MCP_HTTP    Bind address for HTTP mode (e.g. "127.0.0.1:8089")
//   SIMBRIDGE_MCP_TOKEN   Optional Bearer token required on HTTP /mcp requests

import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadBridgeConfig, SimbridgeClient } from './bridge.mjs';
import { createMcpHandler } from './mcp.mjs';

function sameSecret(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Start the MCP server on stdio (newline-delimited JSON-RPC 2.0). */
export function startStdio(handleMessage, { input = process.stdin, output = process.stdout, onClose } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const response = await handleMessage(parsed);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  });
  rl.on('close', () => onClose?.());
  return rl;
}

/** Start the MCP server over Streamable HTTP (POST /mcp, GET /health). */
export function startHttp(handleMessage, { host = '127.0.0.1', port = 8089, authToken = '' } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    // Browsers send Origin; MCP clients do not. Refusing it stops any web page open on this machine from
    // posting a text/plain request (no CORS preflight) that sends SMS or dials (DNS rebinding included).
    if (req.headers.origin) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Browser requests are not allowed' }));
      return;
    }

    if (authToken) {
      const auth = String(req.headers.authorization ?? '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token || !sameSecret(token, authToken)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, DELETE' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_048_576) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        return;
      }
      chunks.push(chunk);
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => handleMessage(m)))).filter(Boolean);
      if (!replies.length) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(replies));
      return;
    }

    const reply = await handleMessage(body);
    if (!reply) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

function parseHttpBind(spec) {
  if (!spec || spec === 'true' || spec === '1') return { host: '127.0.0.1', port: 8089 };
  const idx = spec.lastIndexOf(':');
  if (idx === -1) return { host: '127.0.0.1', port: Number(spec) || 8089 };
  return { host: spec.slice(0, idx) || '127.0.0.1', port: Number(spec.slice(idx + 1)) || 8089 };
}

async function main() {
  const args = process.argv.slice(2);
  const readOnly = args.includes('--read-only') || /^(1|true)$/i.test(process.env.SIMBRIDGE_READ_ONLY ?? '');
  const httpIdx = args.indexOf('--http');
  const httpSpec =
    httpIdx !== -1
      ? args[httpIdx + 1] && !args[httpIdx + 1].startsWith('--')
        ? args[httpIdx + 1]
        : '127.0.0.1:8089'
      : process.env.SIMBRIDGE_MCP_HTTP || '';

  const cfg = loadBridgeConfig();
  const bridge = new SimbridgeClient(cfg);
  const handleMessage = createMcpHandler(bridge, { readOnly });

  // Connect eagerly in the background so call/SMS events are tracked immediately.
  bridge.connect().catch((err) => {
    process.stderr.write(`simbridge-mcp: initial connect failed (${err.message}); will retry\n`);
  });

  if (httpSpec) {
    const { host, port } = parseHttpBind(httpSpec);
    const authToken = process.env.SIMBRIDGE_MCP_TOKEN ?? '';
    const server = await startHttp(handleMessage, { host, port, authToken });
    const addr = server.address();
    process.stderr.write(`simbridge-mcp listening on http://${addr.address}:${addr.port}/mcp${readOnly ? ' (read-only)' : ''}\n`);
    const shutdown = () => {
      bridge.close();
      server.close(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else {
    startStdio(handleMessage, {
      onClose: () => {
        bridge.close();
        process.exit(0);
      },
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`simbridge-mcp: ${err.message}\n`);
    process.exit(1);
  });
}
