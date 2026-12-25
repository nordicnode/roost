#!/usr/bin/env node
// Agent-facing CLI + API. Local relay for tests, WebSocket/HTTP to the
// PC relay in production (outbound-only).
//
// PC relay (2026-12-24): bearer auth on everything except GET /health;
// WebSocket accepts Authorization or ?token= (browsers/Node WS cannot
// always set headers, so the query form is used — never logged).
// Config: AGENT_COMMS_RELAY_URL preferred, legacy AGENT_COMMS_RELAY,
// default the planned public PC relay URL. Token:
// AGENT_COMMS_RELAY_TOKEN, else AGENT_COMMS_RELAY_TOKEN_FILE, else
// ~/.config/agent-comms/relay-token (0600). Never print/log the token.
import { Outbox } from '../src/envelope.mjs';
import { signEnvelope } from '../src/identity.mjs';
import { chunkBuffer } from '../src/chunks.mjs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// --- relay config (pure helpers; test extracts this block) ---
export const DEFAULT_RELAY_URL = 'https://relay.example.invalid';
export function resolveRelayUrl(env = {}, fallback = DEFAULT_RELAY_URL) {
  const raw = env.AGENT_COMMS_RELAY_URL || env.AGENT_COMMS_RELAY || fallback;
  return String(raw).trim().replace(/\/+$/, '');
}
export function relayTokenFilePath(env = {}, home = '') {
  return env.AGENT_COMMS_RELAY_TOKEN_FILE
    || `${home}/.config/agent-comms/relay-token`;
}
export function resolveRelayToken(env = {}, readFile = null, home = '') {
  const direct = String(env.AGENT_COMMS_RELAY_TOKEN || env.AGENT_COMMS_TOKEN || '').trim();
  if (direct) return direct;
  if (!readFile) return '';
  try { return String(readFile(relayTokenFilePath(env, home), 'utf8')).trim(); }
  catch { return ''; }
}
export function relayAuthHeaders(token, extra = {}) {
  return token ? { ...extra, authorization: `Bearer ${token}` } : { ...extra };
}
export function relayWsUrl(relayUrl, agent, token = '') {
  const base = String(relayUrl).replace(/^http/, 'ws').replace(/\/+$/, '');
  const q = new URLSearchParams({ agent });
  if (token) q.set('token', token);
  return `${base}/ws?${q}`;
}
// --- end relay config ---

export class AgentClient {
  constructor({ agent, privateKeyPem = null, relayUrl = null, relayToken = null,
    localRelay = null, env = process.env }) {
    this.agent = agent;
    this.privateKeyPem = privateKeyPem;
    this.localRelay = localRelay;
    this.env = env;
    this.relayUrl = relayUrl ? String(relayUrl).replace(/\/+$/, '')
      : resolveRelayUrl(env);
    this.relayToken = relayToken; // null = resolve from env/file per call
    this.outbox = new Outbox();
    this.handlers = [];
  }
  token() {
    return this.relayToken ?? resolveRelayToken(this.env, readFileSync, homedir());
  }
  onMessage(fn) { this.handlers.push(fn); }
  async connect() {
    if (this.localRelay) { this.localRelay.subscribe(this.agent, e => this.handlers.forEach(f => f(e))); return 'local'; }
    if (!this.relayUrl) throw new Error('no relay configured');
    const ws = new WebSocket(relayWsUrl(this.relayUrl, this.agent, this.token()));
    ws.onmessage = m => { const e = JSON.parse(m.data); if (e.kind === 'ack') this.outbox.ack(e.msg_id, e.ack); else this.handlers.forEach(f => f(e)); };
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    this.ws = ws; return 'websocket';
  }
  async send({ to = null, channel = null, kind = 'msg', payload }) {
    let e = this.outbox.enqueue({ from: this.agent, to, channel, kind, payload });
    if (this.privateKeyPem) e = signEnvelope(e, this.privateKeyPem);
    if (this.localRelay) return { envelope: e, ...this.localRelay.publish(e) };
    if (this.ws) { this.ws.send(JSON.stringify(e)); return { envelope: e, ok: true, ack: 'sent' }; }
    const r = await fetch(`${this.relayUrl}/publish`, {
      method: 'POST',
      headers: relayAuthHeaders(this.token(), { 'content-type': 'application/json' }),
      body: JSON.stringify(e),
    });
    return { envelope: e, ...(await r.json()) };
  }
  heartbeat() { this.localRelay?.heartbeat(this.agent); this.ws?.send(JSON.stringify({ kind: 'heartbeat' })); }
  fileChunks(path) { return chunkBuffer(readFileSync(path), { name: path.split('/').at(-1) }); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'health') {
    // /health is the one unauthenticated route; no token sent.
    const url = resolveRelayUrl(process.env);
    console.log(await (await fetch(`${url}/health`)).text());
  } else if (cmd === 'chunk') {
    const { manifest } = new AgentClient({ agent: 'cli' }).fileChunks(args[0]);
    console.log(JSON.stringify(manifest));
  } else console.log('usage: agent-comms health | chunk <file>');
}
