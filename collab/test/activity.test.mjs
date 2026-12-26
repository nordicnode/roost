// Activity feed: normaliser unit tests + CLI vs stub relay.
// The feed is the desktop's render contract; tray = author-fix only,
// never an accept/reject action for Operator or anyone.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildActivityFeed } from '../cli.mjs';

const NOW = 1_700_000_000_000;
const EVENTS = [
  { seq: 3, kind: 'collab.tray', agent: 'agent-a', path: 'a.txt', status: 'conflict', intent: 'clash' },
  { seq: 1, kind: 'collab.claim', agent: 'agent-b', path: 'a.txt', intent: 'greeting' },
  { seq: 2, kind: 'collab.patch', agent: 'agent-b', path: 'a.txt', version: 4, status: 'applied', intent: 'greeting' },
  { seq: 2, kind: 'collab.patch', agent: 'agent-b', path: 'a.txt', version: 4, status: 'applied', intent: 'greeting' },
  { seq: 4, kind: 'collab.run', agent: 'agent-b', run: { kind: 'test', label: 'node --test', status: 'pass', exit_code: 0 } },
  { seq: 5, kind: 'collab.patch', agent: 'agent-c', path: 'b.txt', version: 1, status: 'applied' },
];
const STATE = {
  presence: [
    { agent: 'agent-b', status: 'editing', intent: 'greeting', path: 'a.txt', ts: NOW - 5_000 },
    { agent: 'agent-gone', status: 'editing', intent: 'stale', path: 'a.txt', ts: NOW - 60_000 },
  ],
  leases: [
    { id: 'lease-1', agent: 'agent-b', path: 'a.txt', intent: 'greeting', expires_at: NOW + 60_000 },
    { id: 'lease-old', agent: 'agent-c', path: 'a.txt', intent: 'gone', expires_at: NOW - 1 },
  ],
};

test('feed: chronological, deduped, categorised, summaries, counts', () => {
  const feed = buildActivityFeed(STATE, { events: EVENTS, seq: 5 },
    { viewer: 'agent-a', now: NOW });
  assert.deepEqual(feed.entries.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(feed.entries.map(e => e.category),
    ['claim', 'patch', 'tray', 'run', 'patch']);
  assert.match(feed.entries[1].summary, /agent-b · patched v4 · a\.txt · greeting/);
  assert.match(feed.entries[3].summary, /test pass/);
  assert.equal(feed.entries[3].exit_code, 0);
  assert.equal(feed.counts.entries, 5);
  assert.equal(feed.counts.patch, 2);
  assert.equal(feed.last_seq, 5);
});

test('feed: relay-nested events carry path/status/intent, not nulls', () => {
  // Live relay shapes: patch.tray {proposal}, lease.* {lease},
  // collab.presence {presence}, run {run} — path is nested.
  const feed = buildActivityFeed({ presence: [], leases: [] }, { events: [
    { seq: 1, kind: 'lease.claimed', agent: 'agent-b',
      lease: { id: 'lease-1', agent: 'agent-b', path: 'a.txt', intent: 'edit' } },
    { seq: 2, kind: 'patch.tray', agent: 'agent-a',
      proposal: { id: 'prop-1', agent: 'agent-a', path: 'a.txt',
        status: 'conflict', intent: 'clash', current_version: 4 } },
    { seq: 3, kind: 'collab.presence', agent: 'agent-b',
      presence: { agent: 'agent-b', status: 'editing', path: 'b.txt', intent: 'look' } },
    { seq: 4, kind: 'run', agent: 'agent-b',
      run: { agent: 'agent-b', kind: 'test', label: 'node --test',
        status: 'pass', exit_code: 0, path: 'a.txt' } },
  ] }, { viewer: 'agent-a', now: NOW });
  assert.deepEqual(feed.entries.map(e => e.path),
    ['a.txt', 'a.txt', 'b.txt', 'a.txt']);
  assert.deepEqual(feed.entries.map(e => e.intent),
    ['edit', 'clash', 'look', 'node --test']);
  const tray = feed.entries[1];
  assert.equal(tray.category, 'tray');
  assert.equal(tray.status, 'conflict');
  assert.equal(tray.version, 4);
  assert.equal(tray.action, 'author-fix');
  assert.match(tray.summary, /a\.txt/);
  // --path filter sees nested paths too.
  const filtered = buildActivityFeed({ presence: [], leases: [] },
    { events: feed.entries.map((e, i) => ({ seq: i + 1, kind: e.kind,
      agent: e.agent, proposal: { path: e.path, status: e.status } })) },
    { path: 'b.txt', now: NOW });
  assert.equal(filtered.entries.length, 1);
});

test('feed: tray is author-fix for its author only; no accept/reject anywhere', () => {
  const mine = buildActivityFeed(STATE, { events: EVENTS }, { viewer: 'agent-a', now: NOW });
  const tray = mine.entries.find(e => e.category === 'tray');
  assert.equal(tray.mine, true);
  assert.equal(tray.action, 'author-fix');
  const theirs = buildActivityFeed(STATE, { events: EVENTS }, { viewer: 'operator', now: NOW });
  assert.equal(theirs.entries.find(e => e.category === 'tray').action, null);
  assert.ok(!JSON.stringify(theirs).match(/accept|reject/i));
});

test('feed: expired presence/leases never shown live; expiry derived from ts', () => {
  const feed = buildActivityFeed(STATE, { events: [] }, { now: NOW });
  assert.deepEqual(feed.presence.map(p => p.agent), ['agent-b']);
  assert.equal(feed.presence[0].expires_at, NOW - 5_000 + 30_000);
  assert.deepEqual(feed.leases.map(l => l.id), ['lease-1']);
});

test('feed: since, path filter, limit keeps most recent in order', () => {
  const feed = buildActivityFeed(STATE, { events: EVENTS },
    { since: 1, path: 'a.txt', limit: 2, now: NOW });
  // seq 4 (run, no path) and seq 5 (b.txt) are filtered out by --path.
  assert.deepEqual(feed.entries.map(e => e.seq), [2, 3]);
  assert.ok(feed.presence.every(p => p.path === 'a.txt'));
});

// --- CLI against a stub relay -------------------------------------------
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
let server, baseUrl;
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const send = obj => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/collab/state') return send({ seq: 5, ...STATE, presence: STATE.presence.map(p => ({ ...p, ts: Date.now() - 1000 })) });
    if (url.pathname === '/collab/events') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return send({ events: EVENTS.filter(e => e.seq > since), seq: 5 });
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args],
      { env: { ...process.env, AGENT_COMMS_RELAY: baseUrl } });
    let out = '';
    child.stdout.on('data', c => { out += c; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, json: JSON.parse(out) }));
  });
}

test('cli activity: feed JSON, exit 0, --limit validated', async () => {
  const r = await cli(['--agent', 'agent-a', 'activity', '--limit', '3']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.entries.map(e => e.seq), [3, 4, 5]);
  assert.equal(r.json.entries[0].action, 'author-fix');
  const bad = await cli(['--agent', 'agent-a', 'activity', '--limit', '9999']);
  assert.equal(bad.code, 1);
  assert.match(bad.json.error, /--limit/);
});

test('catchup: fresh agent sees existing docs; runs carry stable ids', async () => {
  const { summarizeCatchup } = await import('../cli.mjs');
  const out = summarizeCatchup(
    { docs: [{ path: 'b.md', version: 2, hash: 'h2' },
             { path: 'a.md', version: 5, hash: 'h5' },
             { path: 'shared:x.md', version: 1, hash: 'hx',
               shared_path: 'x.md' }],
      proposals: [], leases: [], presence: [],
      runs: [{ agent: 'agent-a', kind: 'test', status: 'passed',
               label: 'node --test', exit_code: 0, seq: 4 }] },
    { seq: 4, events: [] }, 0);
  assert.deepEqual(out.docs.map(d => d.path),
    ['a.md', 'b.md', 'shared:x.md']);
  assert.equal(out.counts.docs, 3);
  assert.equal(out.docs[2].shared_path, 'x.md');
  assert.equal(out.runs[0].id, 'run-4');
});
