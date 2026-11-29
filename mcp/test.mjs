import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { normalizeNumber, numbersMatch, SimbridgeClient } from './bridge.mjs';
import { createMcpHandler } from './mcp.mjs';
import { startStdio, startHttp } from './server.mjs';

/** Minimal in-memory WebSocket double that speaks the simbridge /v0 JSON protocol. */
class FakeWebSocket extends EventTarget {
  static lastInstance = null;
  static handler = null;

  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.binaryType = 'arraybuffer';
    this.sent = [];
    FakeWebSocket.lastInstance = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data) {
    this.sent.push(data);
    if (typeof data !== 'string') return;
    const msg = JSON.parse(data);
    const reply = FakeWebSocket.handler?.(msg, this);
    if (reply) {
      queueMicrotask(() => this.emitMessage(JSON.stringify(reply)));
    }
  }

  emitMessage(data) {
    const ev = new Event('message');
    ev.data = data;
    this.dispatchEvent(ev);
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

test('normalizeNumber and numbersMatch handle country codes, punctuation and sender IDs', () => {
  assert.equal(normalizeNumber('+91 55501-00123'), '+915550100123');
  assert.equal(numbersMatch('+915550100123', '05550100123'), true);
  assert.equal(numbersMatch('+915550100123', '55501 00123'), true);
  assert.equal(numbersMatch('+915550100123', '+915550100999'), false);
  assert.equal(numbersMatch('', '+915550100123'), false);
  assert.equal(numbersMatch('AX-HDFCBK', 'hdfcbk'), true);
  assert.equal(numbersMatch('AX-HDFCBK', 'ICICIB'), false);
  assert.equal(numbersMatch('AX-HDFCBK', '+915550100123'), false);
});

test('MCP initialize, tools/list, read-only mode, and tool calls work end to end', async () => {
  FakeWebSocket.handler = (msg) => {
    switch (msg.cmd) {
      case 'sms_threads':
        return {
          ref: msg.ref,
          ok: true,
          threads: [
            { id: 'm2', thread: 't1', number: '+15550100123', text: 'Your OTP is 482910', at: 1795000002, out: false, read: false },
            { id: 'm1', thread: 't2', number: '+15550100456', text: 'Hey', at: 1795000001, out: true, read: true },
          ],
        };
      case 'sms_messages':
        return { ref: msg.ref, ok: true, messages: [{ id: 'm2', thread: msg.thread, text: 'Your OTP is 482910' }] };
      case 'sms_send':
        return { ref: msg.ref, ok: true, id: 'm99' };
      case 'calls':
        return { ref: msg.ref, ok: true, calls: [{ id: 'h1', number: '+15550100123', direction: 'in', missed: true, at: 1795000000, duration: 0 }] };
      case 'contacts':
        return {
          ref: msg.ref,
          ok: true,
          contacts: [
            { name: 'Ada Lovelace', number: '+15550100123' },
            { name: 'Grace Hopper', number: '+15550100456' },
          ],
        };
      case 'answer':
      case 'hangup':
      case 'dtmf':
      case 'dial':
      case 'sms_read':
      case 'contact_save':
        return { ref: msg.ref, ok: true };
      default:
        return { ref: msg.ref, ok: false, error: 'unknown_command' };
    }
  };

  const bridge = new SimbridgeClient({ url: 'wss://sim.example.com', token: 'secret-token-123456', WebSocketImpl: FakeWebSocket });
  const full = createMcpHandler(bridge);
  const ro = createMcpHandler(bridge, { readOnly: true });

  const init = await full({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'simbridge');

  const fullList = await full({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const roList = await ro({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.ok(fullList.result.tools.some((t) => t.name === 'send_sms'));
  assert.ok(!roList.result.tools.some((t) => t.name === 'send_sms'));
  assert.ok(roList.result.tools.every((t) => t.annotations.readOnlyHint === true));

  const threadsRes = await full({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_sms_threads', arguments: { limit: 1 } } });
  assert.equal(threadsRes.result.structuredContent.threads.length, 1);
  assert.equal(threadsRes.result.structuredContent.threads[0].thread, 't1');

  const contactsRes = await full({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_contacts', arguments: { query: 'ada' } } });
  assert.deepEqual(contactsRes.result.structuredContent.contacts, [{ name: 'Ada Lovelace', number: '+15550100123' }]);

  const sendRes = await full({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'send_sms', arguments: { to: '+15550100123', text: 'hi' } } });
  assert.deepEqual(sendRes.result.structuredContent, { ok: true, id: 'm99' });

  // Simulate ringing call event and answer_call without explicit id
  FakeWebSocket.lastInstance.emitMessage(JSON.stringify({ event: 'call', id: 'c7', state: 'ringing', direction: 'in', number: '+15550100123' }));
  const statusRes = await full({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_call_status', arguments: {} } });
  assert.equal(statusRes.result.structuredContent.call.id, 'c7');
  assert.equal(statusRes.result.structuredContent.call.state, 'ringing');

  const answerRes = await full({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'answer_call', arguments: {} } });
  assert.deepEqual(answerRes.result.structuredContent, { ok: true, id: 'c7' });

  // Simulate call ended
  FakeWebSocket.lastInstance.emitMessage(JSON.stringify({ event: 'call', id: 'c7', state: 'ended', reason: 'local' }));
  const statusAfter = await full({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_call_status', arguments: {} } });
  assert.equal(statusAfter.result.structuredContent.call, null);

  // wait_for_sms matches incoming SMS event with loose number match + substring
  const waitPromise = full({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'wait_for_sms', arguments: { from: '05550100123', contains: 'otp', timeout_seconds: 5 } },
  });
  setTimeout(() => {
    FakeWebSocket.lastInstance.emitMessage(
      JSON.stringify({ event: 'sms', id: 'm50', thread: 't1', number: '+15550100123', text: 'Your OTP is 991122', at: 1795000010, out: false, read: false }),
    );
  }, 20);
  const waitRes = await waitPromise;
  assert.equal(waitRes.result.structuredContent.timed_out, false);
  assert.equal(waitRes.result.structuredContent.message.text, 'Your OTP is 991122');

  bridge.close();
});

test('stdio and Streamable HTTP transports handle JSON-RPC and bearer auth', async () => {
  FakeWebSocket.handler = (msg) => ({ ref: msg.ref, ok: true, contacts: [] });
  const bridge = new SimbridgeClient({ url: 'wss://sim.example.com', token: 'secret-token-123456', WebSocketImpl: FakeWebSocket });
  const handler = createMcpHandler(bridge);

  // stdio roundtrip
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (chunk) => lines.push(...chunk.toString('utf8').split('\n').filter(Boolean)));
  startStdio(handler, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(JSON.parse(lines[0]).id, 1);
  assert.deepEqual(JSON.parse(lines[0]).result, {});
  input.end();

  // HTTP roundtrip + bearer auth
  const server = await startHttp(handler, { host: '127.0.0.1', port: 0, authToken: 'top-secret' });
  const { port } = server.address();
  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauth.status, 401);

    const auth = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer top-secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(auth.status, 200);
    const body = await auth.json();
    assert.equal(body.id, 2);
    assert.deepEqual(body.result, {});

    const fromBrowser = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: 'Bearer top-secret', origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(fromBrowser.status, 403);

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    bridge.close();
  }
});
