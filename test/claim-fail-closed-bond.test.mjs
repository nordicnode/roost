// slice-claim-fail-closed-bond isolated black-box tests.
// Real peer/watchdog files, temp HOME, stub relay, fake peer child.
// Never touches the live daemon/config/relay.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  readdirSync, existsSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

// Folded into canonical peer/ 2026-12-24 (Bond patch vs ack fold
// f2887086): paths point at the repo canonical files, not Bond's
// installed copies. Test logic otherwise unchanged (19/19).
const PEER = new URL('../peer/agent-peer.mjs', import.meta.url).pathname;
const WATCHDOG = new URL('../peer/watchdog.mjs', import.meta.url).pathname;
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  console.log(cond ? 'ok' : 'FAIL', name, extra);
  cond ? pass++ : fail++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- stub relay ---
let mode = 'won', typingCalls = 0;
const server = createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code,
      { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/typing')) { typingCalls++; return send(200, { ok: true }); }
    if (req.url.startsWith('/heartbeat')) return send(200, { ok: true });
    if (req.url.startsWith('/backlog')) return send(200, { messages: [] });
    if (req.url.startsWith('/claim')) {
      let key = 'slice-x'; try { key = JSON.parse(body).claim_key || key; } catch {}
      if (mode === '500') return send(500, { ok: false, error: 'boom' });
      if (mode === '429') return send(429, { ok: false });
      if (mode === 'malformed') return send(200, { ok: true });
      if (mode === 'lost') return send(200, { ok: true, claimed: false,
        owner: 'other-agent', claim: { key, owner: 'other-agent',
          channel: 'roost-dev', expires_at: Date.now() + 60000 } });
      return send(200, { ok: true, claimed: true, epoch: 1,
        claim: { key, channel: 'roost-dev',
          expires_at: Date.now() + 300000 } });
    }
    return send(404, { ok: false });
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const relay = `http://127.0.0.1:${server.address().port}`;

// async spawn: spawnSync would block this process's event loop and
// the in-process stub relay could never answer
function peerRun(home, args, relayUrl = relay) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [PEER, ...args], {
      env: { ...Object.fromEntries(Object.entries(process.env)
          .filter(([k]) => !/proxy/i.test(k))),
        NODE_USE_ENV_PROXY: '0',
        HOME: home, AGENT_ID: 'bond-test@example.com',
        AGENT_COMMS_RELAY_URL: relayUrl,
        AGENT_COMMS_RELAY_TOKEN: 'test-token',
        AGENT_COMMS_PROCESSED_WAKE: join(home, 'processed-wake.json') } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    const killer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.once('exit', status => {
      clearTimeout(killer);
      let json = null;
      try { json = JSON.parse(stdout.trim().split('\n').at(-1)); } catch {}
      resolve({ status, stdout, stderr, json });
    });
  });
}
const claim = (home, key, url) => peerRun(home,
  ['claim', key, '--channel', 'roost-dev', 'test intent'], url);

// --- claim fail-closed ---
{
  const home = mkdtempSync(join(tmpdir(), 'bond-claim-'));
  mode = '500'; typingCalls = 0;
  let r = await claim(home, 'slice-fail-closed-a');
  ok('relay 500 -> claimed:false fail_closed exit3',
    r.status === 3 && r.json?.claimed === false
    && r.json?.fail_closed === true
    && r.json?.reason === 'relay-claim-http-500', JSON.stringify(r.json));
  ok('relay 500 -> no typing', typingCalls === 0);
  mode = 'won';
  r = await claim(home, 'slice-fail-closed-a');
  ok('local lease rolled back: retry after 500 wins',
    r.status === 0 && r.json?.claimed === true && r.json?.relay === true);

  mode = '429'; r = await claim(home, 'slice-fail-closed-b');
  ok('relay 429 -> fail_closed', r.json?.claimed === false
    && r.json?.fail_closed === true
    && r.json?.reason === 'relay-claim-http-429');
  mode = 'malformed'; r = await claim(home, 'slice-fail-closed-c');
  ok('malformed 200 (no claimed) -> fail_closed unconfirmed',
    r.json?.claimed === false && r.json?.fail_closed === true
    && r.json?.reason === 'relay-claim-unconfirmed');
  r = await claim(home, 'slice-fail-closed-d', 'http://127.0.0.1:1');
  ok('relay unreachable -> fail_closed', r.json?.claimed === false
    && r.json?.fail_closed === true);
  mode = 'lost'; r = await claim(home, 'slice-fail-closed-e');
  ok('relay lost -> claimed:false silent owner named',
    r.json?.claimed === false && r.json?.silent === true
    && r.json?.owner === 'other-agent');
  mode = 'won'; r = await claim(home, 'slice-fail-closed-e');
  ok('lost claim local lease rolled back: retry wins',
    r.json?.claimed === true);
}

// --- atomic state ---
{
  const home = mkdtempSync(join(tmpdir(), 'bond-state-'));
  const cfg = join(home, '.config/agent-comms');
  mode = 'won';
  let r = await peerRun(home, ['--once']);
  const statePath = join(cfg, 'bond_test_example_com-state.json');
  let st = null; try { st = JSON.parse(readFileSync(statePath, 'utf8')); } catch {}
  ok('--once writes valid state.json', r.status === 0 && !!st
    && st.initialized === true, r.stdout?.slice(0, 200));
  ok('state mode 0600', (statSync(statePath).mode & 0o777) === 0o600);
  ok('no tmp leftovers after save',
    !readdirSync(cfg).some(f => f.includes('.tmp-')));

  // reader never sees torn state across repeated saves
  let torn = 0, reads = 0, stop = false;
  const reader = (async () => { while (!stop) {
    try { JSON.parse(readFileSync(statePath, 'utf8')); reads++; }
    catch (e) { if (e.code !== 'ENOENT') torn++; }
    await sleep(1);
  } })();
  for (let i = 0; i < 15; i++) await peerRun(home, ['--once']);
  stop = true; await reader;
  ok('concurrent reader: 0 torn state reads', torn === 0 && reads > 20,
    `reads=${reads} torn=${torn}`);

  // corrupt state quarantined, not silently reset
  writeFileSync(statePath, '{"seq":99,"seen":["x"');
  r = await claim(home, 'slice-fail-closed-corrupt');
  const quarantined = readdirSync(cfg)
    .filter(f => f.includes('-state.json.corrupt-'));
  ok('corrupt state quarantined + claim still works',
    quarantined.length === 1 && r.json?.claimed === true,
    quarantined.join(','));
  r = await peerRun(home, ['--once']);
  st = JSON.parse(readFileSync(statePath, 'utf8'));
  ok('state rebuilt valid+initialized after quarantine',
    st.initialized === true);
}

// --- watchdog SIGKILL escalation + respawn race ---
async function watchdogScenario(name, fakePeer, waitMs, check) {
  const home = mkdtempSync(join(tmpdir(), 'bond-wd-'));
  const dir = join(home, 'wd'); mkdirSync(dir, { recursive: true });
  copyFileSync(WATCHDOG, join(dir, 'watchdog.mjs'));
  writeFileSync(join(dir, 'agent-peer.mjs'), fakePeer);
  const child = spawn(process.execPath, [join(dir, 'watchdog.mjs')], {
    env: { ...process.env, HOME: home, AGENT_ID: 'bond-test@example.com',
      WATCHDOG_STALE_MS: '300', WATCHDOG_CHECK_MS: '100',
      WATCHDOG_KILL_GRACE_MS: '1500' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => out += d);
  await sleep(waitMs);
  const cfg = join(home, '.config/agent-comms');
  let lifecycle = '';
  try { lifecycle = readFileSync(
    join(cfg, 'bond_test_example_com-lifecycle.jsonl'), 'utf8'); } catch {}
  await check({ home, cfg, lifecycle, out, child });
  // shutdown: SIGTERM watchdog; must exit (escalating if needed)
  const exited = new Promise(r => child.once('exit', (c, s) => r({ c, s })));
  child.kill('SIGTERM');
  const res = await Promise.race([exited, sleep(6000).then(() => null)]);
  ok(`${name}: watchdog exits on SIGTERM (no orphan)`, !!res,
    JSON.stringify(res));
  if (!res) child.kill('SIGKILL');
}

await watchdogScenario('sigkill-ignoring-child', `
process.on('SIGTERM', () => {}); // ignore: force SIGKILL escalation
setInterval(() => {}, 1000);
`, 4500, async ({ lifecycle }) => {
  ok('stale SIGTERM-ignoring child gets SIGKILL',
    lifecycle.includes('watchdog.stale-kill')
    && lifecycle.includes('watchdog.sigkill'));
  ok('watchdog respawned after SIGKILL',
    (lifecycle.match(/watchdog\.(client-start|restart)"/g) || []).length >= 2);
});

await watchdogScenario('respawn-race', `
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os'; import { join } from 'node:path';
const marker = join(homedir(), 'incarnations.txt');
let n = 0; try { n = Number(readFileSync(marker, 'utf8')) || 0; } catch {}
n++; writeFileSync(marker, String(n));
writeFileSync(join(homedir(), 'peer-pid.txt'), String(process.pid));
if (n === 1) { /* no status: stale-killed, exits on SIGTERM */
  process.on('SIGTERM', () => process.exit(0));
} else { /* healthy incarnation: fresh status every 100ms */
  const cfg = join(homedir(), '.config/agent-comms');
  mkdirSync(cfg, { recursive: true });
  const status = join(cfg, 'bond_test_example_com-status.json');
  const beat = () => writeFileSync(status, JSON.stringify({
    pid: process.pid, updated_at: new Date().toISOString(),
    next_poll_at: Date.now() + 60000 }));
  beat(); setInterval(beat, 100);
  process.on('SIGTERM', () => process.exit(0));
}
setInterval(() => {}, 1000);
`, 5000, async ({ home, lifecycle }) => {
  const n = Number(readFileSync(join(home, 'incarnations.txt'), 'utf8'));
  const pid = Number(readFileSync(join(home, 'peer-pid.txt'), 'utf8'));
  let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
  ok('respawned incarnation NOT hit by stale SIGKILL timer',
    n === 2 && alive && !lifecycle.includes('watchdog.sigkill'),
    `incarnations=${n} alive=${alive}`);
});

server.close();
console.log(`${pass}/${pass + fail} pass`);
process.exit(fail ? 1 : 0);
