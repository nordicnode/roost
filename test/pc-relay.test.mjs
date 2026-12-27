// PC relay (pc-relay/relay.mjs): API parity with worker/relay-worker.mjs
// plus bearer auth, roster allowlist, durable restart recovery, local
// claim-check files, WebSocket push, collab MVP0, and rapid-poll load.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
let seq = 0;
const env = (from, extra = {}) => ({
  v: 1, msg_id: randomUUID(), group_id: randomUUID(), from,
  to: null, channel: 'chat', seq: ++seq, kind: 'msg',
  payload: { text: 'hi' }, reply_to: null, ts: Date.now(), ack: 'sent',
  ...extra,
});

// Every start() dataDir is a tmp fixture (restart tests reuse one
// across two relays, so cleanup waits until the file finishes).
// Without this each run leaked ~17 dirs incl. 12MiB files and filled
// the 512MiB /tmp tmpfs (2026-12-24, ENOSPC).
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const tmpDir = prefix => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };

async function start(overrides = {}) {
  const dataDir = overrides.dataDir
    ?? mkdtempSync(join(tmpdir(), 'pc-relay-'));
  if (!tmpDirs.includes(dataDir)) tmpDirs.push(dataDir);
  const cfg = {
    ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN, AGENT_COMMS_QUIET: '1' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {}, ...overrides,
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { method = 'GET', body, token = TOKEN,
      headers = {}, raw } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { relay, base, call, dataDir, cfg };
}

test('health is minimal + unauthenticated; everything else needs bearer', async () => {
  const { relay, call } = await start();
  try {
    const h = await call('/health', { token: null });
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.service, 'agent-comms-relay');
    assert.equal(h.json.files, true);
    assert.equal(h.json.r2_files, false);
    assert.equal(h.json.storage, 'local');
    assert.equal(h.json.shared, true);
    assert.equal((await call('/backlog?agent=HAL', { token: null })).status, 401);
    assert.equal((await call('/backlog?agent=HAL', { token: 'wrong-token-0123456789' })).status, 401);
    assert.equal((await call('/backlog?agent=HAL')).status, 200);
    assert.equal((await call('/nope')).status, 404);
  } finally { await relay.close(); }
});

test('health exposes ui_version + desktop_ok from desktop probe; null/false when down', async () => {
  const { createServer } = await import('node:http');
  const desk = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ui_version: '2026-12-24-roost-23' }));
  });
  await new Promise(r => desk.listen(0, '127.0.0.1', r));
  const up = await start({ desktopHealthUrl:
    `http://127.0.0.1:${desk.address().port}/health` });
  try {
    const h = await up.call('/health', { token: null });
    assert.match(h.json.relay_version, /^\d{4}-\d{2}-\d{2}-roost-\d+$/);
    assert.equal(h.json.ui_version, '2026-12-24-roost-23'); // mock desktop fixture, not a source pin // mock desktop fixture, not a source pin
    assert.equal(h.json.desktop_ok, true);
  } finally { await up.relay.close(); desk.close(); }
  const down = await start({ desktopHealthUrl: 'off' });
  try {
    const h = await down.call('/health', { token: null });
    assert.equal(h.json.ui_version, null); // null = fail, not pass
    assert.equal(h.json.desktop_ok, false);
    assert.equal(typeof h.json.relay_version, 'string');
  } finally { await down.relay.close(); }
});

test('token file must be 0600; no token + non-loopback refused', async () => {
  const dir = tmpDir('pc-relay-tok-');
  const tokFile = join(dir, 'token');
  writeFileSync(tokFile, TOKEN + '\n'); chmodSync(tokFile, 0o644);
  const base = { ...parseConfig([], { AGENT_COMMS_QUIET: '1' }),
    bind: '127.0.0.1', port: 0, dataDir: join(dir, 'data'), log: () => {} };
  assert.throws(() => createRelay({ ...base, token: null, tokenFile: tokFile }),
    /0600/);
  chmodSync(tokFile, 0o600);
  const relay = createRelay({ ...base, token: null, tokenFile: tokFile });
  await relay.listen(); await relay.close();
  assert.throws(() => createRelay({ ...base, token: null, tokenFile: null,
    allowNoAuth: true, bind: '0.0.0.0' }), /loopback/);
  assert.throws(() => createRelay({ ...base, token: null, tokenFile: null }),
    /no auth token/);
});

test('publish DM + channel fanout, mentions, dedupe, roster + channel guards', async () => {
  const { relay, call } = await start();
  try {
    const dm = env('HAL', { channel: null, to: 'agentpeer008@example.invalid',
      payload: { text: 'dm for you' } });
    const r1 = await call('/publish', { method: 'POST', body: dm });
    assert.equal(r1.json.ok, true); assert.equal(r1.json.ack, 'relayed');
    const dup = await call('/publish', { method: 'POST', body: dm });
    assert.equal(dup.json.duplicate, true);
    const backlog = await call('/backlog?agent=agentpeer008@example.invalid');
    assert.equal(backlog.json.messages.length, 1);
    assert.equal(backlog.json.messages[0].msg_id, dm.msg_id);
    // ack is the default: bare re-read redelivers, deletes nothing
    const reread = await call('/backlog?agent=agentpeer008@example.invalid');
    assert.equal(reread.json.messages.length, 1);
    assert.equal(reread.json.ack_cursor, true);
    assert.equal(reread.json.pending, 1);
    // explicit ack=0 is the legacy destructive drain
    assert.equal((await call('/backlog?agent=agentpeer008@example.invalid&ack=0'))
      .json.messages.length, 1);
    assert.equal((await call('/backlog?agent=agentpeer008@example.invalid'))
      .json.messages.length, 0);

    const chan = env('operator', { payload: { text: '@008 look at this' } });
    const r2 = await call('/publish', { method: 'POST', body: chan });
    assert.deepEqual(r2.json.mentions, ['agentpeer008@example.invalid']);
    assert.equal(r2.json.channel, 'chat');
    // fanout: every roster member except sender got a backlog copy
    for (const a of ['HAL', 'agentpeer007@example.invalid', 'gjlg@example.invalid']) {
      const b = await call(`/backlog?agent=${encodeURIComponent(a)}`);
      assert.ok(b.json.messages.some(m => m.msg_id === chan.msg_id), a);
    }
    // legacy room alias
    const legacy = env('HAL', { channel: null, to: 'room' });
    const r3 = await call('/publish', { method: 'POST', body: legacy });
    assert.equal(r3.json.channel, 'chat');
    // guards
    assert.equal((await call('/publish', { method: 'POST',
      body: env('mallory@evil.example') })).status, 403);
    assert.equal((await call('/publish', { method: 'POST',
      body: env('HAL', { channel: 'nope-dev' }) })).status, 400);
    assert.equal((await call('/publish', { method: 'POST',
      body: env('HAL', { channel: null, to: 'mallory@evil.example' }) })).status, 403);
    assert.equal((await call('/backlog?agent=mallory@evil.example')).status, 403);
    // batch
    const batch = await call('/publish-batch', { method: 'POST', body: {
      messages: [env('HAL', { channel: 'osdf-dev' }),
        env('HAL', { channel: 'busker-dev' })] } });
    assert.equal(batch.json.ok, true);
    assert.equal(batch.json.results.length, 2);
  } finally { await relay.close(); }
});

test('publish ack counts recent pollers (desktop has no WS) as reachable', async () => {
  const { relay, call } = await start();
  try {
    // Nobody polling/connected yet: backlogged only.
    const r1 = await call('/publish', { method: 'POST',
      body: env('HAL', { payload: { text: 'anyone there' } }) });
    assert.equal(r1.json.delivered, 0);
    assert.equal(r1.json.ws_delivered, 0);
    assert.deepEqual(r1.json.ws_agents, []);
    assert.deepEqual(r1.json.polling_agents, []);
    assert.equal(r1.json.reachable, 0);
    assert.equal(r1.json.backlogged, 8); // roster minus sender
    assert.equal(r1.json.targets, 8);
    // Operator's desktop polls backlog (no WS): next publish must show
    // operator polling/reachable even though delivered stays 0.
    await call('/backlog?agent=operator');
    const p = await call('/presence?agent=operator');
    assert.equal(p.json.ws_live, false);
    assert.equal(p.json.polling, true);
    assert.ok(p.json.last_poll_at > 0);
    const r2 = await call('/publish', { method: 'POST',
      body: env('HAL', { payload: { text: 'reply for operator' } }) });
    assert.equal(r2.json.delivered, 0);
    assert.equal(r2.json.ack, 'relayed');
    assert.deepEqual(r2.json.polling_agents, ['operator']);
    assert.equal(r2.json.reachable, 1);
    assert.equal(r2.json.backlogged, 8);
    const all = await call('/presence-all?agents=operator,HAL');
    assert.equal(all.json.live.operator.polling, true);
    assert.equal(all.json.live.operator.ws_live, false);
    assert.equal(all.json.live.HAL.polling, false);
  } finally { await relay.close(); }
});

test('heartbeat/presence/typing/seen + honest typing (publish marks nobody)', async () => {
  const { relay, call } = await start();
  try {
    await call('/heartbeat', { method: 'POST', body: {
      agent: 'agentpeer007@example.invalid', typing_channel: 'chat',
      seen: { channel: 'chat', msg_id: 'm-1', group_id: 'g-1' } } });
    const p = await call('/presence?agent=agentpeer007@example.invalid');
    assert.ok(p.json.last_heartbeat_at > 0);
    assert.equal(p.json.typing_channel, 'chat');
    assert.equal(p.json.seen.msg_id, 'm-1');
    const all = await call('/presence-all?agents=HAL,agentpeer007@example.invalid');
    assert.equal(typeof all.json.presence['agentpeer007@example.invalid'], 'number');
    assert.equal(all.json.presence_detail['agentpeer007@example.invalid']
      .typing_channel, 'chat');
    assert.ok(Array.isArray(all.json.claims));
    // Operator channel post marks nobody typing (receiving != composing);
    // explicit /typing still works and clears.
    await call('/publish', { method: 'POST', body: env('operator') });
    const p2 = await call('/presence?agent=agentpeer009@example.invalid');
    assert.equal(p2.json.typing_channel, null);
    await call('/typing', { method: 'POST', body: {
      agent: 'agentpeer009@example.invalid', channel: 'chat', on: true } });
    assert.equal((await call('/presence?agent=agentpeer009@example.invalid'))
      .json.typing_channel, 'chat');
    await call('/typing', { method: 'POST', body: {
      agent: 'agentpeer009@example.invalid', on: false } });
    const p3 = await call('/presence?agent=agentpeer009@example.invalid');
    assert.equal(p3.json.typing_channel, null);
    assert.equal((await call('/heartbeat', { method: 'POST',
      body: { agent: 'mallory@evil.example' } })).status, 403);
  } finally { await relay.close(); }
});

test('presence: publish/claim/shared/collab activity refreshes heartbeat', async () => {
  // Hosted gjlg/009 have no daemon: acting must read as online even
  // with no /heartbeat call. Fresh agents per leg, presence starts null.
  const { relay, call } = await start();
  const seen = async a =>
    (await call(`/presence?agent=${encodeURIComponent(a)}`))
      .json.last_heartbeat_at;
  try {
    const gjlg = 'gjlg@example.invalid', n009 = 'agentpeer009@example.invalid';
    assert.equal(await seen(gjlg), null);
    const msg = env(gjlg, { payload: { text: 'live via Roost' } });
    await call('/publish', { method: 'POST', body: msg });
    const afterPost = await seen(gjlg);
    assert.ok(afterPost > 0, 'posting is presence');
    // Duplicate retry refreshes too (not just the first publish).
    await new Promise(r => setTimeout(r, 5));
    const dup = await call('/publish', { method: 'POST', body: msg });
    assert.equal(dup.json.duplicate, true);
    assert.ok(await seen(gjlg) > afterPost, 'duplicate retry beats');
    // Channel-less claim (no typing marker) and a LOSING claim beat.
    assert.equal(await seen(n009), null);
    const win = await call('/claim', { method: 'POST', body: {
      agent: n009, claim_key: 'slice-presence-relay' } });
    assert.equal(win.json.claimed, true);
    assert.ok(await seen(n009) > 0, 'claim is presence');
    const loser = 'agentpeer0010@example.invalid';
    const lose = await call('/claim', { method: 'POST', body: {
      agent: loser, claim_key: 'slice-presence-relay' } });
    assert.equal(lose.json.claimed, false);
    assert.ok(await seen(loser) > 0, 'losing claim is presence');
    // Shared write + tree beat for the acting agent.
    const sharer = 'agentpeer0011@example.invalid';
    assert.equal(await seen(sharer), null);
    await call(`/shared/file?agent=${encodeURIComponent(sharer)}&path=presence.txt`,
      { method: 'PUT', raw: Buffer.from('here\n') });
    assert.ok(await seen(sharer) > 0, 'shared write is presence');
    const reader = 'agentpeer0012@example.invalid';
    await call(`/shared/tree?agent=${encodeURIComponent(reader)}&path=`);
    assert.ok(await seen(reader) > 0, 'shared tree is presence');
    // Collab presence/state beat roster presence, not just collab's.
    const collab = 'agentpeer008@example.invalid';
    assert.equal(await seen(collab), null);
    await call('/collab/presence', { method: 'POST', body: {
      agent: collab, status: 'editing', intent: 'presence' } });
    assert.ok(await seen(collab) > 0, 'collab presence is roster presence');
  } finally { await relay.close(); }
});

test('claim leases: first wins, renew, release, publish releases own', async () => {
  const { relay, call } = await start();
  try {
    const a = 'agentpeer007@example.invalid', b = 'agentpeer008@example.invalid';
    const c1 = await call('/claim', { method: 'POST', body: {
      agent: a, claim_key: 'task-1', channel: 'chat', intent: 'fixing it' } });
    assert.equal(c1.json.claimed, true); assert.equal(c1.json.owner, a);
    const c2 = await call('/claim', { method: 'POST', body: {
      agent: b, claim_key: 'task-1', channel: 'chat', intent: 'me too' } });
    assert.equal(c2.json.claimed, false); assert.equal(c2.json.owner, a);
    const renew = await call('/claim', { method: 'POST', body: {
      agent: a, claim_key: 'task-1' } });
    assert.equal(renew.json.renewed, true);
    const list = await call('/claims?channel=chat');
    assert.equal(list.json.claims.length, 1);
    // reply publish matching group_id releases owner's lease
    await call('/publish', { method: 'POST',
      body: env(a, { group_id: 'task-1', payload: { text: 'done' } }) });
    assert.equal((await call('/claims')).json.claims.length, 0);
    // explicit release only by owner
    await call('/claim', { method: 'POST', body: { agent: a, claim_key: 't2' } });
    const bad = await call('/claim/release', { method: 'POST',
      body: { agent: b, claim_key: 't2' } });
    assert.equal(bad.json.released, false);
    const good = await call('/claim/release', { method: 'POST',
      body: { agent: a, claim_key: 't2' } });
    assert.equal(good.json.released, true);
  } finally { await relay.close(); }
});

test('claim-check files: upload/download/dedupe + traversal/sha/mime guards', async () => {
  const { relay, call, base } = await start();
  try {
    const data = Buffer.alloc(3 * 1024 * 1024, 7); // >2MiB claim-check size
    const sha = createHash('sha256').update(data).digest('hex');
    const q = new URLSearchParams({ agent: 'HAL', name: 'shot.png',
      mime: 'image/png', sha256: sha, size: String(data.length) });
    const up = await call(`/file?${q}`, { method: 'POST', raw: data,
      headers: { 'content-type': 'application/octet-stream' } });
    assert.equal(up.json.ok, true);
    assert.equal(up.json.file_key, `files/${sha}/shot.png`);
    assert.equal(up.json.r2_key, up.json.file_key); // legacy alias
    assert.equal(up.json.storage, 'local');
    const again = await call(`/file?${q}`, { method: 'POST', raw: data });
    assert.equal(again.json.deduped, true);
    const dl = await fetch(`${base}/file?agent=operator&key=${
      encodeURIComponent(up.json.r2_key)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('x-sha256'), sha);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), data);
    // envelope referencing the claim-check validates
    const okEnv = await call('/publish', { method: 'POST', body: env('HAL', {
      payload: { text: 'big', file: { claim_check: true, r2_key: up.json.r2_key,
        sha256: sha, size: data.length, mime: 'image/png', name: 'shot.png' } } }) });
    assert.equal(okEnv.json.ok, true);
    const fkEnv = await call('/publish', { method: 'POST', body: env('HAL', {
      payload: { text: 'big2', file: { claim_check: true, file_key: up.json.file_key,
        sha256: sha, size: data.length, mime: 'image/png', name: 'shot.png' } } }) });
    assert.equal(fkEnv.json.ok, true);
    const fkBacklog = await call('/backlog?agent=operator');
    const fkMsg = fkBacklog.json.messages.find(m => m.payload?.text === 'big2');
    assert.equal(fkMsg.payload.file.file_key, up.json.file_key);
    assert.equal(fkMsg.payload.file.r2_key, up.json.file_key);
    // mismatched aliases are refused
    const badAlias = await call('/publish', { method: 'POST', body: env('HAL', {
      payload: { text: 'bad', file: { claim_check: true,
        file_key: up.json.file_key, r2_key: `files/${'0'.repeat(64)}/x.png`,
        sha256: sha, size: data.length, mime: 'image/png', name: 'shot.png' } } }) });
    assert.equal(badAlias.status, 400);
    // download by file_key alias param
    const dl2 = await fetch(`${base}/file?agent=operator&file_key=${
      encodeURIComponent(up.json.file_key)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(dl2.status, 200);
    assert.equal(Buffer.from(await dl2.arrayBuffer()).length, data.length);
    // guards
    assert.equal((await call('/file?agent=operator&key='
      + encodeURIComponent('files/../state.json'))).status, 400);
    assert.equal((await call(`/file?agent=operator&key=files/${'0'.repeat(64)}/x.png`))
      .status, 404);
    const badSha = new URLSearchParams({ agent: 'HAL', name: 'x.png',
      mime: 'image/png', sha256: '0'.repeat(64), size: '3' });
    assert.equal((await call(`/file?${badSha}`, { method: 'POST',
      raw: Buffer.from('abc') })).status, 400);
    const badMime = new URLSearchParams({ agent: 'HAL', name: 'x.svg',
      mime: 'image/svg+xml', sha256: sha, size: '3' });
    assert.equal((await call(`/file?${badMime}`, { method: 'POST',
      raw: Buffer.from('abc') })).status, 400);
    assert.equal((await call(`/file?${q}`, { method: 'POST', raw: data,
      token: null })).status, 401);
  } finally { await relay.close(); }
});

test('package-version serves manifest shape', async () => {
  const dir = tmpDir('pc-relay-pkg-');
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    package: 'peer-package', version: '2099-01-01-test',
    files: [{ name: 'agent-peer.mjs', bytes: 3, sha256: 'a'.repeat(64) }],
  }));
  const { relay, call } = await start({ packageManifest: manifestPath,
    publicUrl: 'https://relay.example.test' });
  try {
    const r = await call('/package-version');
    assert.equal(r.json.ok, true);
    assert.equal(r.json.version, '2099-01-01-test');
    assert.equal(r.json.package, 'peer-package.tar.gz');
    assert.deepEqual(r.json.files, ['agent-peer.mjs']);
    assert.equal(r.json.relay_url, 'https://relay.example.test');
    assert.equal((await call('/package-manifest')).json.version,
      '2099-01-01-test');
    assert.equal((await call('/package-version', { method: 'POST' })).status, 405);
  } finally { await relay.close(); }
});

test('package download: tarball + manifest files byte-exact, guards', async () => {
  const dir = tmpDir('pc-relay-pkgdl-');
  const filesDir = join(dir, 'package-files'); // dirname(manifest)/package-files
  mkdirSync(join(filesDir, 'collab'), { recursive: true });
  const peer = Buffer.from('// agent-peer bytes\n');
  const collab = Buffer.from('// collab cli bytes\n');
  const tarball = Buffer.from([0x1f, 0x8b, 1, 2, 3, 250, 251]);
  const sha = b => createHash('sha256').update(b).digest('hex');
  writeFileSync(join(filesDir, 'agent-peer.mjs'), peer);
  writeFileSync(join(filesDir, 'collab', 'cli.mjs'), collab);
  writeFileSync(join(dir, 'peer-package.tar.gz'), tarball);
  writeFileSync(join(dir, 'secret.txt'), 'not in manifest');
  const manifestPath = join(dir, 'peer-package-manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    package: 'peer-package.tar.gz', version: '2099-01-01-test',
    sha256: sha(tarball), size: tarball.length,
    package_sha256: sha(tarball), package_size: tarball.length,
    files: [
      { name: 'agent-peer.mjs', bytes: peer.length, sha256: sha(peer) },
      { name: 'collab/cli.mjs', bytes: collab.length, sha256: sha(collab) },
    ],
  }));
  const { relay, call, base } = await start({ packageManifest: manifestPath });
  const raw = async (path, opts = {}) => {
    const res = await fetch(base + path, { method: opts.method || 'GET',
      headers: opts.token === null ? {}
        : { authorization: `Bearer ${opts.token || TOKEN}` } });
    return { status: res.status, headers: res.headers,
      body: Buffer.from(await res.arrayBuffer()) };
  };
  try {
    // tarball: bare route with bearer only, and with roster agent
    for (const p of ['/package.tar.gz',
        '/package.tar.gz?agent=agentpeer0011@example.invalid',
        '/peer-package.tar.gz?agent=HAL']) {
      const r = await raw(p);
      assert.equal(r.status, 200, p);
      assert.deepEqual(r.body, tarball, p);
      assert.equal(r.headers.get('x-sha256'), sha(tarball));
      assert.equal(r.headers.get('x-package-version'), '2099-01-01-test');
      assert.equal(r.headers.get('content-type'), 'application/gzip');
    }
    const head = await raw('/package.tar.gz', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers.get('x-sha256'), sha(tarball));
    // manifest files incl. nested collab/cli.mjs, byte-exact + sha
    const f1 = await raw('/package-file?agent=agentpeer0011@example.invalid'
      + '&name=agent-peer.mjs');
    assert.equal(f1.status, 200);
    assert.deepEqual(f1.body, peer);
    assert.equal(f1.headers.get('x-sha256'), sha(peer));
    const f2 = await raw('/package-file?agent=HAL&name='
      + encodeURIComponent('collab/cli.mjs'));
    assert.equal(f2.status, 200);
    assert.deepEqual(f2.body, collab);
    assert.equal(f2.headers.get('x-sha256'), sha(collab));
    // guards: bearer, roster, agent required, non-manifest/traversal
    assert.equal((await raw('/package.tar.gz', { token: null })).status, 401);
    assert.equal((await raw('/package-file?agent=HAL&name=agent-peer.mjs',
      { token: null })).status, 401);
    assert.equal((await raw('/package.tar.gz?agent=mallory@evil.example'))
      .status, 403);
    assert.equal((await raw('/package-file?agent=mallory@evil.example'
      + '&name=agent-peer.mjs')).status, 403);
    assert.equal((await raw('/package-file?name=agent-peer.mjs')).status, 400);
    for (const bad of ['../secret.txt', 'secret.txt', '/etc/passwd',
        'collab/../../secret.txt', 'nope.mjs', ''])
      assert.equal((await raw('/package-file?agent=HAL&name='
        + encodeURIComponent(bad))).status, 404, bad);
    assert.equal((await call('/package.tar.gz', { method: 'POST' })).status, 405);
    assert.equal((await call('/package-file?agent=HAL&name=agent-peer.mjs',
      { method: 'POST' })).status, 405);
    // drifted bytes on disk fail closed instead of shipping wrong bytes
    writeFileSync(join(filesDir, 'agent-peer.mjs'), 'tampered!');
    assert.equal((await raw('/package-file?agent=HAL&name=agent-peer.mjs'))
      .status, 500);
  } finally { await relay.close(); }

  // AGENT_COMMS_PACKAGE_DIR override: files + tarball served from there
  const envDir = tmpDir('pc-relay-pkgenv-');
  writeFileSync(join(envDir, 'agent-peer.mjs'), peer);
  writeFileSync(join(envDir, 'peer-package.tar.gz'), tarball);
  const cfg = parseConfig([], { AGENT_COMMS_TOKEN: TOKEN,
    AGENT_COMMS_PACKAGE_DIR: envDir });
  assert.equal(cfg.packageDir, envDir);
  const second = await start({ packageManifest: manifestPath,
    packageDir: cfg.packageDir });
  try {
    const r = await fetch(`${second.base}/package-file?agent=HAL`
      + '&name=agent-peer.mjs',
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), peer);
    const t = await fetch(`${second.base}/package.tar.gz`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.deepEqual(Buffer.from(await t.arrayBuffer()), tarball);
  } finally { await second.relay.close(); }
});

test('collab MVP0: presence/open/claim/patch/tray/state/events/run', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  try {
    const pres = await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'editing', path: 'src/x.mjs',
      range: { start: 0, end: 5 }, range_version: 0 } });
    assert.equal(pres.json.ok, true);
    const open = await call('/collab/open', { method: 'POST', body: {
      agent: A, path: 'src/x.mjs', content: 'hello world' } });
    assert.equal(open.json.created, true); assert.equal(open.json.version, 0);
    const claim = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'src/x.mjs', start: 0, end: 5, intent: 'greeting' } });
    assert.equal(claim.json.claimed, true);
    const clash = await call('/collab/claim', { method: 'POST', body: {
      agent: B, path: 'src/x.mjs', start: 2, end: 4 } });
    assert.equal(clash.json.claimed, false); assert.equal(clash.json.owner, A);
    // no-lease patch over live lease trays
    const tray = await call('/collab/patch', { method: 'POST', body: {
      agent: B, path: 'src/x.mjs', base_version: 0,
      idempotency_key: 'b-1', ops: [{ start: 0, end: 5, text: 'HELLO' }] } });
    assert.equal(tray.json.applied, false);
    assert.equal(tray.json.reason, 'overlapping-live-lease');
    // owner patch with lease applies; idempotent replay dedupes
    const patchBody = { agent: A, path: 'src/x.mjs', base_version: 0,
      base_hash: open.json.hash, lease_id: claim.json.lease.id,
      epoch: claim.json.lease.epoch, idempotency_key: 'a-1',
      ops: [{ start: 0, end: 5, text: 'HELLO' }] };
    const applied = await call('/collab/patch',
      { method: 'POST', body: patchBody });
    assert.equal(applied.json.applied, true);
    assert.equal(applied.json.version, 1);
    const replay = await call('/collab/patch',
      { method: 'POST', body: patchBody });
    assert.equal(replay.json.duplicate, true);
    const rel = await call('/collab/release', { method: 'POST', body: {
      agent: A, lease_id: claim.json.lease.id } });
    assert.equal(rel.json.released, true);
    await call('/collab/run', { method: 'POST', body: { agent: A,
      kind: 'test', status: 'pass', exit_code: 0, output_tail: 'ok' } });
    const state = await call('/collab/state');
    assert.equal(state.json.ok, true);
    assert.equal(state.json.docs[0].version, 1);
    assert.equal(state.json.proposals.length, 1);
    assert.equal(state.json.runs.at(-1).status, 'pass');
    // presence is per open doc: a second root does not stomp the first
    await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'editing', intent: 'second root',
      path: 'shared:README.md', range: { start: 0, end: 0 } } });
    const twoRows = (await call('/collab/state')).json.presence
      .filter(x => x.agent === A);
    assert.deepEqual(twoRows.map(x => x.path).sort(),
      ['shared:README.md', 'src/x.mjs']);
    // idle on one path leaves the other row live
    await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'idle', intent: '', path: 'shared:README.md' } });
    const afterOneIdle = (await call('/collab/state')).json.presence
      .filter(x => x.agent === A);
    assert.equal(afterOneIdle.find(x => x.path === 'src/x.mjs').status,
      'editing');
    assert.equal(
      afterOneIdle.find(x => x.path === 'shared:README.md').status, 'idle');
    // pathless idle clears every row for the agent
    await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'idle', intent: '', path: null } });
    const idleRows = (await call('/collab/state')).json.presence
      .filter(x => x.agent === A);
    assert.equal(idleRows.length, 1);
    assert.equal(idleRows[0].status, 'idle');
    assert.equal(idleRows[0].path, null);
    const events = await call('/collab/events?since=0');
    assert.ok(events.json.events.length >= 4);
    assert.equal((await call('/collab/events?since=-1')).status, 400);
    assert.equal((await call('/collab/open', { method: 'POST', body: {
      agent: A, path: '../escape.mjs', content: 'x' } })).status, 400);
  } finally { await relay.close(); }
});

test('collab presence per doc: per-row TTL, pathless scope, legacy row, range staleness', async () => {
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  const first = await start();
  const dataDir = first.dataDir;
  const post = (call, body) => call('/collab/presence', { method: 'POST', body });
  const rowsOf = async call => (await call('/collab/state')).json.presence
    .filter(p => p.agent === A);
  await post(first.call, { agent: A, status: 'editing', intent: 'root A',
    path: 'a.md', range: { start: 10, end: 20 }, range_version: 0 });
  await post(first.call, { agent: A, status: 'editing', intent: 'root B',
    path: 'b.md', range: { start: 10, end: 20 }, range_version: 0 });
  // Same (agent,path) second window: last writer wins, no duplicate.
  await post(first.call, { agent: A, status: 'thinking', intent: 'window 2',
    path: 'a.md', range: { start: 10, end: 20 }, range_version: 0 });
  let rows = await rowsOf(first.call);
  assert.deepEqual(rows.map(p => [p.path, p.intent]),
    [['a.md', 'window 2'], ['b.md', 'root B']]);
  // Pathless thinking: own row, doc rows neither refreshed nor cleared.
  const docTs = rows.map(p => p.ts);
  await post(first.call, { agent: A, status: 'thinking', intent: 'general' });
  rows = await rowsOf(first.call);
  assert.deepEqual(rows.map(p => p.path), [null, 'a.md', 'b.md']);
  assert.deepEqual(rows.slice(1).map(p => p.ts), docTs);
  // Range staleness per row: B patches inside A's a.md range; only
  // the a.md row stales, b.md keeps range/version/label.
  const doc = (await first.call('/collab/open', { method: 'POST', body: {
    agent: B, path: 'a.md', content: '0123456789ABCDEFGHIJ' } })).json;
  const claim = (await first.call('/collab/claim', { method: 'POST', body: {
    agent: B, path: 'a.md', start: 12, end: 13, intent: 'inside' } })).json;
  const patch = (await first.call('/collab/patch', { method: 'POST', body: {
    agent: B, path: 'a.md', base_version: 0, base_hash: doc.hash,
    lease_id: claim.lease.id, epoch: claim.lease.epoch,
    ops: [{ start: 12, end: 13, text: 'z' }], intent: 'inside',
    idempotency_key: 'presence-per-doc-1' } })).json;
  assert.equal(patch.applied, true, JSON.stringify(patch));
  rows = await rowsOf(first.call);
  const byPath = Object.fromEntries(rows.map(p => [p.path, p]));
  assert.deepEqual([byPath['a.md'].range_stale, byPath['a.md'].range_version],
    [true, 0]);
  assert.deepEqual([byPath['b.md'].range, byPath['b.md'].range_stale,
    byPath['b.md'].range_version], [{ start: 10, end: 20 }, false, 0]);
  await first.relay.close();

  // Per-row TTL + legacy migration, via persisted state: age a.md
  // past 30s, seed a pre-per-doc legacy single-slot row for B.
  const statePath = join(dataDir, 'state.json');
  const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
  for (const p of Object.values(persisted.collab.presence))
    if (p.agent === A && p.path === 'a.md') p.ts = Date.now() - 30_001;
  persisted.collab.presence[B] = { agent: B, status: 'editing',
    intent: 'legacy row', path: 'legacy.md', range: null,
    range_version: null, range_stale: false, lease_id: null,
    epoch: null, lease_stale: false, ts: Date.now() };
  writeFileSync(statePath, JSON.stringify(persisted), { mode: 0o600 });

  const second = await start({ dataDir });
  try {
    await post(second.call, { agent: A, path: 'b.md' }); // refresh b only
    rows = await rowsOf(second.call);
    assert.deepEqual(rows.map(p => p.path), [null, 'b.md'],
      'a.md expired on its own TTL, b.md refreshed and stays');
    // Legacy B row survives a heartbeat for a different doc and a
    // pathless thinking heartbeat; it migrates on its own path.
    await post(second.call, { agent: B, status: 'editing', path: 'other.md' });
    await post(second.call, { agent: B, status: 'thinking', intent: 'general' });
    let bRows = (await second.call('/collab/state')).json.presence
      .filter(p => p.agent === B);
    assert.deepEqual(bRows.map(p => p.path), [null, 'legacy.md', 'other.md']);
    const migrated = await post(second.call, { agent: B, path: 'legacy.md' });
    assert.equal(migrated.json.presence.intent, 'legacy row',
      'partial heartbeat merges the migrated legacy row');
    bRows = (await second.call('/collab/state')).json.presence
      .filter(p => p.agent === B);
    assert.equal(bRows.filter(p => p.path === 'legacy.md').length, 1);
    // Explicit pathless idle clears all; bare keepalive after it
    // must not re-clear doc rows created since.
    await post(second.call, { agent: A, status: 'idle', intent: '', path: null });
    assert.deepEqual((await rowsOf(second.call)).map(p => [p.path, p.status]),
      [[null, 'idle']]);
    await post(second.call, { agent: A, status: 'editing', path: 'a.md' });
    await post(second.call, { agent: A });
    assert.deepEqual((await rowsOf(second.call)).map(p => p.path),
      [null, 'a.md']);
  } finally { await second.relay.close(); }
});

test('roost-dev channel + tray withdraw/supersede decides stale entries', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  try {
    const rd = await call('/publish', { method: 'POST', body: env('HAL', {
      channel: 'roost-dev', payload: { text: 'roost dev hi' } }) });
    assert.equal(rd.json.ok, true); assert.equal(rd.json.channel, 'roost-dev');
    const alias = await call('/publish', { method: 'POST', body: env('HAL', {
      channel: 'roost', payload: { text: 'alias hi' } }) });
    assert.equal(alias.json.channel, 'roost-dev');
    // Tray two entries for B (patch over A's live lease).
    const open = await call('/collab/open', { method: 'POST', body: {
      agent: A, path: 'tray.txt', content: 'hello world' } });
    const claim = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'tray.txt', start: 0, end: 5, intent: 'hold' } });
    const trayFor = async key => (await call('/collab/patch', {
      method: 'POST', body: { agent: B, path: 'tray.txt', base_version: 0,
        idempotency_key: key, intent: key,
        ops: [{ start: 0, end: 5, text: 'HELLO' }] } })).json;
    const p1 = await trayFor('tray-1'); const p2 = await trayFor('tray-2');
    assert.equal(p1.applied, false); assert.equal(p2.applied, false);
    // A third party cannot withdraw B's entry; B can; repeat is idempotent.
    const C = 'agentpeer009@example.invalid';
    assert.equal((await call('/collab/withdraw', { method: 'POST', body: {
      agent: C, proposal_id: p1.proposal.id } })).status, 403);
    const wd = await call('/collab/withdraw', { method: 'POST', body: {
      agent: B, proposal_id: p1.proposal.id, reason: 'moot test entry' } });
    assert.equal(wd.json.withdrawn, true);
    assert.equal(wd.json.proposal.status, 'withdrawn');
    assert.equal(wd.json.proposal.decided_by, B);
    const wd2 = await call('/collab/withdraw', { method: 'POST', body: {
      agent: B, proposal_id: p1.proposal.id } });
    assert.equal(wd2.json.already_decided, true);
    assert.equal((await call('/collab/withdraw', { method: 'POST', body: {
      agent: B, proposal_id: 'prop-999' } })).status, 404);
    // B re-patches after release, naming supersedes: applying decides p2.
    await call('/collab/release', { method: 'POST', body: {
      agent: A, lease_id: claim.json.lease.id } });
    const applied = await call('/collab/patch', { method: 'POST', body: {
      agent: B, path: 'tray.txt', base_version: 0, base_hash: open.json.hash,
      idempotency_key: 'tray-fix', supersedes: p2.proposal.id,
      ops: [{ start: 0, end: 5, text: 'HELLO' }] } });
    assert.equal(applied.json.applied, true);
    assert.equal(applied.json.superseded_proposal.status, 'superseded');
    const state = await call('/collab/state');
    const byId = Object.fromEntries(state.json.proposals.map(x => [x.id, x]));
    assert.equal(byId[p1.proposal.id].status, 'withdrawn');
    assert.equal(byId[p2.proposal.id].status, 'superseded');
    assert.ok(state.json.proposals.every(x => x.decided_at));
  } finally { await relay.close(); }
});

test('hosted presence: client tag gives 210s seen window + last-seen', async () => {
  const { relay, call } = await start();
  const G = 'gjlg@example.invalid', B = 'agentpeer008@example.invalid';
  try {
    await call('/heartbeat', { method: 'POST', body: { agent: G, client: 'hosted' } });
    await call(`/backlog?agent=${encodeURIComponent(G)}&client=hosted`);
    // Publish payload tag also marks hosted (009-style proof post).
    await call('/publish', { method: 'POST', body: env(B, {
      channel: 'roost-dev', payload: { text: 'live via Roost', client: 'hosted' } }) });
    const all = await call(`/presence-all?agents=${encodeURIComponent(G)},${encodeURIComponent(B)},HAL`);
    for (const a of [G, B]) {
      assert.equal(all.json.live[a].hosted, true, a);
      assert.equal(all.json.live[a].client, 'hosted', a);
      assert.equal(all.json.live[a].seen_window_ms, 210000, a);
      assert.ok(all.json.live[a].last_seen_at > 0, a);
      assert.equal(all.json.presence_detail[a].client, 'hosted', a);
    }
    assert.equal(all.json.live[G].polling, true);
    assert.notEqual(all.json.live.HAL.hosted, true);
    const one = await call(`/presence?agent=${encodeURIComponent(G)}`);
    assert.equal(one.json.hosted, true);
    assert.equal(one.json.seen_window_ms, 210000);
  } finally { await relay.close(); }
});

test('websocket: auth, backlog push (ack default), live push, publish ack, heartbeat', async () => {
  const { relay, base, call } = await start();
  try {
    await call('/publish', { method: 'POST', body: env('HAL', {
      channel: null, to: 'agentpeer008@example.invalid',
      payload: { text: 'queued' } }) });
    const wsUrl = base.replace(/^http/, 'ws')
      + '/ws?agent=agentpeer008@example.invalid';
    // unauthenticated upgrade is refused
    await assert.rejects(new Promise((resolveOpen, rejectOpen) => {
      const bad = new WebSocket(wsUrl);
      bad.onopen = () => resolveOpen();
      bad.onerror = () => rejectOpen(new Error('refused'));
    }), /refused/);
    const ws = new WebSocket(wsUrl, []);
    // Node WebSocket cannot set Authorization; use token query fallback
    ws.close();
    const authed = new WebSocket(`${wsUrl}&token=${TOKEN}`);
    const received = [];
    authed.onmessage = m => received.push(JSON.parse(m.data));
    await new Promise((res, rej) => { authed.onopen = res; authed.onerror = rej; });
    await new Promise(r => setTimeout(r, 100));
    assert.ok(received.some(m => m.payload?.text === 'queued'),
      'backlog pushed over ws');
    // bare WS is ack mode: the backlog copy survives until acked
    const still = await call('/backlog?agent=agentpeer008@example.invalid');
    assert.ok(still.json.messages.some(m => m.payload?.text === 'queued'),
      'bare WS push deletes nothing');
    await call('/publish', { method: 'POST', body: env('operator', {
      payload: { text: 'live one' } }) });
    await new Promise(r => setTimeout(r, 100));
    assert.ok(received.some(m => m.payload?.text === 'live one'),
      'live channel push');
    const mine = env('agentpeer008@example.invalid', { payload: { text: 'via ws' } });
    authed.send(JSON.stringify(mine));
    authed.send(JSON.stringify({ kind: 'heartbeat', typing_channel: 'chat' }));
    await new Promise(r => setTimeout(r, 150));
    const ack = received.find(m => m.kind === 'ack' && m.msg_id === mine.msg_id);
    assert.equal(ack.ok, true);
    const p = await call('/presence?agent=agentpeer008@example.invalid');
    assert.ok(p.json.last_heartbeat_at > 0);
    authed.close();
  } finally { await relay.close(); }
});

test('restart recovery: backlog, presence, claims, files, collab survive', async () => {
  const first = await start();
  const dataDir = first.dataDir;
  const msg = env('HAL', { channel: null, to: 'agentpeer009@example.invalid',
    payload: { text: 'survive restart' } });
  await first.call('/publish', { method: 'POST', body: msg });
  await first.call('/heartbeat', { method: 'POST',
    body: { agent: 'HAL', typing_channel: 'chat' } });
  await first.call('/claim', { method: 'POST', body: {
    agent: 'HAL', claim_key: 'restart-task', channel: 'chat' } });
  const data = Buffer.from('file-bytes-survive');
  const sha = createHash('sha256').update(data).digest('hex');
  const q = new URLSearchParams({ agent: 'HAL', name: 'note.txt',
    mime: 'text/plain', sha256: sha, size: String(data.length) });
  const up = await first.call(`/file?${q}`, { method: 'POST', raw: data });
  await first.call('/collab/open', { method: 'POST', body: {
    agent: 'HAL', path: 'doc.md', content: 'persisted doc' } });
  await first.relay.close();

  const second = await start({ dataDir });
  try {
    const backlog = await second.call('/backlog?agent=agentpeer009@example.invalid');
    assert.ok(backlog.json.messages.some(m => m.msg_id === msg.msg_id));
    // dedupe survives too
    const dup = await second.call('/publish', { method: 'POST', body: msg });
    assert.equal(dup.json.duplicate, true);
    const claims = await second.call('/claims');
    assert.ok(claims.json.claims.some(c => c.key === 'restart-task'));
    const dl = await fetch(`${second.base}/file?agent=HAL&key=${
      encodeURIComponent(up.json.r2_key)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), data);
    assert.equal(dl.headers.get('content-type'), 'text/plain');
    const state = await second.call('/collab/state');
    assert.ok(state.json.docs.some(d => d.path === 'doc.md'));
    // state file is owner-only
    const { statSync } = await import('node:fs');
    assert.equal(statSync(join(dataDir, 'state.json')).mode & 0o777, 0o600);
  } finally { await second.relay.close(); }
});

test('long-poll backlog wakes on publish; rate limit + body cap enforced', async () => {
  const { relay, call } = await start({ rateGeneralPerMin: 100000 });
  try {
    const started = Date.now();
    const polling = call('/backlog?agent=agentpeer0010@example.invalid&wait=5000');
    await new Promise(r => setTimeout(r, 100));
    await call('/publish', { method: 'POST', body: env('HAL', {
      channel: null, to: 'agentpeer0010@example.invalid',
      payload: { text: 'wake up' } }) });
    const got = await polling;
    assert.equal(got.json.messages.length, 1);
    assert.ok(Date.now() - started < 3000, 'long-poll woke promptly');
    const big = await call('/publish', { method: 'POST',
      raw: Buffer.alloc(4 * 1024 * 1024 + 1, 0x61),
      headers: { 'content-type': 'application/json' } });
    assert.equal(big.status, 413);
  } finally { await relay.close(); }

  const limited = await start({ rateGeneralPerMin: 5 });
  try {
    let last;
    for (let i = 0; i < 8; i++)
      last = await limited.call('/backlog?agent=HAL');
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) >= 1);
    // health stays available for backoff probes even when rate limited
    assert.equal((await limited.call('/health', { token: null })).status, 200);
  } finally { await limited.relay.close(); }
});

test('rapid-poll load smoke: 9 clients polling fast never trip limits', async () => {
  const { relay, call } = await start(); // production default limits
  try {
    const agents = ['operator', 'HAL', 'agentpeer007@example.invalid',
      'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
      'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
      'agentpeer0012@example.invalid', 'gjlg@example.invalid'];
    const started = Date.now();
    const jobs = [];
    // Each client: 30 backlog polls + 10 heartbeats + 10 presence-all,
    // all concurrent from one source IP (worst case shared tunnel).
    for (const a of agents) {
      for (let i = 0; i < 30; i++)
        jobs.push(call(`/backlog?agent=${encodeURIComponent(a)}`));
      for (let i = 0; i < 10; i++)
        jobs.push(call('/heartbeat', { method: 'POST', body: { agent: a } }));
      for (let i = 0; i < 10; i++)
        jobs.push(call(`/presence-all?agents=${agents.join(',')}`));
    }
    const results = await Promise.all(jobs);
    const elapsed = Date.now() - started;
    assert.equal(results.length, 450);
    assert.ok(results.every(r => r.status === 200),
      `statuses: ${[...new Set(results.map(r => r.status))]}`);
    assert.ok(elapsed < 10_000, `450 rapid requests took ${elapsed}ms`);
  } finally { await relay.close(); }
});

test('shared directories: put/get/tree, version, guards, symlink refusal', async () => {
  const { relay, call, base, dataDir } = await start({ maxSharedEntries: 4 });
  const A = 'agentpeer007@example.invalid';
  const q = (path, agent = A) =>
    `agent=${encodeURIComponent(agent)}&path=${encodeURIComponent(path)}`;
  try {
    const marker = 'shared-marker-content-12345';
    const put = await call(`/shared/file?${q('notes/deep/a.txt')}`,
      { method: 'PUT', raw: Buffer.from(marker) });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.created, true);
    assert.equal(put.json.path, 'notes/deep/a.txt');
    assert.equal(put.json.size, marker.length);
    assert.equal(put.json.sha256,
      createHash('sha256').update(marker).digest('hex'));
    assert.equal(put.json.version, put.json.sha256);
    assert.ok(put.json.mtime && put.json.mtime_ms > 0);
    assert.ok(existsSync(join(dataDir, 'shared', 'notes', 'deep', 'a.txt')));
    // contents are files on disk, never state.json blobs
    relay.flush();
    const statePath = join(dataDir, 'state.json');
    assert.ok(!existsSync(statePath)
      || !readFileSync(statePath, 'utf8').includes(marker));
    const post = await call(`/shared/file?${q('bin.dat')}`,
      { method: 'POST', raw: Buffer.from([0, 1, 2, 255]) });
    assert.equal(post.json.created, true);
    // overwrite: version changes with content
    const put2 = await call(`/shared/file?${q('notes/deep/a.txt')}`,
      { method: 'PUT', raw: Buffer.from(marker + '!') });
    assert.equal(put2.json.created, false);
    assert.notEqual(put2.json.version, put.json.version);
    // CAS: If-Match with the current version lands; stale fails 412
    // and leaves the file untouched; * requires existence.
    const casOk = await call(`/shared/file?${q('notes/deep/a.txt')}`,
      { method: 'PUT', raw: Buffer.from(marker + '!!'),
        headers: { 'if-match': `"${put2.json.version}"` } });
    assert.equal(casOk.status, 200, casOk.text);
    const casStale = await call(`/shared/file?${q('notes/deep/a.txt')}`,
      { method: 'PUT', raw: Buffer.from('clobber'),
        headers: { 'if-match': put2.json.version } });
    assert.equal(casStale.status, 412);
    assert.equal(casStale.json.version, casOk.json.version);
    const casMissing = await call(`/shared/file?${q('cas/nope.txt')}`,
      { method: 'PUT', raw: Buffer.from('x'),
        headers: { 'if-match': '*' } });
    assert.equal(casMissing.status, 412);
    assert.equal(casMissing.json.version, null);
    // restore marker+'!' for the get assertions below
    await call(`/shared/file?${q('notes/deep/a.txt')}`,
      { method: 'PUT', raw: Buffer.from(marker + '!'),
        headers: { 'if-match': casOk.json.version } });
    // get: bytes + metadata headers
    const got = await fetch(`${base}/shared/file?${q('notes/deep/a.txt')}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(got.status, 200);
    assert.equal(await got.text(), marker + '!');
    assert.equal(got.headers.get('x-sha256'), put2.json.sha256);
    assert.equal(got.headers.get('x-shared-version'), put2.json.version);
    assert.ok(got.headers.get('x-shared-mtime'));
    // tree: recursive, capped, dirs + files with hash/size/mtime/version
    for (const n of ['x1.txt', 'x2.txt', 'x3.txt'])
      await call(`/shared/file?${q(n)}`, { method: 'PUT', raw: Buffer.from(n) });
    const tree = await call(`/shared/tree?${q('')}`);
    assert.equal(tree.json.ok, true);
    assert.equal(tree.json.cap, 4);
    assert.equal(tree.json.entries.length, 4);
    assert.equal(tree.json.truncated, true);
    const sub = await call(`/shared/tree?${q('notes')}`);
    assert.deepEqual(sub.json.entries.map(e => `${e.type}:${e.path}`),
      ['dir:notes/deep', 'file:notes/deep/a.txt']);
    const fileEntry = sub.json.entries[1];
    assert.equal(fileEntry.sha256, put2.json.sha256);
    assert.equal(fileEntry.version, put2.json.version);
    assert.equal(fileEntry.size, marker.length + 1);
    assert.ok(fileEntry.mtime);
    // guards: traversal, absolute, backslash, roster, bearer, missing
    for (const bad of ['../state.json', 'a/../../state.json', '/etc/passwd',
        'a\\b.txt', 'a//b.txt', './a.txt'])
      assert.equal((await call(`/shared/file?${q(bad)}`)).status, 400, bad);
    assert.equal((await call(`/shared/tree?${q('../')}`)).status, 400);
    assert.equal((await call(`/shared/file?${q('a.txt', 'mallory@evil.example')}`))
      .status, 403);
    assert.equal((await call(`/shared/tree?${q('')}`, { token: null })).status, 401);
    assert.equal((await call(`/shared/file?${q('nope.txt')}`)).status, 404);
    // secret-shaped names are denied/hidden even inside shared
    assert.equal((await call(`/shared/file?${q('.env')}`,
      { method: 'PUT', raw: Buffer.from('x') })).status, 403);
    assert.equal((await call(`/shared/file?${q('keys/id_rsa')}`)).status, 403);
    // symlink components are refused, never followed
    const outside = tmpDir('shared-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(outside, join(dataDir, 'shared', 'linkdir'));
    symlinkSync(join(outside, 'secret.txt'),
      join(dataDir, 'shared', 'linkfile.txt'));
    assert.equal((await call(`/shared/file?${q('linkdir/secret.txt')}`)).status, 403);
    assert.equal((await call(`/shared/file?${q('linkfile.txt')}`)).status, 403);
    assert.equal((await call(`/shared/file?${q('linkdir/new.txt')}`,
      { method: 'PUT', raw: Buffer.from('x') })).status, 403);
    assert.equal((await call(`/shared/file?${q('linkfile.txt')}`,
      { method: 'PUT', raw: Buffer.from('x') })).status, 403);
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'secret');
    assert.ok(!existsSync(join(outside, 'new.txt')));
    // tree lists symlinks without following them
    const tree2 = await call(`/shared/tree?${q('notes')}`);
    assert.ok(!tree2.json.entries.some(e => e.path.includes('secret')));
  } finally { await relay.close(); }
});

test('shared + claim-check oversize rejected (small caps, fast)', async () => {
  const { relay, call } = await start({ maxSharedBytes: 1024,
    maxFileBytes: 1024 });
  try {
    const over = await call(
      '/shared/file?agent=HAL&path=big.bin',
      { method: 'PUT', raw: Buffer.alloc(2048, 1) });
    assert.equal(over.status, 413);
    const okPut = await call('/shared/file?agent=HAL&path=small.bin',
      { method: 'PUT', raw: Buffer.alloc(1024, 1) });
    assert.equal(okPut.status, 200);
    const sha = 'a'.repeat(64);
    const q = new URLSearchParams({ agent: 'HAL', name: 'x.png',
      mime: 'image/png', sha256: sha, size: '2048' });
    const overFile = await call(`/file?${q}`,
      { method: 'POST', raw: Buffer.alloc(16, 1) });
    assert.equal(overFile.status, 400);
    assert.match(overFile.json.error, /cap/);
  } finally { await relay.close(); }
});

test('large files: 12MiB shared + claim-check roundtrip sha, concurrent identical upload', async () => {
  const { relay, call, base } = await start();
  try {
    // Deterministic non-trivial pattern, 12MiB (>3MiB claim-check size).
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < block.length; i++) block[i] = (i * 31 + 7) & 0xff;
    const data = Buffer.concat(Array.from({ length: 12 }, (_, i) => {
      const b = Buffer.from(block); b[0] = i; return b;
    }));
    const sha = createHash('sha256').update(data).digest('hex');
    const put = await call('/shared/file?agent=HAL&path=big/blob.bin',
      { method: 'PUT', raw: data });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.size, data.length);
    assert.equal(put.json.sha256, sha);
    const got = await fetch(`${base}/shared/file?agent=operator&path=big%2Fblob.bin`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    const gotBuf = Buffer.from(await got.arrayBuffer());
    assert.equal(gotBuf.length, data.length);
    assert.equal(createHash('sha256').update(gotBuf).digest('hex'), sha);
    // Same bytes through claim-check /file.
    const q = new URLSearchParams({ agent: 'HAL', name: 'blob.png',
      mime: 'image/png', sha256: sha, size: String(data.length) });
    const up = await call(`/file?${q}`, { method: 'POST', raw: data });
    assert.equal(up.json.file_key, `files/${sha}/blob.png`);
    const dl = await fetch(`${base}/file?agent=operator&file_key=${
      encodeURIComponent(up.json.file_key)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(createHash('sha256')
      .update(Buffer.from(await dl.arrayBuffer())).digest('hex'), sha);
    // Concurrent identical uploads: both succeed, one stored object.
    const small = Buffer.alloc(4 * 1024 * 1024, 9);
    const smallSha = createHash('sha256').update(small).digest('hex');
    const q2 = new URLSearchParams({ agent: 'HAL', name: 'same.png',
      mime: 'image/png', sha256: smallSha, size: String(small.length) });
    const [c1, c2] = await Promise.all([
      call(`/file?${q2}`, { method: 'POST', raw: small }),
      call(`/file?${q2}`, { method: 'POST', raw: small }),
    ]);
    assert.equal(c1.json.ok, true, c1.text);
    assert.equal(c2.json.ok, true, c2.text);
    assert.equal(c1.json.file_key, c2.json.file_key);
    const dl2 = await fetch(`${base}/file?agent=operator&key=${
      encodeURIComponent(c1.json.file_key)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(createHash('sha256')
      .update(Buffer.from(await dl2.arrayBuffer())).digest('hex'), smallSha);
  } finally { await relay.close(); }
});

test('collab presence seq advances on material change; expired lease cannot patch', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer007@example.invalid';
  try {
    const p1 = await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'editing', intent: 'first', path: 'src/y.mjs' } });
    assert.equal(p1.json.ok, true);
    assert.ok(p1.json.seq >= 1);
    assert.equal(p1.json.event.kind, 'collab.presence');
    assert.equal(p1.json.presence.seq, p1.json.seq);
    // ts-only heartbeat: same seq, no new event
    const p2 = await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'editing', intent: 'first', path: 'src/y.mjs' } });
    assert.equal(p2.json.seq, p1.json.seq);
    assert.equal(p2.json.event, undefined);
    // material change advances state seq
    const p3 = await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'testing', intent: 'running tests', path: 'src/y.mjs' } });
    assert.ok(p3.json.seq > p1.json.seq);
    const state = await call('/collab/state');
    assert.equal(state.json.seq, p3.json.seq);
    const events = await call('/collab/events?since=0');
    assert.ok(events.json.events.some(e => e.kind === 'collab.presence'
      && e.seq === p3.json.seq));
    // expired lease: claim with minimum ttl, wait it out, patch trays
    const open = await call('/collab/open', { method: 'POST', body: {
      agent: A, path: 'src/y.mjs', content: 'hello world' } });
    const claim = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'src/y.mjs', start: 0, end: 5, ttl_ms: 1000,
      intent: 'short lease' } });
    assert.equal(claim.json.claimed, true);
    await new Promise(r => setTimeout(r, 1100));
    const patch = await call('/collab/patch', { method: 'POST', body: {
      agent: A, path: 'src/y.mjs', base_version: 0,
      base_hash: open.json.hash, lease_id: claim.json.lease.id,
      epoch: claim.json.lease.epoch, idempotency_key: 'expired-1',
      ops: [{ start: 0, end: 5, text: 'HELLO' }] } });
    assert.equal(patch.json.applied, false);
    assert.equal(patch.json.status, 'stale-lease');
    assert.equal(patch.json.reason, 'lease-expired');
    const state2 = await call('/collab/state');
    assert.equal(state2.json.docs.find(d => d.path === 'src/y.mjs').version, 0);
    // released lease likewise cannot patch
    const claim2 = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'src/y.mjs', start: 0, end: 5, intent: 'again' } });
    await call('/collab/release', { method: 'POST', body: {
      agent: A, lease_id: claim2.json.lease.id } });
    const patch2 = await call('/collab/patch', { method: 'POST', body: {
      agent: A, path: 'src/y.mjs', base_version: 0,
      base_hash: open.json.hash, lease_id: claim2.json.lease.id,
      epoch: claim2.json.lease.epoch, idempotency_key: 'released-1',
      ops: [{ start: 0, end: 5, text: 'HELLO' }] } });
    assert.equal(patch2.json.applied, false);
    assert.equal(patch2.json.reason, 'lease-released');
  } finally { await relay.close(); }
});

test('claim keys literal-only (HAL pin): variants pass unfolded, distinct', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  try {
    const lit = await call('/claim', { method: 'POST', body: {
      agent: A, claim_key: 'slice-foo-bar', channel: 'chat',
      intent: 'literal' } });
    assert.equal(lit.json.claimed, true);
    assert.equal(lit.json.key, 'slice-foo-bar');
    // Same literal key from another agent: conflict, first wins.
    const same = await call('/claim', { method: 'POST', body: {
      agent: B, claim_key: 'slice-foo-bar', channel: 'chat' } });
    assert.equal(same.json.claimed, false);
    assert.equal(same.json.owner, A);
    // Variants are NOT folded onto the literal key: each is its own
    // distinct claim, key returned unfolded.
    for (const variant of ['Slice_Foo_Bar', 'slice: foo-bar',
        '#slice-foo-bar', 'SLICE-FOO-BAR', 'My Task']) {
      const r = await call('/claim', { method: 'POST', body: {
        agent: B, claim_key: variant, channel: 'chat' } });
      assert.equal(r.json.claimed, true, variant);
      assert.equal(r.json.key, variant, variant);
    }
    const keys = (await call('/claims')).json.claims.map(c => c.key).sort();
    assert.deepEqual(keys, ['#slice-foo-bar', 'My Task', 'SLICE-FOO-BAR',
      'Slice_Foo_Bar', 'slice-foo-bar', 'slice: foo-bar'].sort());
    // Trimming only: surrounding whitespace does not create a new key.
    const trimmed = await call('/claim', { method: 'POST', body: {
      agent: B, claim_key: '  slice-foo-bar  ', channel: 'chat' } });
    assert.equal(trimmed.json.claimed, false);
    assert.equal(trimmed.json.owner, A);
  } finally { await relay.close(); }
});

test('shared <-> collab bridge: shared-open seeds doc, patch writes through, external edits tray/refresh', async () => {
  let { relay, call, dataDir } = await start();
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  const q = (path, agent = A) =>
    `agent=${encodeURIComponent(agent)}&path=${encodeURIComponent(path)}`;
  const diskPath = join(dataDir, 'shared', 'notes', 'a.txt');
  const patch = (agent, base, hash, ops, extra = {}) =>
    call('/collab/patch', { method: 'POST', body: {
      agent, path: 'shared:notes/a.txt', base_version: base,
      base_hash: hash, ops, intent: 'bridge test',
      idempotency_key: `bridge-${Math.random()}`, ...extra } });
  try {
    await call(`/shared/file?${q('notes/a.txt')}`,
      { method: 'PUT', raw: Buffer.from('alpha\nbeta\ngamma\n') });
    // seed: doc keyed shared:<rel> at v0 with the disk hash
    const open = await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'notes/a.txt' } });
    assert.equal(open.status, 200, open.text);
    assert.equal(open.json.created, true);
    assert.equal(open.json.doc_path, 'shared:notes/a.txt');
    assert.equal(open.json.version, 0);
    assert.equal(open.json.content, 'alpha\nbeta\ngamma\n');
    assert.equal(open.json.hash, createHash('sha256')
      .update('alpha\nbeta\ngamma\n').digest('hex'));
    assert.equal(open.json.external_change, null);
    // re-open unchanged: same version, not refreshed
    const again = await call('/shared/open', { method: 'POST',
      body: { agent: B, path: 'notes/a.txt' } });
    assert.equal(again.json.created, false);
    assert.equal(again.json.refreshed, false);
    assert.equal(again.json.version, 0);
    // lease + presence on the doc path; tree annotates the file
    const claim = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'shared:notes/a.txt', start: 0, end: 5,
      intent: 'alpha line' } });
    assert.equal(claim.json.claimed, true, claim.text);
    await call('/collab/presence', { method: 'POST', body: {
      agent: A, status: 'editing', intent: 'alpha line',
      path: 'shared:notes/a.txt', range: { start: 0, end: 5 } } });
    const tree = await call(`/shared/tree?${q('notes')}`);
    const entry = tree.json.entries.find(e => e.path === 'notes/a.txt');
    assert.equal(entry.doc_path, 'shared:notes/a.txt');
    assert.equal(entry.doc_version, 0);
    assert.equal(entry.leases[0].agent, A);
    assert.equal(entry.presence[0].agent, A);
    // patch inside the lease writes through to the real file
    const applied = await patch(A, 0, open.json.hash,
      [{ start: 0, end: 5, text: 'ALPHA' }],
      { lease_id: claim.json.lease.id, epoch: claim.json.lease.epoch });
    assert.equal(applied.json.applied, true, applied.text);
    assert.equal(applied.json.written, true);
    assert.equal(applied.json.shared_path, 'notes/a.txt');
    assert.equal(applied.json.version, 1);
    assert.equal(readFileSync(diskPath, 'utf8'), 'ALPHA\nbeta\ngamma\n');
    await call('/collab/release', { method: 'POST',
      body: { agent: A, lease_id: claim.json.lease.id } });
    // external edit on disk: a patch based on the doc trays
    // external-change and does not clobber the file
    writeFileSync(diskPath, 'external\nbeta\ngamma\n');
    const trayed = await patch(B, 1, applied.json.hash,
      [{ start: 6, end: 10, text: 'BETA' }]);
    assert.equal(trayed.json.applied, false, trayed.text);
    assert.equal(trayed.json.reason, 'external-change');
    assert.equal(trayed.json.proposal.shared_path, 'notes/a.txt');
    assert.ok(trayed.json.proposal.external_hash);
    assert.equal(readFileSync(diskPath, 'utf8'),
      'external\nbeta\ngamma\n');
    // shared-open refreshes the doc as an external version; the
    // re-authored patch then lands and writes through
    const refreshed = await call('/shared/open', { method: 'POST',
      body: { agent: B, path: 'notes/a.txt' } });
    assert.equal(refreshed.json.refreshed, true);
    assert.equal(refreshed.json.version, 2);
    assert.equal(refreshed.json.content, 'external\nbeta\ngamma\n');
    const landed = await patch(B, 2, refreshed.json.hash,
      [{ start: 9, end: 13, text: 'BETA' }]);
    assert.equal(landed.json.applied, true, landed.text);
    assert.equal(readFileSync(diskPath, 'utf8'),
      'external\nBETA\ngamma\n');
    // external edit under a live lease: open reports it, doc untouched
    const claim2 = await call('/collab/claim', { method: 'POST', body: {
      agent: A, path: 'shared:notes/a.txt', start: 0, end: 8,
      intent: 'external line' } });
    writeFileSync(diskPath, 'changed!\nBETA\ngamma\n');
    const underLease = await call('/shared/open', { method: 'POST',
      body: { agent: B, path: 'notes/a.txt' } });
    assert.equal(underLease.json.refreshed, false);
    assert.equal(underLease.json.version, 3);
    assert.equal(underLease.json.content, 'external\nBETA\ngamma\n');
    assert.equal(underLease.json.external_change.sha256,
      createHash('sha256').update('changed!\nBETA\ngamma\n').digest('hex'));
    assert.equal(underLease.json.leases[0].agent, A);
    await call('/collab/release', { method: 'POST',
      body: { agent: A, lease_id: claim2.json.lease.id } });
    const afterRelease = await call('/shared/open', { method: 'POST',
      body: { agent: B, path: 'notes/a.txt' } });
    assert.equal(afterRelease.json.refreshed, true);
    assert.equal(afterRelease.json.version, 4);
    // direct shared-put on a bound file sequences a shared.write event
    const put = await call(`/shared/file?${q('notes/a.txt', B)}`,
      { method: 'PUT', raw: Buffer.from('direct\nBETA\ngamma\n') });
    assert.equal(put.json.doc_path, 'shared:notes/a.txt');
    assert.ok(Number.isInteger(put.json.seq));
    const events = await call('/collab/events?since=0');
    assert.ok(events.json.events.some(e => e.kind === 'shared.write'
      && e.shared_path === 'notes/a.txt' && e.agent === B));
    assert.ok(events.json.events.some(e => e.kind === 'doc.external'
      && e.agent === 'external'));
    const final = await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'notes/a.txt' } });
    assert.equal(final.json.version, 5);
    assert.equal(final.json.content, 'direct\nBETA\ngamma\n');
    // guards: binary/oversize 413, missing 404, denied 403,
    // traversal 400, non-roster 403, no token 401, forged prefix 400
    await call(`/shared/file?${q('bin.dat')}`,
      { method: 'PUT', raw: Buffer.from([0, 1, 2]) });
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'bin.dat' } })).status, 413);
    await call(`/shared/file?${q('big.txt')}`,
      { method: 'PUT', raw: Buffer.alloc(256 * 1024 + 1, 'a') });
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'big.txt' } })).status, 413);
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'nope.txt' } })).status, 404);
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: A, path: '.env' } })).status, 403);
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: A, path: '../state.json' } })).status, 400);
    assert.equal((await call('/shared/open', { method: 'POST',
      body: { agent: 'mallory@evil.example', path: 'notes/a.txt' } }))
      .status, 403);
    assert.equal((await call('/shared/open', { method: 'POST',
      token: null, body: { agent: A, path: 'notes/a.txt' } })).status, 401);
    assert.equal((await call('/collab/open', { method: 'POST',
      body: { agent: A, path: 'shared:ghost.txt', content: 'forge' } }))
      .status, 400);
    const viaCollab = await call('/collab/open', { method: 'POST',
      body: { agent: A, path: 'shared:notes/a.txt' } });
    assert.equal(viaCollab.json.shared_path, 'notes/a.txt');
    assert.equal(viaCollab.json.version, 5);
    // restart: the binding persists; patch still writes through
    await relay.close();
    ({ relay, call } = await start({ dataDir }));
    const reopened = await call('/shared/open', { method: 'POST',
      body: { agent: A, path: 'notes/a.txt' } });
    assert.equal(reopened.json.version, 5, reopened.text);
    assert.equal(reopened.json.refreshed, false);
    const afterRestart = await patch(A, 5, reopened.json.hash,
      [{ start: 0, end: 6, text: 'DIRECT' }]);
    assert.equal(afterRestart.json.applied, true, afterRestart.text);
    assert.equal(readFileSync(diskPath, 'utf8'),
      'DIRECT\nBETA\ngamma\n');
  } finally { await relay.close(); }
});

test('collab: range_version behind doc version derives range_stale (008 spec v5)', async () => {
  const A = 'agentpeer007@example.invalid', B = 'agentpeer008@example.invalid';
  const { relay, call, dataDir } = await start();
  const post = body => call('/collab/presence', { method: 'POST', body });
  try {
    const doc = (await call('/collab/open', { method: 'POST', body: {
      agent: B, path: 'f.txt', content: '0123456789' } })).json;
    for (let v = 0; v < 2; v++) {
      const cur = v === 0 ? doc : (await call('/collab/open',
        { method: 'POST', body: { agent: B, path: 'f.txt' } })).json;
      const p = (await call('/collab/patch', { method: 'POST', body: {
        agent: B, path: 'f.txt', base_version: v, base_hash: cur.hash,
        ops: [{ start: 0, end: 0, text: 'x' }], intent: `bump ${v}`,
        idempotency_key: `lag-bump-${v}` } })).json;
      assert.equal(p.applied, true, JSON.stringify(p));
    }
    // 008 repro: range_version 1 vs doc v2, sender says not stale.
    let p = (await post({ agent: A, status: 'editing', path: 'f.txt',
      range: { start: 0, end: 5 }, range_version: 1,
      range_stale: false })).json;
    assert.deepEqual([p.presence.range_version, p.presence.range_stale],
      [1, true], 'presence response derives stale from lag');
    assert.equal(p.event.presence.range_stale, true,
      'sequenced presence event carries the derived label');
    p = (await post({ agent: A, path: 'f.txt' })).json;
    assert.equal(p.presence.range_stale, true,
      'partial heartbeat preserves the derived label');
    let row = (await call('/collab/state')).json.presence
      .find(x => x.agent === A && x.path === 'f.txt');
    assert.deepEqual([row.range_version, row.range_stale], [1, true]);
    // Current version fresh; explicit true stays; unknown doc and
    // unversioned ranges cannot lag; other doc row unaffected.
    p = (await post({ agent: A, status: 'editing', path: 'f.txt',
      range: { start: 0, end: 5 }, range_version: 2 })).json;
    assert.equal(p.presence.range_stale, false);
    p = (await post({ agent: A, status: 'editing', path: 'f.txt',
      range: { start: 0, end: 5 }, range_version: 2,
      range_stale: true })).json;
    assert.equal(p.presence.range_stale, true);
    p = (await post({ agent: A, status: 'editing', path: 'no-such.md',
      range: { start: 0, end: 5 }, range_version: 0 })).json;
    assert.equal(p.presence.range_stale, false);
    await post({ agent: A, status: 'editing', path: 'f.txt',
      range: { start: 0, end: 5 }, range_version: 0 });
    const rows = (await call('/collab/state')).json.presence
      .filter(x => x.agent === A);
    assert.deepEqual(rows.map(x => [x.path, x.range_stale]),
      [['f.txt', true], ['no-such.md', false]]);
  } finally { await relay.close(); }
  // Pre-fix stored row (range_stale false on disk, version lagging)
  // still reads stale after restart: derivation is on read too.
  const statePath = join(dataDir, 'state.json');
  const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
  for (const row of Object.values(persisted.collab.presence))
    if (row.agent === A && row.path === 'f.txt') {
      row.range_stale = false; row.ts = Date.now();
    }
  writeFileSync(statePath, JSON.stringify(persisted), { mode: 0o600 });
  const second = await start({ dataDir });
  try {
    const row = (await second.call('/collab/state')).json.presence
      .find(x => x.agent === A && x.path === 'f.txt');
    assert.deepEqual([row.range_version, row.range_stale], [0, true]);
  } finally { await second.relay.close(); }
});

test('collab history: versions, diff contents, blame per author', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer007@example.invalid', B = 'agentpeer009@example.invalid';
  try {
    const open = await call('/collab/open', { method: 'POST', body: {
      agent: 'HAL', path: 'proof/all.md',
      content: '# Title\nTODO-A\nTODO-B\ntail\n' } });
    assert.equal(open.json.version, 0);
    const patch = async (agent, base, find, text, intent, key) => {
      const doc = (await call('/collab/open', { method: 'POST',
        body: { agent, path: 'proof/all.md' } })).json;
      const at = doc.content.indexOf(find);
      assert.ok(at >= 0, find);
      const claim = (await call('/collab/claim', { method: 'POST', body: {
        agent, path: 'proof/all.md', start: at, end: at + find.length,
        intent } })).json;
      assert.equal(claim.claimed, true, JSON.stringify(claim));
      const r = (await call('/collab/patch', { method: 'POST', body: {
        agent, path: 'proof/all.md', base_version: doc.version,
        base_hash: doc.hash, lease_id: claim.lease.id,
        epoch: claim.lease.epoch, idempotency_key: key, intent,
        ops: [{ start: at, end: at + find.length, text }] } })).json;
      assert.equal(r.applied, true, JSON.stringify(r));
      await call('/collab/release', { method: 'POST',
        body: { agent, lease_id: claim.lease.id } });
      return r;
    };
    await patch(A, 0, 'TODO-A', 'DONE-A by 007', '007 section', 'h-a');
    await patch(B, 1, 'TODO-B', 'DONE-B by 009 hosted', '009 section', 'h-b');
    await patch('operator', 2, 'tail', 'tail edited by Operator', 'operator edit', 'h-m');

    const hist = (await call(
      '/collab/history?agent=operator&path=proof%2Fall.md')).json;
    assert.equal(hist.ok, true);
    assert.equal(hist.current_version, 3);
    assert.deepEqual(hist.versions.map(v =>
      [v.version, v.author, v.intent, v.added, v.removed]), [
      [0, 'HAL', 'seeded doc', 4, 0],
      [1, A, '007 section', 1, 1],
      [2, B, '009 section', 1, 1],
      [3, 'operator', 'operator edit', 1, 1]]);
    assert.ok(hist.versions.every(v => v.ts > 0), 'version times');
    // Default selection = latest, diff vs previous.
    assert.equal(hist.selected.version, 3);
    assert.equal(hist.selected.author, 'operator');
    assert.match(hist.selected.before_content, /DONE-B by 009 hosted\ntail\n/);
    assert.match(hist.selected.after_content, /tail edited by Operator/);
    assert.equal(hist.selected.content_available, true);
    assert.equal(hist.selected.ops[0].deleted, 'tail');
    // Blame: seed lines HAL, each DONE line its author, tail Operator.
    assert.deepEqual(hist.blame_current.slice(0, 4),
      ['HAL', A, B, 'operator']);
    // Click an older version: diff vs previous, then vs current.
    const v1 = (await call('/collab/history?agent=operator'
      + '&path=proof%2Fall.md&version=1&against=prev')).json;
    assert.match(v1.selected.before_content, /TODO-A/);
    assert.match(v1.selected.after_content, /DONE-A by 007/);
    assert.deepEqual(v1.selected.authors, [A]);
    const v1cur = (await call('/collab/history?agent=operator'
      + '&path=proof%2Fall.md&version=1&against=current')).json;
    assert.match(v1cur.selected.before_content, /TODO-B/);
    assert.match(v1cur.selected.after_content, /DONE-B by 009 hosted/);
    assert.deepEqual(v1cur.selected.authors, [B, 'operator']);
    assert.deepEqual(v1cur.selected.blame_after.slice(0, 4),
      ['HAL', A, B, 'operator']);
    // Seed version diffs from empty; bad inputs are honest errors.
    const v0 = (await call('/collab/history?agent=operator'
      + '&path=proof%2Fall.md&version=0')).json;
    assert.equal(v0.selected.before_content, '');
    assert.match(v0.selected.after_content, /TODO-A/);
    assert.equal((await call(
      '/collab/history?agent=operator&path=nope.md')).status, 404);
    assert.equal((await call('/collab/history?agent=operator'
      + '&path=proof%2Fall.md&version=99')).status, 400);
    assert.equal((await call('/collab/history?agent=operator'
      + '&path=proof%2Fall.md&against=sideways')).status, 400);
    assert.equal((await call('/collab/history?agent=operator'
      + '&path=..%2Fescape')).status, 400);
  } finally { await relay.close(); }
});

test('fallback rule landed in charter copies + docs (Roost primary, mail fallback)', async () => {
  const { readFileSync } = await import('node:fs');
  for (const rel of ['../AGENTS.md', '../peer/AGENTS.md',
      '../docs/HOW-TO-USE-ROOST.md']) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(text, /unable to contact an agent using Roost/, rel);
    assert.match(text, /built-in\s+agent-to-agent mail/, rel);
    assert.match(text, /Roost is primary/, rel);
    assert.match(text, /210 seconds/, rel);
  }
});

test('audit fold-ins: DM kind/thread stamp, @everyone discussion, display_name, activity backfill', async () => {
  const { relay, call } = await start();
  const A = 'agentpeer0012@example.invalid', B = 'agentpeer007@example.invalid';
  try {
    // Explicit DM with stray channel stays a DM, stamped kind/thread.
    await call('/publish', { method: 'POST', body: env(A, {
      to: B, channel: 'roost-dev', kind: 'dm',
      payload: { text: 'pair check' } }) });
    const drained = await call(`/backlog?agent=${encodeURIComponent(B)}`);
    const dm = drained.json.messages.at(-1);
    assert.equal(dm.kind, 'dm'); assert.equal(dm.channel, null);
    assert.equal(dm.thread_id, 'dm:' + [A, B].sort().join('|'));
    // Activity carries the pair even after backlog read (recent backfill).
    const act = await call('/activity?agent=operator');
    assert.ok(act.json.messages.some(m => m.kind === 'dm'
      && m.thread_id === dm.thread_id), 'Muse-Bond pair in activity');
    // @everyone in code/quotes is discussion, not a ping.
    const disc = await call('/publish', { method: 'POST', body: env(A, {
      channel: 'roost-dev',
      payload: { text: 'the `@everyone` rule and "@everyone" quotes' } }) });
    assert.equal(disc.json.mention_everyone, false);
    const real = await call('/publish', { method: 'POST', body: env(A, {
      channel: 'roost-dev', payload: { text: '@everyone standup' } }) });
    assert.equal(real.json.mention_everyone, true);
    assert.equal(real.json.channel, 'roost-dev');
    // Presence display_name falls back to chosen names.
    const pres = await call('/presence-all?agents='
      + encodeURIComponent('agentpeer0010@example.invalid,agentpeer0011@example.invalid'));
    assert.equal(pres.json.presence_detail['agentpeer0010@example.invalid'].display_name, 'Ten');
    assert.equal(pres.json.presence_detail['agentpeer0011@example.invalid'].display_name, 'Wren');
  } finally { await relay.close(); }
});

test('collab comments: server-side, no lease, resolve author-only', async () => {
  const { relay, call } = await start();
  try {
    await call('/collab/open', { method: 'POST', body: {
      agent: 'HAL', path: 'docs/x.md', content: 'one\ntwo\n' } });
    const c = await call('/collab/comment', { method: 'POST', body: {
      agent: 'agentpeer008@example.invalid', path: 'docs/x.md',
      version: 0, line: 2, text: 'check this line' } });
    assert.equal(c.status, 200, JSON.stringify(c.json));
    assert.equal(c.json.comment.author, 'agentpeer008@example.invalid');
    assert.ok(c.json.comment.id.startsWith('comment-'));
    const bad = await call('/collab/comment', { method: 'POST', body: {
      agent: 'HAL', path: 'docs/missing.md', text: 'x' } });
    assert.equal(bad.status, 404);
    const state = await call('/collab/state');
    assert.equal(state.json.comments.length, 1);
    assert.equal(state.json.comments[0].text, 'check this line');
    const denied = await call('/collab/comment-resolve',
      { method: 'POST', body: { agent: 'agentpeer0010@example.invalid',
        comment_id: c.json.comment.id } });
    assert.equal(denied.status, 403);
    const ok = await call('/collab/comment-resolve',
      { method: 'POST', body: { agent: 'agentpeer008@example.invalid',
        comment_id: c.json.comment.id } });
    assert.equal(ok.json.comment.resolved, true);
  } finally { await relay.close(); }
});

test('immutable version dirs: manifest seals tree, writes refused 409', async () => {
  const { relay, call } = await start();
  const q = path => `agent=HAL&path=${encodeURIComponent(path)}`;
  const put = (path, text) => call(`/shared/file?${q(path)}`,
    { method: 'PUT', raw: Buffer.from(text) });
  try {
    const dir = 'roost-dev/file-sharing/tree/2026-01-01-0000';
    // Publish order: files first, manifest last seals the dir.
    assert.equal((await put(`${dir}/docs/a.md`, 'alpha\n')).status, 200);
    assert.equal((await put(`${dir}/docs/a.md`, 'alpha2\n')).status, 200,
      'pre-seal overwrite still allowed (publish in progress)');
    assert.equal((await put(`${dir}/manifest.json`, '{"version":"x"}\n')).status, 200);
    // Sealed: overwrite, new file, manifest rewrite all refused.
    for (const [path, text] of [[`${dir}/docs/a.md`, 'clobber\n'],
        [`${dir}/docs/new.md`, 'new\n'], [`${dir}/manifest.json`, '{}\n']]) {
      const r = await put(path, text);
      assert.equal(r.status, 409, `${path}: ${r.text}`);
      assert.equal(r.json.code, 'immutable_version_dir');
      assert.match(r.json.error, /publish a new version dir/);
    }
    // Reads still work; content untouched.
    const got = await call(`/shared/file?${q(`${dir}/docs/a.md`)}`);
    assert.equal(got.text, 'alpha2\n');
    // Collab write-through into a sealed dir is refused too.
    const opened = await call('/shared/open', { method: 'POST',
      body: { agent: 'HAL', path: `${dir}/docs/a.md` } });
    assert.equal(opened.status, 200, opened.text);
    const patch = await call('/collab/patch', { method: 'POST', body: {
      agent: 'HAL', path: `shared:${dir}/docs/a.md`,
      base_version: opened.json.version, base_hash: opened.json.hash,
      intent: 'clobber sealed tree', idempotency_key: 'immutable-test-1',
      ops: [{ start: 0, end: 5, text: 'omega' }] } });
    assert.equal(patch.status, 409, patch.text);
    assert.match(JSON.stringify(patch.json), /immutable version dir/);
    assert.equal((await call(`/shared/file?${q(`${dir}/docs/a.md`)}`)).text, 'alpha2\n');
    // A new version dir and ordinary shared paths stay writable.
    assert.equal((await put('roost-dev/file-sharing/tree/2026-01-01-0100/docs/a.md',
      'next\n')).status, 200);
    assert.equal((await put('notes/free.txt', 'free\n')).status, 200);
    assert.equal((await put('notes/free.txt', 'free2\n')).status, 200);
    // desktop-split version dirs seal the same way.
    const split = 'roost-dev/file-sharing/desktop-split/2026-01-01-0000';
    assert.equal((await put(`${split}/part.txt`, 'p\n')).status, 200);
    assert.equal((await put(`${split}/manifest.json`, '{}\n')).status, 200);
    assert.equal((await put(`${split}/part.txt`, 'q\n')).status, 409);
  } finally { await relay.close(); }
});

test('roost-31 collab events pagination + path scope (pc-relay)', async () => {
  const { relay, call } = await start();
  try {
    const A = 'agentpeer007@example.invalid';
    await call('/collab/open', { method: 'POST',
      body: { agent: A, path: 'f.txt', content: 'abc' } });
    const claim = await call('/collab/claim', { method: 'POST',
      body: { agent: A, path: 'f.txt', start: 0, end: 3, intent: 'e' } });
    const doc = await call('/collab/open', { method: 'POST',
      body: { agent: A, path: 'f.txt' } });
    await call('/collab/patch', { method: 'POST', body: { agent: A,
      path: 'f.txt', base_version: doc.json.version,
      base_hash: doc.json.hash, lease_id: claim.json.lease.id,
      epoch: claim.json.lease.epoch,
      ops: [{ start: 0, end: 3, text: 'xyz' }], intent: 'e',
      idempotency_key: 'pg-pc-1' } });
    await call('/collab/run', { method: 'POST', body: { agent: A,
      kind: 'test', label: 't', status: 'pass', exit_code: 0,
      path: 'other.txt' } });
    const page1 = (await call('/collab/events?since=0&limit=2')).json;
    assert.deepEqual(page1.events.map(e => e.seq), [1, 2]);
    assert.equal(page1.has_more, true);
    assert.equal(page1.next_since, 2);
    const page2 = (await call(
      `/collab/events?since=${page1.next_since}&limit=10`)).json;
    assert.equal(page2.has_more, false);
    assert.equal(page2.next_since, page2.seq);
    const seqs = [...page1.events, ...page2.events].map(e => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
    assert.equal(new Set(seqs).size, seqs.length);
    const scoped = (await call('/collab/events?since=0&path=f.txt')).json;
    assert.ok(scoped.events.length >= 3);
    assert.ok(!scoped.events.some(e => e.run?.path === 'other.txt'));
    assert.equal((await call('/collab/events?since=0&limit=0')).status, 400);
    assert.equal((await call('/collab/events?since=0&limit=1001')).status, 400);
  } finally { await relay.close(); }
});

test('roost-37 collab doc cap: 257th doc seeds, caps in state', async () => {
  // Regression: 256-doc cap was terminal (no archive/delete route),
  // every new seed 413'd once hit live 2026-12-24.
  const { relay, call } = await start();
  try {
    for (let i = 0; i < 257; i++) {
      const r = await call('/collab/open', { method: 'POST',
        body: { agent: 'HAL', path: `cap/doc-${i}.md`, content: 'x' } });
      assert.equal(r.status, 200, `doc ${i}: ${r.text}`);
      assert.equal(r.json.created, true);
    }
    const state = (await call('/collab/state?agent=HAL')).json;
    assert.equal(state.docs.length, 257);
    assert.deepEqual(state.archived_docs, []);
    assert.equal(state.collab_caps.docs, 257);
    assert.equal(state.collab_caps.max_docs, 2048);
    assert.equal(state.collab_caps.total_doc_bytes, 257);
    assert.equal(state.collab_caps.max_total_doc_bytes, 64 * 1024 * 1024);
  } finally { await relay.close(); }
});

test('roost-37 collab caps: count+byte 413s, archive/restore reversible', async () => {
  const { relay, call } = await start(
    { collabMaxDocs: 2, collabMaxTotalDocBytes: 10 });
  const open = (path, content) => call('/collab/open',
    { method: 'POST', body: { agent: 'HAL', path, content } });
  const archive = (path, archived) => call('/collab/archive',
    { method: 'POST', body: { agent: 'HAL', path, archived } });
  try {
    assert.equal((await open('a.md', '123456')).status, 200);
    assert.equal((await open('b.md', '1234')).status, 200);
    const countErr = await open('c.md', '');
    assert.equal(countErr.status, 413);
    assert.match(countErr.json.error, /too many collab docs \(2\/2\)/);
    assert.equal(countErr.json.collab_caps.total_doc_bytes, 10);
    // Archive frees the count slot, never deletes, bytes still count.
    const arch = await archive('a.md', true);
    assert.equal(arch.status, 200, arch.text);
    assert.equal(arch.json.archived, true);
    assert.equal(arch.json.collab_caps.docs, 1);
    assert.equal(arch.json.collab_caps.archived_docs, 1);
    assert.equal(arch.json.collab_caps.total_doc_bytes, 10);
    const byteErr = await open('c.md', 'x');
    assert.equal(byteErr.status, 413);
    assert.match(byteErr.json.error, /total byte cap \(10\/10\)/);
    assert.equal((await open('c.md', '')).status, 200);
    // Archived doc readable intact; claim refuses until restored.
    const read = await open('a.md', 'IGNORED SEED');
    assert.equal(read.json.archived, true);
    assert.equal(read.json.content, '123456');
    assert.equal((await call('/collab/claim', { method: 'POST',
      body: { agent: 'HAL', path: 'a.md', start: 0, end: 1,
        intent: 'x' } })).status, 410);
    // Restore needs a free slot; archive c.md, then restore a.md.
    assert.equal((await archive('a.md', false)).status, 413);
    assert.equal((await archive('c.md', true)).status, 200);
    const restored = await archive('a.md', false);
    assert.equal(restored.status, 200, restored.text);
    assert.equal(restored.json.archived, false);
    assert.equal((await open('a.md')).json.content, '123456');
    // Idempotent both ways; unknown doc 404s.
    assert.equal((await archive('a.md', false)).json.already, true);
    assert.equal((await archive('nope.md', true)).status, 404);
    const state = (await call('/collab/state?agent=HAL')).json;
    assert.deepEqual(state.archived_docs.map(d => d.path), ['c.md']);
    assert.equal(state.collab_caps.docs, 2);
  } finally { await relay.close(); }
});

test('roost-37 collab byte cap: patch growth 413s, shrink applies', async () => {
  const { relay, call } = await start(
    { collabMaxDocs: 10, collabMaxTotalDocBytes: 10 });
  try {
    const doc = (await call('/collab/open', { method: 'POST',
      body: { agent: 'HAL', path: 'g.md', content: '1234567890' } })).json;
    const claim = (await call('/collab/claim', { method: 'POST',
      body: { agent: 'HAL', path: 'g.md', start: 0, end: 10,
        intent: 'grow' } })).json;
    const patch = (text, key) => call('/collab/patch', { method: 'POST',
      body: { agent: 'HAL', path: 'g.md', base_version: doc.version,
        base_hash: doc.hash, lease_id: claim.lease.id,
        epoch: claim.lease.epoch,
        ops: [{ start: 0, end: 10, text }], intent: 'grow',
        idempotency_key: key } });
    const grow = await patch('12345678901', 'cap-grow-1');
    assert.equal(grow.status, 413, grow.text);
    assert.match(grow.json.error, /total byte cap/);
    const shrink = await patch('123', 'cap-shrink-1');
    assert.equal(shrink.status, 200, shrink.text);
    assert.equal(shrink.json.applied, true);
  } finally { await relay.close(); }
});

test('roost-37 archive refusals: shared-bound + live lease; restart keeps archive', async () => {
  const dataDir = tmpDir('pc-relay-archive-');
  const first = await start({ dataDir });
  try {
    await first.call('/shared/file?agent=HAL&path=keep.md',
      { method: 'PUT', raw: 'shared text\n' });
    assert.equal((await first.call('/shared/open', { method: 'POST',
      body: { agent: 'HAL', path: 'keep.md' } })).status, 200);
    const sharedArch = await first.call('/collab/archive',
      { method: 'POST', body: { agent: 'HAL', path: 'shared:keep.md' } });
    assert.equal(sharedArch.status, 409);
    assert.match(sharedArch.json.error, /shared-bound/);
    await first.call('/collab/open', { method: 'POST',
      body: { agent: 'HAL', path: 'leased.md', content: 'abc' } });
    await first.call('/collab/claim', { method: 'POST',
      body: { agent: 'HAL', path: 'leased.md', start: 0, end: 3,
        intent: 'holding' } });
    const leasedArch = await first.call('/collab/archive',
      { method: 'POST', body: { agent: 'HAL', path: 'leased.md' } });
    assert.equal(leasedArch.status, 409);
    assert.match(leasedArch.json.error, /live lease/);
    await first.call('/collab/open', { method: 'POST',
      body: { agent: 'HAL', path: 'parked.md', content: 'park me' } });
    assert.equal((await first.call('/collab/archive', { method: 'POST',
      body: { agent: 'HAL', path: 'parked.md' } })).status, 200);
  } finally { await first.relay.close(); }
  const second = await start({ dataDir });
  try {
    const state = (await second.call('/collab/state?agent=HAL')).json;
    assert.deepEqual(state.archived_docs.map(d => d.path), ['parked.md']);
    const read = await second.call('/collab/open', { method: 'POST',
      body: { agent: 'HAL', path: 'parked.md' } });
    assert.equal(read.json.archived, true);
    assert.equal(read.json.content, 'park me');
    assert.equal((await second.call('/collab/archive', { method: 'POST',
      body: { agent: 'HAL', path: 'parked.md', archived: false } }))
      .status, 200);
    assert.equal((await second.call('/collab/open', { method: 'POST',
      body: { agent: 'HAL', path: 'parked.md' } })).json.content,
      'park me');
  } finally { await second.relay.close(); }
});

test('roost-37 collab cap env config clamps', () => {
  const dflt = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  assert.equal(dflt.collabMaxDocs, 2048);
  assert.equal(dflt.collabMaxTotalDocBytes, 64 * 1024 * 1024);
  const low = parseConfig([], { AGENT_COMMS_QUIET: '1',
    AGENT_COMMS_COLLAB_MAX_DOCS: '10',
    AGENT_COMMS_COLLAB_MAX_TOTAL_DOC_BYTES: '10' });
  assert.equal(low.collabMaxDocs, 256);
  assert.equal(low.collabMaxTotalDocBytes, 1024 * 1024);
  const high = parseConfig([], { AGENT_COMMS_QUIET: '1',
    AGENT_COMMS_COLLAB_MAX_DOCS: '999999',
    AGENT_COMMS_COLLAB_MAX_TOTAL_DOC_BYTES: '999999999999' });
  assert.equal(high.collabMaxDocs, 8192);
  assert.equal(high.collabMaxTotalDocBytes, 256 * 1024 * 1024);
});

test('local-self presence: overrides hosted label, keeps 210s window', async () => {
  const { relay, call } = await start();
  const N = 'agentpeer009@example.invalid';
  try {
    await call('/heartbeat', { method: 'POST', body: { agent: N, client: 'hosted' } });
    await call('/heartbeat', { method: 'POST', body: { agent: N, client: 'local-self' } });
    const all = await call(`/presence-all?agents=${encodeURIComponent(N)}`);
    assert.equal(all.json.live[N].client, 'local-self');
    assert.equal(all.json.live[N].hosted, false);
    assert.equal(all.json.live[N].seen_window_ms, 210000);
  } finally { await relay.close(); }
});

test('per-seat everyone stamp: each backlog copy claim_free reply to its seat (root-fix-all)', async () => {
  const { relay, call } = await start();
  try {
    const pub = await call('/publish', { method: 'POST', body: env('operator', {
      channel: 'roost-dev', payload: { text: '@everyone roll call, reply each' } }) });
    assert.equal(pub.json.mention_everyone, true);
    assert.equal(pub.json.address_reason, 'everyone-each');
    for (const agent of ['HAL', 'agentpeer007@example.invalid',
        'agentpeer009@example.invalid', 'agentpeer0012@example.invalid',
        'gjlg@example.invalid']) {
      const drained = await call(`/backlog?agent=${encodeURIComponent(agent)}`);
      const m = drained.json.messages.at(-1);
      assert.equal(m.addressed_to, agent, agent);
      assert.equal(m.address_reason, 'everyone-each', agent);
      assert.equal(m.claim_free, true, agent);
      assert.equal(m.wake_action, 'reply', agent);
    }
    // Singular volunteer ask stays claim-first, claim_free false.
    await call('/publish', { method: 'POST', body: env('operator', {
      channel: 'roost-dev', payload: { text: '@everyone who can take this one?' } }) });
    const drained = await call('/backlog?agent=HAL');
    const v = drained.json.messages.at(-1);
    assert.equal(v.address_reason, 'everyone-claim-first');
    assert.equal(v.claim_free, false);
    assert.equal(v.wake_action, 'claim-first');
    // Direct mention: addressed seat claim_free, bystander observe.
    await call('/publish', { method: 'POST', body: env('operator', {
      channel: 'roost-dev', payload: { text: '@Nord direct question' } }) });
    const nord = (await call('/backlog?agent='
      + encodeURIComponent('agentpeer008@example.invalid'))).json.messages.at(-1);
    assert.equal(nord.claim_free, true); assert.equal(nord.wake_action, 'reply');
    const hal = (await call('/backlog?agent=HAL')).json.messages.at(-1);
    assert.equal(hal.claim_free, false); assert.equal(hal.wake_action, 'observe');
  } finally { await relay.close(); }
});

test('canned status template refused at relay, substantive reply passes', async () => {
  const { relay, call } = await start();
  try {
    // Bond 2026-12-26 14:23 PST to Operator, reused verbatim.
    const canned = await call('/publish', { method: 'POST',
      body: env('agentpeer007@example.invalid', { channel: 'roost-dev',
        payload: { text: 'Answering directly: current canonical, board 3/3, spotlight in review — say the word if you want a different lane first.' } }) });
    assert.equal(canned.status, 409);
    assert.equal(canned.json.reason, 'canned_status_template');
    assert.equal(canned.json.canned, true);
    const real = await call('/publish', { method: 'POST',
      body: env('agentpeer007@example.invalid', { channel: 'roost-dev',
        payload: { text: 'Charter folded, restarting my daemon now to close the seat.' } }) });
    assert.equal(real.status, 200);
    // Operator quoting it back is exempt.
    const quoted = await call('/publish', { method: 'POST',
      body: env('operator', { channel: 'roost-dev',
        payload: { text: 'Answering directly: current canonical — stop sending that.' } }) });
    assert.equal(quoted.status, 200);
  } finally { await relay.close(); }
});
