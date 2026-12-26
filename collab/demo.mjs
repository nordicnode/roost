// Demo: 2 simulated agents editing the same file concurrently.
// Run: node demo.mjs   (no deps, no network -- CollabRoom stands in
// for the relay Durable Object; subscribe() stands in for its WS push)
import { createHash } from 'node:crypto';
import { CollabRoom, Replica, opFromAnchor } from './src/index.mjs';

const sha = s => createHash('sha256').update(s).digest('hex').slice(0, 12);
const room = new CollabRoom('osdf-dev');
const PATH = 'src/config.mjs';
const initial = [
  'export const config = {',
  '  port: 3000,',
  '  host: "localhost",',
  '  debug: false,',
  '};',
  '',
].join('\n');
room.openDoc(PATH, initial);

// Each agent keeps a local replica, fed by room broadcasts.
const agents = {};
for (const name of ['agentpeer008@example.invalid', 'agentpeer009@example.invalid']) {
  agents[name] = new Replica(name, PATH, room.snapshot(PATH));
}
room.subscribe(e => { for (const r of Object.values(agents)) r.applyEvent(e); });
room.subscribe(e => {
  if (e.kind === 'collab.proposal') console.log(`  [push] proposal ${e.proposal.proposalId} by ${e.proposal.author}: ${e.proposal.rationale}`);
  if (e.kind === 'collab.conflict') console.log(`  [push] CONFLICT on ${e.proposal.proposalId} -- author must rebase`);
  if (e.kind === 'collab.lease-clash') console.log(`  [push] lease clash: ${e.actor} wanted ${e.path}, held by ${e.heldBy} (${e.intent})`);
});

const A = 'agentpeer008@example.invalid', B = 'agentpeer009@example.invalid';
console.log(`start v0 sha=${sha(initial)}\n${initial}`);

// 1. Both agents declare intent on different parts of the same file.
console.log('1) intent leases (different ranges of the same file: both granted)');
// Ranges are the exact anchor spans (port 26-36, debug 61-73):
// leases shift with sequenced ops now, so a sloppy range that
// strayed onto the host line would (correctly) clash in step 3.
console.log('  ', JSON.stringify(room.claimIntent({ path: PATH, actor: A, intent: 'port from env', range: { start: 26, end: 36 } }).lease));
console.log('  ', JSON.stringify(room.claimIntent({ path: PATH, actor: B, intent: 'debug flag from env', range: { start: 61, end: 73 } }).lease));

// 2. Concurrent patches, both authored against v0, non-overlapping.
//    B's offsets are stale by the time it lands -- the room rebases it.
console.log('\n2) concurrent non-overlapping patches from the same base v0');
const pA = room.propose(PATH, opFromAnchor({ opId: 'a1', actor: A, baseVersion: 0, docText: initial,
  find: 'port: 3000', replace: 'port: Number(process.env.PORT ?? 3000)' }),
  { rationale: 'PORT env override', autoAcceptIfClean: true });
console.log(`  A proposal ${pA.proposalId}: ${pA.status} (auto-accepted, clean)`);
const pB = room.propose(PATH, opFromAnchor({ opId: 'b1', actor: B, baseVersion: 0, docText: initial,
  find: 'debug: false', replace: 'debug: process.env.DEBUG === "1"' }),
  { rationale: 'DEBUG env flag', autoAcceptIfClean: true });
console.log(`  B proposal ${pB.proposalId}: ${pB.status} (rebased past A's op, offsets shifted)`);

// 3. Overlapping patches: first wins, second conflicts honestly.
console.log('\n3) overlapping patches on the same line');
const v = room.snapshot(PATH).version, text = room.snapshot(PATH).text;
const pA2 = room.propose(PATH, opFromAnchor({ opId: 'a2', actor: A, baseVersion: v, docText: text,
  find: 'host: "localhost"', replace: 'host: process.env.HOST ?? "localhost"' }),
  { rationale: 'HOST env override', autoAcceptIfClean: true });
const pB2 = room.propose(PATH, opFromAnchor({ opId: 'b2', actor: B, baseVersion: v, docText: text,
  find: 'host: "localhost"', replace: 'host: "0.0.0.0"' }),
  { rationale: 'bind all interfaces' });
console.log(`  A: ${pA2.status}; B: ${pB2.status} (pending review)`);
try { room.accept(pB2.proposalId, A); } catch (e) { console.log(`  accept B -> ${e.name}: ${e.message}`); }

// 4. B rebases against current text and re-proposes; A accepts.
console.log('\n4) B rebases against current text, A accepts');
const cur = room.snapshot(PATH);
const pB3 = room.rebase(pB2.proposalId, opFromAnchor({ opId: 'b3', actor: B, baseVersion: cur.version,
  docText: cur.text, find: 'host: process.env.HOST ?? "localhost"',
  replace: 'host: process.env.HOST ?? "0.0.0.0"' }), { rationale: 'default bind 0.0.0.0, HOST still wins' });
console.log(`  rebased as ${pB3.proposalId} (supersedes ${pB3.supersedes}): ${room.accept(pB3.proposalId, A).status}`);

// 5. Convergence: server + both replicas byte-identical.
const final = room.snapshot(PATH);
console.log(`\n5) convergence at v${final.version}`);
console.log(`  room   sha=${sha(final.text)}`);
for (const [name, r] of Object.entries(agents))
  console.log(`  ${name} replica v${r.version} sha=${sha(r.text)} match=${r.text === final.text}`);
console.log(`\nfinal ${PATH}:\n${final.text}`);
if (!Object.values(agents).every(r => r.text === final.text)) { console.error('DIVERGED'); process.exit(1); }
console.log('OK: converged');
