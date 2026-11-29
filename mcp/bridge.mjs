// Persistent WebSocket client for the simbridge /v0 API.
// Tracks live call state, correlates command replies by `ref`, and notifies listeners of incoming SMS/call events.
import { existsSync, readFileSync } from 'node:fs';

/** Normalize a phone number for loose matching (keep digits and optional leading +). */
export function normalizeNumber(raw) {
  const trimmed = String(raw ?? '').trim();
  const plus = trimmed.startsWith('+') ? '+' : '';
  const digits = trimmed.replace(/\D/g, '');
  return digits ? `${plus}${digits}` : '';
}

/**
 * True when two phone numbers match either exactly or by their last 10 digits (e.g. 099... vs +9199...).
 * Sender IDs with letters (bank and OTP senders such as "AX-HDFCBK") match case-insensitively by substring.
 */
export function numbersMatch(a, b) {
  const sa = String(a ?? '').trim().toLowerCase();
  const sb = String(b ?? '').trim().toLowerCase();
  if (/[a-z]/.test(sa) || /[a-z]/.test(sb)) return !!sa && !!sb && (sa.includes(sb) || sb.includes(sa));
  const na = normalizeNumber(a);
  const nb = normalizeNumber(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const da = na.replace(/^\+/, '');
  const db = nb.replace(/^\+/, '');
  return da.length >= 10 && db.length >= 10 && da.slice(-10) === db.slice(-10);
}

/**
 * Load simbridge connection config from environment variables, falling back to `secrets/api.env`.
 * Env vars: SIMBRIDGE_URL (e.g. wss://sim.example.com or ws://100.x.y.z:8088) and SIMBRIDGE_TOKEN.
 */
export function loadBridgeConfig(env = process.env, envFile = new URL('../secrets/api.env', import.meta.url)) {
  let fileEnv = {};
  try {
    if (existsSync(envFile)) {
      fileEnv = Object.fromEntries(
        readFileSync(envFile, 'utf8')
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#') && line.includes('='))
          .map((line) => {
            const idx = line.indexOf('=');
            return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
          }),
      );
    }
  } catch {
    // Ignore unreadable fallback file; env vars may still provide everything.
  }

  const rawUrl = env.SIMBRIDGE_URL || fileEnv.URL || (fileEnv.BIND && fileEnv.PORT ? `ws://${fileEnv.BIND}:${fileEnv.PORT}` : '');
  const token = env.SIMBRIDGE_TOKEN || fileEnv.TOKEN || '';
  if (!rawUrl) throw new Error('Missing SIMBRIDGE_URL (or URL / BIND+PORT in secrets/api.env)');
  if (!token) throw new Error('Missing SIMBRIDGE_TOKEN (or TOKEN in secrets/api.env)');

  const url = rawUrl.replace(/\/+$/, '').replace(/\/v0$/, '');
  return { url, token };
}

export class SimbridgeClient {
  #url;
  #token;
  #ws = null;
  #connecting = null;
  #closed = false;
  #reconnectTimer = null;
  #backoffMs = 500;
  #nextRef = 1;
  #pending = new Map();
  #callState = null;
  #eventListeners = new Set();
  #WebSocketImpl;

  constructor({ url, token, WebSocketImpl = globalThis.WebSocket }) {
    if (!url || !token) throw new Error('SimbridgeClient requires url and token');
    this.#url = url.replace(/\/+$/, '').replace(/\/v0$/, '');
    this.#token = token;
    this.#WebSocketImpl = WebSocketImpl;
  }

  get connected() {
    return this.#ws !== null && this.#ws.readyState === 1;
  }

  get callState() {
    return this.#callState ? { ...this.#callState } : null;
  }

  onEvent(listener) {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  /** Open the WebSocket (or return the in-flight connect promise). */
  connect(timeoutMs = 10_000) {
    if (this.connected) return Promise.resolve();
    if (this.#connecting) return this.#connecting;
    this.#closed = false;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }

    const wsUrl = `${this.#url}/v0?token=${encodeURIComponent(this.#token)}`;
    this.#connecting = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        this.#connecting = null;
        reject(new Error(`Timed out connecting to simbridge at ${this.#url}`));
      }, timeoutMs);

      const ws = new this.#WebSocketImpl(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.#ws = ws;

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#connecting = null;
        this.#backoffMs = 500;
        resolve();
      });

      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return; // ignore binary PCM audio frames
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.ref !== undefined && this.#pending.has(msg.ref)) {
          const entry = this.#pending.get(msg.ref);
          this.#pending.delete(msg.ref);
          clearTimeout(entry.timer);
          if (msg.ok === false) {
            entry.reject(new Error(msg.error || 'simbridge command failed'));
          } else {
            entry.resolve(msg);
          }
          return;
        }
        if (msg.event === 'call') {
          this.#callState =
            msg.state === 'ended'
              ? null
              : { ...(this.#callState && this.#callState.id === msg.id ? this.#callState : {}), ...msg };
        }
        if (msg.event) {
          for (const listener of this.#eventListeners) {
            try { listener(msg); } catch {}
          }
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.#connecting = null;
          reject(new Error(`Failed to connect to simbridge at ${this.#url}`));
        }
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.#connecting = null;
          reject(new Error(`Connection to simbridge closed before opening`));
        }
        if (this.#ws === ws) this.#ws = null;
        this.#callState = null;
        for (const [ref, entry] of this.#pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('simbridge connection closed'));
          this.#pending.delete(ref);
        }
        if (!this.#closed) this.#scheduleReconnect();
      });
    });

    return this.#connecting;
  }

  #scheduleReconnect() {
    if (this.#reconnectTimer || this.#closed) return;
    const delay = this.#backoffMs;
    this.#backoffMs = Math.min(this.#backoffMs * 2, 15_000);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#closed) return;
      this.connect().catch(() => {});
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  /** Send one /v0 command and resolve with its reply. */
  async command(payload, timeoutMs = 15_000) {
    await this.connect();
    const ref = this.#nextRef++;
    const body = { ...payload, ref };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(ref);
        reject(new Error(`Timed out waiting for reply to ${payload.cmd}`));
      }, timeoutMs);
      this.#pending.set(ref, { resolve, reject, timer });
      try {
        this.#ws.send(JSON.stringify(body));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(ref);
        reject(err);
      }
    });
  }

  /** Wait for an incoming SMS matching optional `from` and `contains` filters. */
  async waitForSms({ from, contains, timeoutMs = 60_000 } = {}) {
    await this.connect();
    const needle = contains ? String(contains).toLowerCase() : '';
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        off();
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, timeoutMs);
      const off = this.onEvent((msg) => {
        if (msg.event !== 'sms' || msg.out) return;
        if (from && !numbersMatch(msg.number, from)) return;
        if (needle && !String(msg.text ?? '').toLowerCase().includes(needle)) return;
        cleanup();
        resolve(msg);
      });
    });
  }

  close() {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#ws) {
      try { this.#ws.close(); } catch {}
      this.#ws = null;
    }
  }
}
