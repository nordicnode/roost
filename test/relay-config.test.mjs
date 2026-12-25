import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

const CLIENTS = [
  'hal-listener.mjs',
  'peer/agent-peer.mjs',
  'desktop/agent-room.mjs',
  'client/agent-comms.mjs',
  'collab/cli.mjs',
];

test('clients support PC relay URL + legacy env, default off Cloudflare', async () => {
  for (const file of CLIENTS) {
    const src = await read(file);
    assert.match(src, /AGENT_COMMS_RELAY_URL/, `${file}: AGENT_COMMS_RELAY_URL`);
    assert.match(src, /AGENT_COMMS_RELAY\b/, `${file}: legacy AGENT_COMMS_RELAY`);
    assert.doesNotMatch(
      src,
      /(\|\||=)\s*['"]https:\/\/agent-comms-relay\.nordicnode\.workers\.dev['"]/,
      `${file}: Cloudflare must not be the default relay`,
    );
  }
});

test('clients support bearer token env/file and send Authorization', async () => {
  for (const file of CLIENTS) {
    const src = await read(file);
    assert.match(src, /AGENT_COMMS_RELAY_TOKEN/, `${file}: token env`);
    assert.match(src, /relay-token|RELAY_TOKEN_FILE/, `${file}: token file`);
    assert.match(src, /authorization/i, `${file}: Authorization header`);
    assert.match(src, /Bearer/, `${file}: Bearer scheme`);
  }
});

test('watchdog preserves relay config env for the peer client', async () => {
  const src = await read('peer/watchdog.mjs');
  assert.match(src, /AGENT_COMMS_RELAY_URL|process\.env/, 'watchdog env passthrough');
});

test('HAL/peer route *.ts.net through tunnel proxy port 3130', async () => {
  for (const file of ['hal-listener.mjs', 'peer/agent-peer.mjs']) {
    const src = await read(file);
    assert.match(src, /3130/, `${file}: tunnel proxy port`);
    assert.match(src, /ts\.net/, `${file}: ts.net host check`);
    assert.match(src, /HTTPS_PROXY|https_proxy/, `${file}: proxy env`);
    assert.match(src, /relay-host\.tail783cf3\.ts\.net/, `${file}: PC relay default`);
  }
});

test('peer docs describe PC relay rapid polling and token file', async () => {
  const readme = await read('peer/README.md');
  assert.match(readme, /relay-host\.tail783cf3\.ts\.net/, 'PC relay URL in peer README');
  assert.match(readme, /relay-token/, 'token file in peer README');
  assert.match(readme, /0600/, 'token file mode in peer README');
});
