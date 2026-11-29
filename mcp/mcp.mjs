// MCP JSON-RPC 2.0 protocol handler for simbridge.
// Zero external dependencies; works identically over stdio and Streamable HTTP.

const SUPPORTED_VERSIONS = ['2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'list_sms_threads',
    description: 'List SMS conversations on the SIM, newest first, each with its latest message.',
    readOnly: true,
    annotations: { title: 'List SMS threads', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Optional max number of threads to return.' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      const reply = await bridge.command({ cmd: 'sms_threads' });
      let threads = reply.threads ?? [];
      if (typeof args.limit === 'number' && args.limit > 0) threads = threads.slice(0, args.limit);
      return { threads };
    },
  },
  {
    name: 'get_sms_messages',
    description: 'Read messages in one SMS thread, newest first. Use `before` (message id) to page backwards.',
    readOnly: true,
    annotations: { title: 'Get SMS messages', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'Thread id from list_sms_threads (e.g. "t7").' },
        before: { type: 'string', description: 'Optional message id to page backwards from (e.g. "m42").' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max messages to return (1-200).' },
      },
      required: ['thread'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      const cmd = { cmd: 'sms_messages', thread: String(args.thread), limit: Math.min(Math.max(Number(args.limit ?? 50), 1), 200) };
      if (args.before) cmd.before = String(args.before);
      const reply = await bridge.command(cmd);
      return { messages: reply.messages ?? [] };
    },
  },
  {
    name: 'wait_for_sms',
    description: 'Wait for a new incoming SMS on the SIM (useful for OTPs or verification codes). Returns the matching message or timed_out: true.',
    readOnly: true,
    annotations: { title: 'Wait for incoming SMS', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Optional sender phone number to filter by.' },
        contains: { type: 'string', description: 'Optional case-insensitive substring the SMS body must contain.' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 300, default: 60, description: 'How long to wait in seconds (default 60, max 300).' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      const timeoutSeconds = Math.min(Math.max(Number(args.timeout_seconds ?? 60), 1), 300);
      const message = await bridge.waitForSms({
        from: args.from ? String(args.from) : undefined,
        contains: args.contains ? String(args.contains) : undefined,
        timeoutMs: timeoutSeconds * 1000,
      });
      return message ? { timed_out: false, message } : { timed_out: true };
    },
  },
  {
    name: 'mark_sms_read',
    description: 'Mark received messages in an SMS thread as read.',
    readOnly: false,
    annotations: { title: 'Mark SMS thread read', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'Thread id from list_sms_threads.' },
      },
      required: ['thread'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.command({ cmd: 'sms_read', thread: String(args.thread) });
      return { ok: true, thread: String(args.thread) };
    },
  },
  {
    name: 'send_sms',
    description: 'Send a real SMS text message from the phone SIM. Only phone numbers (optional leading +, 3-20 digits) are accepted.',
    readOnly: false,
    annotations: { title: 'Send SMS', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Destination phone number (e.g. "+15550100123").' },
        text: { type: 'string', description: 'Message text (non-empty, max 1530 chars).' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      const reply = await bridge.command({ cmd: 'sms_send', to: String(args.to), text: String(args.text) });
      return { ok: true, id: reply.id };
    },
  },
  {
    name: 'list_calls',
    description: 'List the phone call history, newest first, including missed and rejected calls.',
    readOnly: true,
    annotations: { title: 'List call history', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max call records to return (1-200).' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 200);
      const reply = await bridge.command({ cmd: 'calls', limit });
      return { calls: reply.calls ?? [] };
    },
  },
  {
    name: 'get_call_status',
    description: 'Check whether a call is currently ringing, dialing, or active on the SIM.',
    readOnly: true,
    annotations: { title: 'Get active call status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async run(bridge) {
      await bridge.connect();
      return { connected: bridge.connected, call: bridge.callState };
    },
  },
  {
    name: 'dial_call',
    description: 'Place an outbound phone call from the SIM. Only phone numbers (optional leading +, 3-20 digits) are accepted.',
    readOnly: false,
    annotations: { title: 'Dial phone call', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'Phone number to dial (e.g. "+15550100123").' },
      },
      required: ['number'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.command({ cmd: 'dial', number: String(args.number) });
      return { ok: true, number: String(args.number) };
    },
  },
  {
    name: 'answer_call',
    description: 'Answer the currently ringing incoming call.',
    readOnly: false,
    annotations: { title: 'Answer incoming call', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Call id (e.g. "c1"). Omit to answer the currently ringing call.' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.connect();
      const id = args.id ? String(args.id) : bridge.callState?.id;
      if (!id) throw new Error('no_such_call');
      await bridge.command({ cmd: 'answer', id });
      return { ok: true, id };
    },
  },
  {
    name: 'hangup_call',
    description: 'Hang up the active call or decline a ringing call.',
    readOnly: false,
    annotations: { title: 'Hang up call', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Call id (e.g. "c1"). Omit to hang up the current call.' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.connect();
      const id = args.id ? String(args.id) : bridge.callState?.id;
      if (!id) throw new Error('no_such_call');
      await bridge.command({ cmd: 'hangup', id });
      return { ok: true, id };
    },
  },
  {
    name: 'send_dtmf',
    description: 'Send DTMF keypad tones (0-9, *, #) on the active call.',
    readOnly: false,
    annotations: { title: 'Send DTMF tones', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        digits: { type: 'string', description: 'Digits to send (0-9, *, #, max 32).' },
        id: { type: 'string', description: 'Call id. Omit to use the active call.' },
      },
      required: ['digits'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.connect();
      const id = args.id ? String(args.id) : bridge.callState?.id;
      if (!id) throw new Error('no_such_call');
      await bridge.command({ cmd: 'dtmf', id, digits: String(args.digits) });
      return { ok: true, id, digits: String(args.digits) };
    },
  },
  {
    name: 'list_contacts',
    description: 'List saved contacts on the phone (name and number).',
    readOnly: true,
    annotations: { title: 'List contacts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive filter on contact name or number.' },
      },
      additionalProperties: false,
    },
    async run(bridge, args) {
      const reply = await bridge.command({ cmd: 'contacts' });
      let contacts = reply.contacts ?? [];
      if (args.query) {
        const q = String(args.query).toLowerCase();
        contacts = contacts.filter(
          (c) => String(c.name ?? '').toLowerCase().includes(q) || String(c.number ?? '').toLowerCase().includes(q),
        );
      }
      return { contacts };
    },
  },
  {
    name: 'save_contact',
    description: 'Save or rename a contact for a phone number in the phone address book.',
    readOnly: false,
    annotations: { title: 'Save contact', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'Phone number.' },
        name: { type: 'string', description: 'Contact name (1-100 chars).' },
      },
      required: ['number', 'name'],
      additionalProperties: false,
    },
    async run(bridge, args) {
      await bridge.command({ cmd: 'contact_save', number: String(args.number), name: String(args.name) });
      return { ok: true, number: String(args.number), name: String(args.name) };
    },
  },
];

function ok(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function err(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/**
 * Create an MCP JSON-RPC 2.0 request handler backed by a SimbridgeClient.
 * @param {import('./bridge.mjs').SimbridgeClient} bridge
 * @param {{ readOnly?: boolean }} [options]
 */
export function createMcpHandler(bridge, { readOnly = false } = {}) {
  const activeTools = readOnly ? TOOLS.filter((t) => t.readOnly) : TOOLS;
  const byName = new Map(activeTools.map((t) => [t.name, t]));

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return err(msg?.id, -32600, 'Invalid JSON-RPC 2.0 request');
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'simbridge', version: '0.1.0' },
      });
    }

    if (method === 'ping') {
      return ok(id, {});
    }

    if (method === 'tools/list') {
      return ok(id, {
        tools: activeTools.map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          inputSchema,
          annotations,
        })),
      });
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const tool = byName.get(name);
      if (!tool) {
        return err(id, -32602, `Unknown tool: ${name}`);
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const data = await tool.run(bridge, args);
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        });
      } catch (e) {
        return ok(id, {
          content: [{ type: 'text', text: `Error: ${e?.message ?? String(e)}` }],
          isError: true,
        });
      }
    }

    if (isNotification) return null;
    return err(id, -32601, `Method not found: ${method}`);
  };
}
