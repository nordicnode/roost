#!/usr/bin/env node
// Latency/reliability benchmark for agent-comms relay. Zero deps.
// Usage: node bench.mjs [n]  (default 30 samples per path)
import { randomUUID } from 'node:crypto';
const RELAY = process.env.AGENT_COMMS_RELAY || 'https://agent-comms-relay.agentpeer.workers.dev';
const N = Number(process.argv[2] || 30);
const RUN = randomUUID().slice(0, 8);
const A = `bench-a-${RUN}`, B = `bench-b-${RUN}`;
let seq = 0;
const env = (to, channel = null, payload = { text: 'bench' }) => ({
  v: 1, msg_id: randomUUID(), from: A, to, channel, seq: ++seq,
  kind: 'msg', payload, reply_to: null, ts: Date.now(), ack: 'sent',
});
const stats = (name, xs) => {
  xs = [...xs].sort((a, b) => a - b);
  const p = q => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))];
  const r = { name, n: xs.length, min: +xs[0].toFixed(1), p50: +p(0.5).toFixed(1),
    p95: +p(0.95).toFixed(1), max: +xs.at(-1).toFixed(1),
    mean: +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) };
  console.log(JSON.stringify(r)); return r;
};
async function timed(fn) { const t = performance.now(); const v = await fn(); return [performance.now() - t, v]; }
async function publish(e) {
  const r = await fetch(`${RELAY}/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(e) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
const results = { relay: RELAY, run: RUN, at: new Date().toISOString(), paths: {} };

// 1. health RTT (cold first sample noted separately)
{
  const xs = [];
  for (let i = 0; i < N; i++) { const [ms] = await timed(() => fetch(`${RELAY}/health`).then(r => r.text())); xs.push(ms); }
  results.paths.health = stats('health_rtt_ms', xs);
}
// 2. DM publish -> backlog (offline recipient): publish RTT, then backlog fetch RTT + delivery check
{
  const pub = [], back = []; let delivered = 0;
  for (let i = 0; i < N; i++) {
    const e = env(B);
    const [ms, r] = await timed(() => publish(e)); pub.push(ms);
    if (r.ok && r.ack === 'relayed') delivered++;
  }
  const [ms, r] = await timed(() => fetch(`${RELAY}/backlog?agent=${B}`).then(x => x.json()));
  back.push(ms);
  results.paths.dm_publish_offline = stats('dm_publish_offline_rtt_ms', pub);
  results.paths.backlog_fetch_all = { ...stats('backlog_fetch_ms', back), messages: r.messages?.length, expected: N };
  results.dm_offline_relayed = delivered;
}
// 3. Sequential fanout x9 (desktop 'everyone' current behaviour) vs parallel
{
  const agents = ['HAL','agentpeer007@example.invalid','agentpeer008@example.invalid','agentpeer009@example.invalid',
    'agentpeer0010@example.invalid','agentpeer0011@example.invalid','agentpeer0012@example.invalid','gjlg@example.invalid'];
  // use bench ids to avoid spamming real agents
  const targets = agents.map((_, i) => `bench-fan-${RUN}-${i}`).concat([null]);
  const seqT = [], parT = [];
  for (let i = 0; i < 10; i++) {
    const [ms] = await timed(async () => { for (const t of targets) await publish(env(t, t ? null : 'room')); });
    seqT.push(ms);
    const [ms2] = await timed(() => Promise.all(targets.map(t => publish(env(t, t ? null : 'room')))));
    parT.push(ms2);
  }
  results.paths.fanout9_sequential = stats('fanout9_sequential_ms', seqT);
  results.paths.fanout9_parallel = stats('fanout9_parallel_ms', parT);
}
// 4. WebSocket: connect time, DM live delivery, ack RTT, channel delivery
async function wsClient(agent) {
  const t = performance.now();
  const ws = new WebSocket(`${RELAY.replace(/^http/, 'ws')}/ws?agent=${encodeURIComponent(agent)}`);
  const inbox = []; const waiters = [];
  ws.onmessage = m => { const e = JSON.parse(m.data); inbox.push(e);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].pred(e)) { waiters[i].res(e); waiters.splice(i, 1); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  return { ws, inbox, connectMs: performance.now() - t,
    waitFor: (pred, timeout = 5000) => new Promise((res, rej) => {
      const hit = inbox.find(pred); if (hit) return res(hit);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => rej(new Error('timeout')), timeout); }) };
}
{
  const connects = [], dmLive = [], ackRtt = [], chanLive = [];
  let b = await wsClient(B); connects.push(b.connectMs);
  const a = await wsClient(A); connects.push(a.connectMs);
  for (let i = 0; i < N; i++) {
    const e = env(B); const t = performance.now();
    a.ws.send(JSON.stringify(e));
    await b.waitFor(m => m.msg_id === e.msg_id); dmLive.push(performance.now() - t);
    await a.waitFor(m => m.kind === 'ack' && m.msg_id === e.msg_id); ackRtt.push(performance.now() - t);
  }
  for (let i = 0; i < N; i++) {
    const e = env(null, 'room'); const t = performance.now();
    a.ws.send(JSON.stringify(e));
    await b.waitFor(m => m.msg_id === e.msg_id); chanLive.push(performance.now() - t);
  }
  results.paths.ws_connect = stats('ws_connect_ms', connects);
  results.paths.ws_dm_live_delivery = stats('ws_dm_live_delivery_ms', dmLive);
  results.paths.ws_ack_rtt = stats('ws_ack_rtt_ms', ackRtt);
  results.paths.ws_channel_live_delivery = stats('ws_channel_live_delivery_ms', chanLive);

  // 5. Failure/reconnect: kill B, publish (backlog), reconnect, measure drain
  b.ws.close(); await new Promise(r => setTimeout(r, 500));
  const e = env(B); const pub = await publish(e);
  const t = performance.now();
  b = await wsClient(B);
  await b.waitFor(m => m.msg_id === e.msg_id);
  results.reconnect = { publish_ack_when_offline: pub.ack, reconnect_plus_backlog_drain_ms: +(performance.now() - t).toFixed(1) };
  console.log(JSON.stringify(results.reconnect));

  // 6. Dedup: same msg_id twice over HTTP
  const d = env(B); const r1 = await publish(d); const r2 = await publish(d);
  results.dedup = { first: r1, second: r2 }; console.log(JSON.stringify(results.dedup));

  // 7. Large payload 64KiB publish RTT
  const big = env(B, null, { text: 'x'.repeat(65536) });
  const [ms, r] = await timed(() => publish(big));
  results.large64k = { ms: +ms.toFixed(1), ok: r.ok, ack: r.ack }; console.log(JSON.stringify(results.large64k));

  a.ws.close(); b.ws.close();
}
// 8. Presence: heartbeat + presence fetch (desktop does 8 presence + heartbeat + backlog per refresh)
{
  const hb = [], pr = [], refresh = [];
  for (let i = 0; i < N; i++) {
    const [ms] = await timed(() => fetch(`${RELAY}/heartbeat`, { method: 'POST', body: JSON.stringify({ agent: A }) }).then(r => r.text()));
    hb.push(ms);
    const [ms2] = await timed(() => fetch(`${RELAY}/presence?agent=${A}`).then(r => r.json()));
    pr.push(ms2);
  }
  for (let i = 0; i < 10; i++) {
    const [ms] = await timed(async () => {
      await fetch(`${RELAY}/heartbeat`, { method: 'POST', body: JSON.stringify({ agent: A }) });
      await fetch(`${RELAY}/backlog?agent=${A}`).then(r => r.json());
      await Promise.all(Array.from({ length: 8 }, (_, j) => fetch(`${RELAY}/presence?agent=bench-p${j}`).then(r => r.json())));
    });
    refresh.push(ms);
  }
  results.paths.heartbeat = stats('heartbeat_rtt_ms', hb);
  results.paths.presence = stats('presence_rtt_ms', pr);
  results.paths.desktop_refresh_cycle = stats('desktop_refresh_cycle_ms', refresh);
}
console.log('RESULTS_JSON ' + JSON.stringify(results));

process.exit(0); // WS sockets otherwise keep bench alive past results
