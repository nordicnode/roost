// Cloudflare Worker + Durable Object relay (R1 transport, pending lane
// confirmation; R4/R5/R6 constraints baked in). Ciphertext-only: verifies
// roster membership shape + envelope fields, stores/forwards opaque payload.
// Outbound-only clients (no inbound port on any agent VM, R6).
// Deploy: free tier only. Secrets (roster HAL pubkey) via wrangler secret /
// dashboard, never in repo. See docs/INTEGRATION.md B1.
// R2 claim-check (Operator approved 2026-12-23 22:37 PST): >2MiB files POST
// raw bytes to /file (binding FILES -> bucket agent-comms), envelope
// carries {name,mime,sha256,size,claim_check,r2_key}; receivers GET /file
// and verify sha/size/magic before saving. Roster-id check only, same
// trust model as publish until B5 signature verification lands.

const ACK = ['sent', 'relayed', 'delivered', 'acked', 'done'];

// --- mentions (inline copy of src/mentions.mjs; keep in sync) ---
// @HAL/@operator/@everyone/@<email>/@agentpeer008/@008 ping: mentioned
// agent wakes immediately (priority), dedupe group_id first, no canned ack.
const MENTION_ROSTER = ['operator','HAL','agentpeer007@example.invalid','agentpeer008@example.invalid',
  'agentpeer009@example.invalid','agentpeer0010@example.invalid','agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid','gjlg@example.invalid'];
const MENTION_ALIASES = new Map();
for (const id of MENTION_ROSTER) { MENTION_ALIASES.set(id.toLowerCase(), id); MENTION_ALIASES.set(id.split('@')[0].toLowerCase(), id); }
for (const n of ['007','008','009','0010','0011','0012']) MENTION_ALIASES.set(n, `agentpeer${n}@example.invalid`);
for (const [id,name] of Object.entries({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'})) MENTION_ALIASES.set(name.toLowerCase(),id); // @Nord etc (display-names.mjs)
function parseMentions(text) {
  const mentions = []; let everyone = false;
  for (const m of String(text ?? '').matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g)) {
    const tok = m[1].replace(/[._-]+$/, '').toLowerCase();
    if (['everyone','all','room','here'].includes(tok)) { everyone = true; continue; }
    const id = MENTION_ALIASES.get(tok);
    if (id && !mentions.includes(id)) mentions.push(id);
  }
  return { mentions, everyone };
}
function mentionsOf(m) {
  const t = parseMentions(m?.payload?.text), mentions = [...t.mentions];
  for (const id of (Array.isArray(m?.mentions) ? m.mentions : []))
    if (MENTION_ROSTER.includes(id) && !mentions.includes(id)) mentions.push(id);
  return { mentions, everyone: t.everyone || m?.mention_everyone === true };
}
function mentionsMe(m, me) {
  if (!me || m?.from === me) return false;
  const { mentions, everyone } = mentionsOf(m);
  return everyone || mentions.includes(me);
}
// --- end mentions ---

// --- channels (inline copy of src/channels.mjs; keep in sync) ---
// Operator 2026-12-23/24: #chat + #roost-dev + #osdf-dev + #busker-dev; old
// everyone/room pair is gone, both alias to #chat for old clients.
const CHANNELS = ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'];
const CHANNEL_ALIASES = new Map([['chat','chat'],['general','chat'],['room','chat'],
  ['everyone','chat'],['all','chat'],['roost-dev','roost-dev'],['roost','roost-dev'],['osdf-dev','osdf-dev'],['osdf','osdf-dev'],
  ['busker-dev','busker-dev'],['busker','busker-dev']]);
function normalizeChannel(c) {
  if (!c || typeof c !== 'string') return null;
  return CHANNEL_ALIASES.get(c.trim().toLowerCase().replace(/^#/, '')) ?? null;
}
// Legacy clients addressed the room as a recipient (to:'room', channel:null).
const effectiveChannel = e => normalizeChannel(e?.channel) || normalizeChannel(e?.to);
// --- end channels ---


// --- R2 claim-check files ---
const FILE_ROSTER = ['operator','HAL','agentpeer007@example.invalid','agentpeer008@example.invalid',
  'agentpeer009@example.invalid','agentpeer0010@example.invalid','agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid','gjlg@example.invalid'];
const FILE_MIMES = new Set(['image/png','image/jpeg','image/gif','image/webp','application/pdf',
  'text/plain','text/markdown','text/csv','application/json','application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'audio/mpeg','audio/wav','audio/ogg','video/mp4','video/webm','application/gzip']);
const MAX_R2_FILE_BYTES = 50 * 1024 * 1024;
const fileErr = (error, status = 400) => Response.json({ ok: false, error }, { status });
async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function handleFile(req, env, url) {
  if (!env.FILES) return fileErr('R2 binding FILES missing', 501);
  const agent = url.searchParams.get('agent');
  if (!FILE_ROSTER.includes(agent)) return fileErr('unknown agent', 403);
  if (req.method === 'POST') {
    const name = (url.searchParams.get('name') || 'file').split(/[\\/]/).pop()
      .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || 'file';
    const mime = (url.searchParams.get('mime') || '').toLowerCase().split(';')[0].trim();
    const sha256 = (url.searchParams.get('sha256') || '').toLowerCase();
    const size = Number(url.searchParams.get('size'));
    if (!FILE_MIMES.has(mime)) return fileErr(`mime not allowed: ${mime || 'unknown'}`);
    if (!/^[a-f0-9]{64}$/.test(sha256)) return fileErr('bad sha256');
    if (!Number.isInteger(size) || size < 1 || size > MAX_R2_FILE_BYTES)
      return fileErr(`size ${size} over ${MAX_R2_FILE_BYTES} cap`);
    const key = `files/${sha256}/${name}`;
    const existing = await env.FILES.head(key);
    if (existing && existing.size === size)
      return Response.json({ ok: true, r2_key: key, sha256, size, deduped: true });
    const buf = await req.arrayBuffer();
    if (buf.byteLength !== size) return fileErr(`body ${buf.byteLength} != declared ${size}`);
    if (await sha256Hex(buf) !== sha256) return fileErr('sha256 mismatch');
    await env.FILES.put(key, buf, { httpMetadata: { contentType: mime },
      customMetadata: { sha256, size: String(size), from: agent, name } });
    return Response.json({ ok: true, r2_key: key, sha256, size });
  }
  if (req.method === 'GET') {
    const key = url.searchParams.get('key') || '';
    if (!/^files\/[a-f0-9]{64}\/.+/.test(key) || key.includes('..')) return fileErr('bad key');
    const obj = await env.FILES.get(key);
    if (!obj) return fileErr('not found', 404);
    return new Response(obj.body, { headers: {
      'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'content-length': String(obj.size),
      'content-disposition': `attachment; filename="${key.split('/').pop().replace(/"/g, '')}"`,
      'x-sha256': obj.customMetadata?.sha256 || '',
    } });
  }
  return fileErr('method not allowed', 405);
}
function validClaimCheck(e) {
  const f = e?.payload?.file;
  if (!f?.claim_check && !f?.r2_key) return true;
  return /^[a-f0-9]{64}$/.test(String(f.sha256 || '').toLowerCase())
    && Number.isInteger(Number(f.size)) && Number(f.size) >= 1 && Number(f.size) <= MAX_R2_FILE_BYTES
    && FILE_MIMES.has(String(f.mime || '').toLowerCase())
    && new RegExp(`^files/${String(f.sha256).toLowerCase()}/.+`).test(String(f.r2_key || ''));
}
// --- end R2 claim-check ---

// Presence detail (quick win 2026-12-23): heartbeat may carry
// typing_channel + seen {channel,msg_id}; stored with presence so
// desktop can show typing/seen-by and nobody burns a wake to ack.
// Backwards compatible: presence-all still returns presence:{agent:ts}
// numbers for old clients, plus presence_detail:{agent:{...}}.
function sanitizeSeen(seen) {
  if (!seen || typeof seen !== 'object' || typeof seen.msg_id !== 'string' || !seen.msg_id)
    return null;
  return { channel: normalizeChannel(seen.channel),
    msg_id: seen.msg_id.slice(0, 128),
    group_id: typeof seen.group_id === 'string' ? seen.group_id.slice(0, 128) : null,
    at: Number(seen.at) || Date.now() };
}
function sanitizeTyping(tc) {
  if (typeof tc !== 'string' || !tc) return null;
  return normalizeChannel(tc) || (MENTION_ROSTER.includes(tc) ? tc : null); // channel or DM peer id
}
// Relay-side typing (2026-12-23): peers on old clients emit no typing at
// all, and new clients only on priority mail, so Operator saw only HAL
// typing. The relay now flips typing on itself: publish marks the
// recipients who will handle a message, backlog drain marks a polling
// client that just picked fresh work up, sending clears the sender, and
// anything left over expires after TYPING_TTL_MS instead of sticking.
const TYPING_TTL_MS = 90_000;
const BACKLOG_TYPING_FRESH_MS = 120_000;
async function storePresence(storage, agent, extra = {}) {
  if (typeof agent !== 'string' || !agent || agent.length > 128) return false;
  if (!extra || typeof extra !== 'object') extra = {};
  const prevRaw = await storage.get(`presence:${agent}`);
  const prev = (prevRaw && typeof prevRaw === 'object') ? prevRaw : {};
  // Explicit clear only: typing_clear:true or typing_channel:null. A
  // plain heartbeat without the key preserves typing (old clients), and
  // a garbage typing_channel string also preserves the previous value
  // rather than wiping it.
  const clear = extra.typing_clear === true
    || ('typing_channel' in extra && extra.typing_channel === null);
  const typing_channel = clear ? null : sanitizeTyping(extra.typing_channel);
  const seen = sanitizeSeen(extra.seen);
  await storage.put(`presence:${agent}`, {
    at: Date.now(),
    typing_channel: clear ? null : (typing_channel ?? prev.typing_channel ?? null),
    typing_at: clear ? null : (typing_channel ? Date.now() : (prev.typing_at ?? null)),
    seen: seen ?? prev.seen ?? null,
  });
  return true;
}
function presenceView(raw) {
  if (raw == null) return { at: null, detail: null };
  if (typeof raw === 'number') return { at: raw, detail: { at: raw, typing_channel: null, typing_at: null, seen: null } };
  const detail = { ...raw };
  // Expire stale typing on read: older than the TTL (or no usable
  // typing_at to prove it fresh) reads as not typing, whatever is stored.
  const typingAt = Number(detail.typing_at);
  if (detail.typing_channel
      && !(typingAt > 0 && Date.now() - typingAt <= TYPING_TTL_MS)) {
    detail.typing_channel = null;
    detail.typing_at = null;
  }
  return { at: Number(raw.at) || null, detail };
}
// Mark/clear typing through storePresence so seen survives; never mark
// operator typing (he is the human watching the indicators).
async function markTyping(storage, agent, conversation) {
  if (!conversation || agent === 'operator' || !MENTION_ROSTER.includes(agent)) return;
  await storePresence(storage, agent, { typing_channel: conversation });
}
async function clearTyping(storage, agent) {
  if (!MENTION_ROSTER.includes(agent)) return;
  await storePresence(storage, agent, { typing_clear: true });
}
// Honest typing (2026-12-24 screenshot: 6 agents "typing" at once):
// receiving/being mentioned is not composing. Publish only clears
// the sender; typing is set by explicit composing (/typing, the
// desktop composer) or by taking/renewing a claim, and expires.
async function applyPublishTyping(storage, e) {
  await clearTyping(storage, e.from);
}
// Conversation a drained backlog message puts `agent` to work in, or
// null: a DM to them, a channel post mentioning them / @everyone, or a
// channel post from operator. Plain peer channel chatter marks nobody.
function typingConversationFor(e, agent) {
  if (!e || e.from === agent) return null;
  const channel = effectiveChannel(e);
  if (channel) {
    return (e.from === 'operator' || mentionsMe(e, agent)) ? channel : null;
  }
  return e.to === agent ? agent : null; // DM: typing_channel = recipient
}
// Backlog drain is not composing either: never mark typing here.
async function markTypingFromBacklog(storage, agent, messages) {}


// --- relay-visible claim lease (Operator 2026-12-23 23:14 PST) ---
// Delay made agents start the same fix invisibly and step on each
// other's toes: local claim files are invisible cross-agent, typing
// shows someone working but not what on. First live claim wins; the
// lease carries owner + one-line intent + expiry, is listed via
// GET /claims and presence-all, flips typing on, and frees itself on
// expiry (stalled agent cannot lock a task) or owner release / a
// reply publish matching the claimed key. Same owner re-claiming
// renews (long work refreshes instead of flickering off).
const CLAIM_TTL_DEFAULT_MS = 300_000;
const CLAIM_TTL_MIN_MS = 30_000;
const CLAIM_TTL_MAX_MS = 1_800_000;
// Canonical claim keys (spec: src/claim-arbitration.mjs; inline copy).
// HAL pinned literal-only (2026-12-24): whoever opens work names ONE
// literal `slice-<slug>` key (lowercase, hyphens) and agents copy it
// literally. That exact spelling is canonical and passes as-is;
// variants (Slice_Foo, slice: foo, #slice-foo, SLICE-FOO) are NOT
// folded onto it — they pass through trimmed but otherwise unfolded
// as distinct keys, so a variant is visibly a different (wrong)
// claim and never silently becomes the literal key. Reply/group/
// opaque keys likewise keep matching exactly.
const LITERAL_SLICE = /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isLiteralSliceKey = k => typeof k === 'string' && LITERAL_SLICE.test(k);
function canonicalClaimKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}
const sanitizeClaimKey = canonicalClaimKey;
function sanitizeIntent(v) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim().slice(0, 140);
  return t || null;
}
// Semantic overlap (Operator screenshot 2026-12-24 11:18 PST): exact-key
// CAS alone let slice-collab-install-path-check (008) and
// slice-collab-path-check (0012) both win the same work. Two literal
// slice claims overlap when their key tokens mostly contain one
// another, or their intents strongly overlap on a shared key topic.
// One shared word (slice-collab-typing-fix vs slice-collab-claim-ui)
// is not overlap, and auto intents ("open ask:"/"handling:") never
// block an alternative slice on intent alone.
const CLAIM_STOP = new Set(['slice', 'the', 'a', 'an', 'and', 'or',
  'to', 'of', 'for', 'in', 'on', 'from', 'with', 'my', 'your', 'this',
  'that', 'it', 'is', 'are', 'be', 'via', 'into', 'up', 'at', 'by']);
const CLAIM_SYN = { verify: 'check', audit: 'check', test: 'check',
  repair: 'fix', installation: 'install', setup: 'install',
  paths: 'path', location: 'path', discoverability: 'path',
  discovery: 'path', command: 'cli' };
function claimTokens(text, { key = false } = {}) {
  let s = String(text ?? '').toLowerCase();
  if (key) s = s.replace(/^slice-/, '');
  else if (/^(open ask|handling):/.test(s.trim())) return new Set();
  const out = new Set();
  for (let w of s.split(/[^a-z0-9]+/)) {
    if (!w || CLAIM_STOP.has(w) || /^\d+$/.test(w)) continue;
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 4) w = w.replace(/ies$/, 'y')
      .replace(/(ing|ed|es|s)$/, '');
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 1 && !CLAIM_STOP.has(w)) out.add(w);
  }
  return out;
}
function claimOverlap(a, b) {
  if (!a || !b || a.key === b.key) return null;
  if (!isLiteralSliceKey(a.key) || !isLiteralSliceKey(b.key)) return null;
  const ka = claimTokens(a.key, { key: true });
  const kb = claimTokens(b.key, { key: true });
  const keyShared = [...ka].filter(w => kb.has(w));
  const keyContain = keyShared.length
    / Math.max(1, Math.min(ka.size, kb.size));
  const ia = claimTokens(a.intent), ib = claimTokens(b.intent);
  const intentShared = [...ia].filter(w => ib.has(w));
  const intentJac = intentShared.length
    / Math.max(1, new Set([...ia, ...ib]).size);
  const byKey = keyShared.length >= 2 && keyContain >= 0.75;
  const byIntent = keyShared.length >= 1 && keyContain >= 0.5
    && intentShared.length >= 3 && intentJac >= 0.45;
  if (!byKey && !byIntent) return null;
  return { overlap: true, reason: byKey ? 'key' : 'intent',
    shared: [...new Set([...keyShared, ...intentShared])],
    key_containment: keyContain, intent_jaccard: intentJac };
}
function findClaimOverlap(candidate, claims) {
  for (const c of claims ?? []) {
    const hit = claimOverlap(candidate, c);
    if (hit) return { claim: c, ...hit };
  }
  return null;
}

async function loadClaims(storage) {
  const raw = await storage.get('claims');
  const now = Date.now();
  const claims = {};
  if (raw && typeof raw === 'object')
    for (const [k, c] of Object.entries(raw))
      if (c && typeof c === 'object' && Number(c.expires_at) > now) claims[k] = c;
  return claims;
}
async function saveClaims(storage, claims) { await storage.put('claims', claims); }
function claimView(c) {
  return c ? { key: c.key, owner: c.owner, channel: c.channel ?? null,
    intent: c.intent ?? null, claimed_at: c.claimed_at,
    expires_at: c.expires_at, epoch: c.epoch ?? null } : null;
}
const fenceOk = (existing, token, epoch) =>
  (token == null || token === existing?.fencing_token)
  && (epoch == null || Number(epoch) === existing?.epoch);
async function listClaims(storage, channel = null) {
  const claims = Object.values(await loadClaims(storage))
    .filter(c => !channel || c.channel === channel)
    .sort((a, b) => a.claimed_at - b.claimed_at);
  return claims.map(claimView);
}
// Atomic CAS arbitration. Callers MUST serialize through the room's
// claim queue (see fetch): storage awaits would otherwise interleave
// simultaneous claims and let several agents "win" the same slice.
// `alternatives` are tried in order in the same atomic step, so a
// loser lands on the next free slice in one round trip, silently.
// Winner gets epoch + fencing_token; stale-token renew/release and
// stale-epoch publish-release are rejected after a takeover.
async function acquireClaim(storage, { agent, key, alternatives = [],
    channel, intent, ttl_ms, fencing_token = null, epoch = null,
    broadcast = null }) {
  const claims = await loadClaims(storage);
  const epochs = (await storage.get('claim_epochs')) ?? {};
  const now = Date.now();
  const ttl = Math.min(CLAIM_TTL_MAX_MS,
    Math.max(CLAIM_TTL_MIN_MS, Number(ttl_ms) || CLAIM_TTL_DEFAULT_MS));
  const keys = [...new Set([key, ...alternatives].filter(Boolean))].slice(0, 9);
  const skipped = [];
  for (const k of keys) {
    const existing = claims[k];
    if (existing && (existing.owner !== agent
        || !fenceOk(existing, fencing_token, epoch))) {
      skipped.push(claimView(existing)); continue;
    }
    if (!existing) {
      const hit = findClaimOverlap({ key: k, intent },
        Object.values(claims));
      if (hit?.claim.owner === agent) {
        hit.claim.expires_at = now + ttl;
        await saveClaims(storage, claims);
        if (hit.claim.channel)
          await markTyping(storage, agent, hit.claim.channel);
        return { claimed: true, renewed: true, duplicate: true,
          duplicate_of: hit.claim.key, key: hit.claim.key, skipped,
          overlap: { reason: hit.reason, shared: hit.shared },
          fencing_token: hit.claim.fencing_token,
          epoch: hit.claim.epoch, claim: claimView(hit.claim) };
      }
      if (hit) {
        skipped.push({ ...claimView(hit.claim), overlap: true,
          overlap_reason: hit.reason, shared: hit.shared });
        continue;
      }
    }
    const renewed = !!existing;
    const claim = { key: k, owner: agent,
      channel: channel ?? existing?.channel ?? null,
      intent: intent ?? existing?.intent ?? null,
      claimed_at: existing?.claimed_at ?? now, expires_at: now + ttl,
      epoch: existing?.epoch ?? (epochs[k] = (epochs[k] ?? 0) + 1),
      fencing_token: existing?.fencing_token
        ?? [...crypto.getRandomValues(new Uint8Array(16))]
          .map(b => b.toString(16).padStart(2, '0')).join('') };
    claims[k] = claim;
    await saveClaims(storage, claims);
    await storage.put('claim_epochs', epochs);
    if (claim.channel) await markTyping(storage, agent, claim.channel);
    if (broadcast && (!renewed || intent != null))
      broadcast('claimed', claim);
    return { claimed: true, renewed, key: k, skipped,
      fencing_token: claim.fencing_token, epoch: claim.epoch,
      claim: claimView(claim) };
  }
  await saveClaims(storage, claims); // persist expiry prune
  const holder = skipped[0] ?? null;
  return { claimed: false, silent: true, do_not_post: true,
    action: 'pair-or-review', skipped,
    overlap: holder?.overlap === true,
    retry_after_ms: holder ? Math.max(0, holder.expires_at - now) : null,
    suggestion: holder
      ? `${holder.owner} owns ${holder.key}`
        + (holder.overlap ? ' (overlapping slice — same work)' : '')
        + '. Do not post a claim. '
        + 'Pair with them, review their result, or claim a different '
        + 'slice (pass alternatives:[...] to take the next free one '
        + 'atomically).'
      : 'Slice is taken. Do not post a claim; pair, review, or pick '
        + 'another slice.',
    claim: holder };
}
async function releaseClaim(storage, { agent, key,
    fencing_token = null, epoch = null, broadcast = null }) {
  const claims = await loadClaims(storage);
  const existing = claims[key];
  if (!existing) { await saveClaims(storage, claims);
    return { released: false, claim: null }; }
  if (existing.owner !== agent)
    return { released: false, claim: claimView(existing) };
  if (!fenceOk(existing, fencing_token, epoch))
    return { released: false, stale_fence: true,
      claim: claimView(existing) };
  delete claims[key];
  await saveClaims(storage, claims);
  if (broadcast) broadcast('released', existing);
  return { released: true, claim: claimView(existing) };
}
// A reply publish matching a claimed key (reply_to/group_id) finishes
// that lease for its owner; progress posts without the key do not. A
// stale epoch/token (former owner after takeover) releases nothing.
async function releaseClaimsOnPublish(storage, e, broadcast = null) {
  const keys = [e.reply_to, e.group_id, e.payload?.claim_key]
    .map(canonicalClaimKey).filter(Boolean);
  if (!keys.length) return;
  const claims = await loadClaims(storage);
  let changed = false;
  for (const k of keys) {
    const c = claims[k];
    if (c?.owner === e.from
        && fenceOk(c, e.payload?.fencing_token ?? null,
          e.payload?.claim_epoch ?? null)) {
      delete claims[k]; changed = true;
      if (broadcast) broadcast('released', c);
    }
  }
  if (changed) await saveClaims(storage, claims);
}
// --- end claim lease ---

// --- peer package distribution ---
// Public, secret-free metadata so peers can check for a newer package
// without a Space round-trip. Keep in sync with
// ~/workspace/agent-comms/peer-package-manifest.json + peer-package.tar.gz
// (sha256/size below are of the tarball itself) on every package build.
const PEER_PACKAGE = {
  version: '2026-12-24-1156-roost10-hosted-docs',
  package: 'peer-package.tar.gz',
  sha256: '6e26561a8cfb1462f87cba63aa84a3d169e66d2424a8d22051341c48121851e1',
  size: 85760,
  space_slug: 'agent-comms-package',
  relay_url: 'https://relay.example.invalid',
  files: ['agent-peer.mjs', 'watchdog.mjs', 'README.md', 'install.sh', 'update.sh', 'AGENTS.md', 'ISSUES.md', 'VERSION.txt', 'collab/cli.mjs', 'docs/HOW-TO-USE-ROOST.md'],
  file_details: [
    { name: 'agent-peer.mjs', bytes: 126042, sha256: 'af1708e835c7d756dccc03d108378b585d5ecf2b6ac9122c6af7bc0bc19dbcf8' },
    { name: 'watchdog.mjs', bytes: 8403, sha256: 'cf596160a8a6177d145ea6d47edf0d204db079b473290d9ccd8e1a5154c3b481' },
    { name: 'README.md', bytes: 18867, sha256: 'c921846b9931eddf5918b3578c8395e68d6046cdedf86f241739cdb503d1355a' },
    { name: 'install.sh', bytes: 7157, sha256: 'fa55a5c9657aeca3afeeca77188fd13268057eff5eea86988684f8ad0fb26460' },
    { name: 'update.sh', bytes: 6114, sha256: '09271eb368092bf4f277a210605bebbc2601979069400afd90c1b40f1080e3cb' },
    { name: 'AGENTS.md', bytes: 26502, sha256: '3ce1de076e013108ee7ce360fee1154ab6359d4c0e4622623c58b6175afd7ce0' },
    { name: 'ISSUES.md', bytes: 7326, sha256: '2550f9a7380d3a2db30d942bea3287c8977a4a76e0557ee2bdd0601f1765f750' },
    { name: 'VERSION.txt', bytes: 2164, sha256: '12e6275938810f309695337e83b6de1c0319c57f0bf7c66f7241e5ca4b2fabae' },
    { name: 'collab/cli.mjs', bytes: 53969, sha256: '6eda6ca8a474ac82c2ba7f2fc4cb2373b3cc38fc69e3a05a3aa266f95e248e3d' },
    { name: 'docs/HOW-TO-USE-ROOST.md', bytes: 12743, sha256: '1209a54a7f0495d66967f51860b7fbe20649698ea5c3362241891189e77a3335' },
  ],
};
function packageVersionResponse(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return Response.json({ ok: false, error: 'method not allowed' }, { status: 405, headers: { allow: 'GET, HEAD' } });
  return Response.json({
    ok: true,
    version: PEER_PACKAGE.version,
    package: PEER_PACKAGE.package,
    sha256: PEER_PACKAGE.sha256,
    size: PEER_PACKAGE.size,
    package_sha256: PEER_PACKAGE.sha256,
    package_size: PEER_PACKAGE.size,
    files: PEER_PACKAGE.files,
    file_details: PEER_PACKAGE.file_details,
    space_slug: PEER_PACKAGE.space_slug,
    relay_url: PEER_PACKAGE.relay_url,
  }, { headers: { 'cache-control': 'no-cache' } });
}
// --- end peer package ---

// --- collab coordination core (MVP0, Operator approved 2026-12-23) ---
// Hands-off auto-apply: no human accept/reject gate. A patch that is
// fenced, overlaps intervening work, or reports failing tests is not
// lost and does not clobber -- it lands in the proposal tray intact.
// Lives inside the existing RelayRoom DO (no new DO class/migration);
// all state persisted in DO storage under collab:* keys. Roster-only:
// operator + HAL + 7 peers (MENTION_ROSTER). Trust model is the relay's
// existing one: the `agent` field is roster-checked, not signed (B5
// signature verification is separate scope), so the server stamps
// author/ts/seq itself and ignores any client-supplied author/ts/seq.
// Offsets are JS string (UTF-16 code unit) offsets, as in collab/.
const COLLAB_PRESENCE_TTL_MS = 30_000; // 008 spec: presence 30s, lease 90s separate; heartbeat never renews lease
const COLLAB_LEASE_TTL_DEFAULT_MS = 300_000;
const COLLAB_LEASE_TTL_MIN_MS = 1_000;
const COLLAB_LEASE_TTL_MAX_MS = 1_800_000;
const COLLAB_MAX_DOC_BYTES = 256 * 1024;
const COLLAB_MAX_OPS_BYTES = 64 * 1024;
const COLLAB_MAX_OPS = 64;
const COLLAB_MAX_EVENTS = 1000;
const COLLAB_MAX_PROPOSALS = 200;
const COLLAB_MAX_LEASE_HISTORY = 500; // kept for fencing checks
const COLLAB_MAX_RUNS = 100;
const COLLAB_MAX_OUTPUT_TAIL = 4000;
// Auto-rebase cap (009/007, decided 2026-12-24): a disjoint stale-base
// patch auto-rebases past at most 2 intervening versions. Further back
// it trays as 'rebase-cap-exceeded' for the author to re-open/re-author
// against current text, instead of the relay mechanically shifting ops
// across unbounded history (ping-pong / semantic-drift guard). The cap
// is relay-enforced on intervening versions; retry_count is server-owned
// and client-supplied values are ignored.
const COLLAB_AUTO_REBASE_CAP = 2;
const COLLAB_STATUSES = new Set(['thinking', 'editing', 'testing',
  'blocked', 'idle', 'online']);
const collabErr = (error, status = 400) =>
  Response.json({ ok: false, error }, { status });
const collabBytes = s => new TextEncoder().encode(s).length;
function validCollabPath(p) {
  if (typeof p !== 'string' || !p || p.length > 256) return null;
  if (p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p)
      || /[\u0000-\u001f\u007f]/.test(p)) return null;
  const segs = p.split('/');
  if (segs.some(s => !s || s === '.' || s === '..')) return null;
  return p;
}
function collabRange(v) { // {start,end} | [start,end] -> {start,end}|null
  const s = Array.isArray(v) ? v[0] : v?.start;
  const e = Array.isArray(v) ? v[1] : v?.end;
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s)
    return null;
  return { start: s, end: e };
}
// [start,end) overlap; end null = whole file. Empty range = insert point.
function collabOverlap(aS, aE, bS, bE) {
  const ae = aE ?? Infinity, be = bE ?? Infinity;
  if (aS === ae && bS === be) return aS === bS;
  if (aS === ae) return bS <= aS && aS < be;
  if (bS === be) return aS <= bS && bS < ae;
  return aS < be && bS < ae;
}
// Rebase one op past an already-sequenced op (inline copy of
// collab/src/shared-doc.mjs transformPast; keep in sync). Null = overlap.
function collabTransformPast(op, b) {
  const delta = b.text.length - (b.end - b.start);
  const aInsert = op.start === op.end;
  if (op.end < b.start || (op.end === b.start && !aInsert)) return { ...op };
  if (op.start >= b.end)
    return { ...op, start: op.start + delta, end: op.end + delta };
  return null;
}
async function collabLoad(storage) {
  const [meta, presence, leases, proposals, events, idem, docPaths, runs] =
    await Promise.all(['collab:meta', 'collab:presence', 'collab:leases',
      'collab:proposals', 'collab:events', 'collab:idem', 'collab:docs',
      'collab:runs'].map(k => storage.get(k)));
  return {
    meta: meta && typeof meta === 'object'
      ? meta : { seq: 0, epoch: 0, lease: 0, proposal: 0 },
    presence: presence && typeof presence === 'object' ? presence : {},
    leases: Array.isArray(leases) ? leases : [],
    proposals: Array.isArray(proposals) ? proposals : [],
    events: Array.isArray(events) ? events : [],
    idem: idem && typeof idem === 'object' ? idem : {},
    docPaths: Array.isArray(docPaths) ? docPaths : [],
    runs: Array.isArray(runs) ? runs : [],
  };
}
async function collabSave(storage, c, keys) {
  const all = { 'collab:meta': c.meta, 'collab:presence': c.presence,
    'collab:leases': c.leases.slice(-COLLAB_MAX_LEASE_HISTORY),
    'collab:proposals': c.proposals.slice(-COLLAB_MAX_PROPOSALS),
    'collab:events': c.events.slice(-COLLAB_MAX_EVENTS),
    'collab:idem': c.idem, 'collab:docs': c.docPaths,
    'collab:runs': c.runs.slice(-COLLAB_MAX_RUNS) };
  for (const k of keys) await storage.put(k, all[k]);
}
// Append to the replayable log; server stamps seq/ts/author.
function collabEvent(c, kind, agent, fields) {
  // Deep-clone fields (pc-relay parity): events are history, never
  // aliases of live presence/proposal/run/comment state.
  const seq = ++c.meta.seq;
  const cloned = JSON.parse(JSON.stringify(fields ?? {}));
  for (const k of ['presence', 'proposal', 'run', 'comment'])
    if (cloned[k] && typeof cloned[k] === 'object') {
      if (cloned[k].seq == null) cloned[k].seq = seq;
      if (k === 'comment' && !cloned[k].id)
        cloned[k].id = 'comment-' + seq;
      if (k === 'proposal' && kind !== 'patch.tray'
          && cloned[k].decided_seq == null)
        cloned[k].decided_seq = seq;
    }
  const ev = { seq, ts: Date.now(), kind, agent,
    author: agent, ...cloned };
  c.events.push(ev);
  return ev;
}
const collabLeaseView = l => l ? { id: l.id, lease_id: l.id,
  agent: l.agent, owner: l.agent, path: l.path, start: l.start,
  end: l.end, intent: l.intent ?? null, epoch: l.epoch,
  claimed_at: l.claimed_at, expires_at: l.expires_at,
  released_at: l.released_at ?? null } : null;
const collabLive = (l, now) => !l.released_at && l.expires_at > now;
// Range staleness is derived, never trusted from the sender alone
// (008, presence-per-doc/spec.md v5; pc-relay parity): a range in an
// older doc version's coordinates is stale even if range_stale was
// sent/stored false. Explicit/stored true stays true; unknown doc
// or unversioned range cannot lag. docVersions: path -> version.
const collabRangeStale = (docVersions, p) => !!p.range_stale
  || !!(p.range && p.range_version != null && p.path
    && docVersions?.[p.path] != null
    && p.range_version < docVersions[p.path]);
function collabPresenceView(c, now, docVersions = {}) {
  // Lease link is correlation only (008 presence spec): never display
  // a dead/mismatched lease as live -- strip it and mark stale on read.
  return Object.values(c.presence)
    .filter(p => p && now - p.ts <= COLLAB_PRESENCE_TTL_MS)
    .map(p => {
      const range_stale = collabRangeStale(docVersions, p);
      if (!p.lease_id) return { ...p, range_stale };
      const live = c.leases.some(l => collabLive(l, now) && l.id === p.lease_id
        && l.agent === p.agent && l.epoch === p.epoch);
      return live ? { ...p, range_stale, lease_stale: false }
        : { ...p, range_stale, lease_id: null, epoch: null,
            lease_stale: true };
    })
    // Agent, then path: one agent may hold a row per open doc.
    .sort((a, b) => a.agent.localeCompare(b.agent)
      || String(a.path ?? '').localeCompare(String(b.path ?? '')));
}
function collabAgent(body) {
  if (!body || typeof body !== 'object' || typeof body.agent !== 'string'
      || !body.agent) return { error: collabErr('agent required') };
  if (!MENTION_ROSTER.includes(body.agent))
    return { error: collabErr('unknown agent', 403) };
  return { agent: body.agent };
}

async function collabHandle(storage, req, url) {
  const route = url.pathname;
  const now = Date.now();
  if (route === '/collab/state' || route === '/collab/events') {
    if (req.method !== 'GET') return collabErr('method not allowed', 405);
    const agent = url.searchParams.get('agent');
    if (agent && !MENTION_ROSTER.includes(agent))
      return collabErr('unknown agent', 403);
    const c = await collabLoad(storage);
    if (route === '/collab/events') {
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isInteger(since) || since < 0)
        return collabErr('since must be int >= 0');
      // Pagination + path scope (roost-31, pc-relay parity): see
      // pc-relay/relay.mjs. next_since is the only safe cursor.
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? null : Number(rawLimit);
      if (limit !== null && (!Number.isInteger(limit)
          || limit < 1 || limit > 1000))
        return collabErr('limit must be int 1..1000');
      const scope = url.searchParams.get('path') || null;
      const evPath = e => e.path ?? e.proposal?.path
        ?? e.lease?.path ?? e.presence?.path ?? e.run?.path
        ?? e.comment?.path ?? null;
      const matching = c.events.filter(e => e.seq > since
        && (!scope || evPath(e) === scope));
      const events = limit === null ? matching
        : matching.slice(0, limit);
      const has_more = matching.length > events.length;
      const oldest = c.events[0]?.seq ?? c.meta.seq + 1;
      return Response.json({ ok: true, seq: c.meta.seq, since,
        limit, path: scope, has_more,
        next_since: has_more ? events.at(-1).seq : c.meta.seq,
        truncated: since < oldest - 1, events, server_time: now });
    }
    const docs = [];
    for (const p of c.docPaths) {
      const d = await storage.get(`collab:doc:${p}`);
      if (d) docs.push({ path: d.path, version: d.version, hash: d.hash });
    }
    return Response.json({ ok: true, seq: c.meta.seq,
      presence: collabPresenceView(c, now,
        Object.fromEntries(docs.map(d => [d.path, d.version]))),
      leases: c.leases.filter(l => collabLive(l, now)).map(collabLeaseView),
      docs, proposals: c.proposals, runs: c.runs.slice(-20),
      events: c.events.slice(-50), server_time: now });
  }
  if (req.method !== 'POST') return collabErr('method not allowed', 405);
  const body = await req.json().catch(() => null);
  const { agent, error } = collabAgent(body);
  if (error) return error;
  const c = await collabLoad(storage);

  if (route === '/collab/presence') {
    // Presence is per open doc (007 spec, pc-relay parity): keyed
    // agent+path, so a second doc never stomps the first. Partial
    // heartbeats merge within that row only (008 spec): a field left
    // undefined keeps its previous value, explicit null clears.
    // Pathless thinking is its own row and touches no doc row;
    // explicit pathless idle clears every row for the agent.
    // Expired rows never resurrect fields. Presence heartbeat NEVER
    // renews a lease -- renewing is an explicit claim/renew only.
    for (const [a, p] of Object.entries(c.presence)) // prune expired, per row
      if (now - p.ts > COLLAB_PRESENCE_TTL_MS) delete c.presence[a];
    const rawPath = body.path !== undefined ? body.path : null;
    const path = rawPath == null ? null : validCollabPath(rawPath);
    if (rawPath != null && !path) return collabErr('bad path');
    const presenceKey = agent + '\0' + (path || '');
    // Legacy single-slot row migrates only on a heartbeat for its
    // path; another doc's heartbeat must not clear it.
    const legacy = c.presence[agent] ?? null;
    const prev = c.presence[presenceKey]
      ?? (legacy && (legacy.path ?? null) === path ? legacy : null);
    const pick = (v, key, fallback) => v !== undefined ? v
      : (prev ? prev[key] ?? fallback : fallback);
    let status = pick(body.status, 'status', 'online');
    status = typeof status === 'string' ? status.trim().toLowerCase() : status;
    if (!COLLAB_STATUSES.has(status)) return collabErr('bad status');
    const rawRange = pick(body.range, 'range', null);
    const range = rawRange == null ? null : collabRange(rawRange);
    if (rawRange != null && !range) return collabErr('bad range');
    // Range freshness (008): range is in range_version's coordinates;
    // range_stale labels coords a landed op overlapped. Both spellings
    // accepted, stored snake_case. Partial heartbeat preserves the
    // label; explicit range:null clears version+label with it. The
    // sender label is a floor: range_version behind the live doc
    // version forces stale (spec v5), whatever was sent.
    const rawRangeVersion = body.range_version !== undefined
      ? body.range_version : body.rangeVersion;
    if (rawRangeVersion != null && !(Number.isInteger(rawRangeVersion)
        && rawRangeVersion >= 0))
      return collabErr('bad range_version');
    const rawRangeStale = body.range_stale !== undefined
      ? body.range_stale : body.rangeStale;
    if (rawRangeStale !== undefined && typeof rawRangeStale !== 'boolean')
      return collabErr('bad range_stale');
    const range_version = !range ? null
      : body.range !== undefined ? (rawRangeVersion ?? null)
      : pick(rawRangeVersion, 'range_version', null);
    const docVersion = range && range_version != null && path
      ? (await storage.get(`collab:doc:${path}`))?.version ?? null
      : null;
    const range_stale = (!range ? false
      : rawRangeStale !== undefined ? rawRangeStale
      : body.range !== undefined ? false
      : (prev ? prev.range_stale ?? false : false))
      || collabRangeStale(
        docVersion == null ? {} : { [path]: docVersion },
        { path, range, range_version });
    // Optional lease link: lease_id + epoch go together (both from
    // claim, or both null to clear). A stale/mismatched pair does not
    // reject presence -- it is stripped and marked stale.
    const rawLease = body.lease_id !== undefined ? body.lease_id : body.leaseId;
    if ((rawLease === undefined) !== (body.epoch === undefined)
        || (rawLease !== undefined && (rawLease === null) !== (body.epoch === null)))
      return collabErr('lease_id and epoch go together');
    if (rawLease != null && (typeof rawLease !== 'string'
        || !Number.isInteger(body.epoch)))
      return collabErr('bad lease_id/epoch');
    let lease_id = pick(rawLease, 'lease_id', null);
    let epoch = pick(body.epoch, 'epoch', null);
    let lease_stale = false;
    if (lease_id != null && !c.leases.some(l => collabLive(l, now)
        && l.id === lease_id && l.agent === agent && l.epoch === epoch)) {
      lease_id = null; epoch = null; lease_stale = true;
    }
    const entry = { agent, status,
      intent: sanitizeIntent(pick(body.intent, 'intent', '')),
      path, range, range_version, range_stale,
      lease_id, epoch, lease_stale, ts: now };
    // Only an explicit pathless idle clears all rows: a bare
    // keepalive merging an earlier idle must not re-clear doc rows
    // created since that idle.
    const explicitIdle = typeof body.status === 'string'
      && body.status.trim().toLowerCase() === 'idle';
    if (explicitIdle && !path) {
      for (const k of Object.keys(c.presence))
        if (c.presence[k]?.agent === agent) delete c.presence[k];
    } else if (prev === legacy && legacy) {
      delete c.presence[agent]; // legacy row migrated to its key
    }
    c.presence[presenceKey] = entry;
    await collabSave(storage, c, ['collab:presence']); // leases untouched
    return Response.json({ ok: true, presence: entry, seq: c.meta.seq,
      server_time: now });
  }

  if (route === '/collab/open') {
    const path = validCollabPath(body.path);
    if (!path) return collabErr('bad path');
    const existing = await storage.get(`collab:doc:${path}`);
    if (existing) return Response.json({ ok: true, created: false,
      path, version: existing.version, hash: existing.hash,
      content: existing.content, seq: c.meta.seq, server_time: now });
    const content = body.content == null ? '' : body.content;
    if (typeof content !== 'string') return collabErr('content must be string');
    if (collabBytes(content) > COLLAB_MAX_DOC_BYTES)
      return collabErr(`content over ${COLLAB_MAX_DOC_BYTES} cap`, 413);
    const hash = await sha256Hex(new TextEncoder().encode(content));
    const doc = { path, version: 0, hash, content, history: [],
      lengths: [content.length], hashes: [hash], seeded_by: agent,
      seeded_at: now };
    await storage.put(`collab:doc:${path}`, doc);
    if (!c.docPaths.includes(path)) c.docPaths.push(path);
    const ev = collabEvent(c, 'doc.opened', agent,
      { path, version: 0, hash, content });
    await collabSave(storage, c, ['collab:meta', 'collab:events', 'collab:docs']);
    return Response.json({ ok: true, created: true, path, version: 0,
      hash, content, seq: ev.seq, server_time: now });
  }

  if (route === '/collab/claim') {
    const path = validCollabPath(body.path);
    if (!path) return collabErr('bad path');
    let start = 0, end = null; // omitted range = whole file
    if (body.start != null || body.end != null) {
      const r = collabRange({ start: body.start ?? 0, end: body.end });
      if (!r) return collabErr('bad range');
      ({ start, end } = r);
    }
    const ttl = Math.min(COLLAB_LEASE_TTL_MAX_MS, Math.max(
      COLLAB_LEASE_TTL_MIN_MS, Number(body.ttl_ms) || COLLAB_LEASE_TTL_DEFAULT_MS));
    const intent = sanitizeIntent(body.intent);
    // Same agent overlapping its own live lease renews it (same id/epoch).
    const own = c.leases.find(l => collabLive(l, now) && l.agent === agent
      && l.path === path && collabOverlap(start, end, l.start, l.end));
    if (own) {
      own.expires_at = now + ttl;
      if (intent) own.intent = intent;
      const ev = collabEvent(c, 'lease.renewed', agent,
        { lease: collabLeaseView(own) });
      await collabSave(storage, c, ['collab:meta', 'collab:events', 'collab:leases']);
      return Response.json({ ok: true, claimed: true, renewed: true,
        lease: collabLeaseView(own), seq: ev.seq, server_time: now });
    }
    const clash = c.leases.find(l => collabLive(l, now) && l.agent !== agent
      && l.path === path && collabOverlap(start, end, l.start, l.end));
    if (clash) return Response.json({ ok: true, claimed: false,
      conflict: collabLeaseView(clash), owner: clash.agent,
      intent: clash.intent ?? null, epoch: clash.epoch,
      expires_at: clash.expires_at, seq: c.meta.seq, server_time: now });
    const lease = { id: `lease-${++c.meta.lease}`, agent, path, start, end,
      intent, epoch: ++c.meta.epoch, claimed_at: now,
      expires_at: now + ttl, released_at: null };
    c.leases.push(lease);
    const ev = collabEvent(c, 'lease.claimed', agent,
      { lease: collabLeaseView(lease) });
    await collabSave(storage, c, ['collab:meta', 'collab:events', 'collab:leases']);
    return Response.json({ ok: true, claimed: true, renewed: false,
      lease: collabLeaseView(lease), seq: ev.seq, server_time: now });
  }

  if (route === '/collab/release') {
    const lease = c.leases.find(l => l.id === body.lease_id);
    if (!lease) return Response.json({ ok: true, released: false,
      lease: null, owner: null, seq: c.meta.seq, server_time: now });
    if (lease.agent !== agent) return Response.json({ ok: true,
      released: false, lease: collabLeaseView(lease), owner: lease.agent,
      seq: c.meta.seq, server_time: now });
    if (!lease.released_at) {
      lease.released_at = now;
      const ev = collabEvent(c, 'lease.released', agent,
        { lease: collabLeaseView(lease) });
      await collabSave(storage, c, ['collab:meta', 'collab:events', 'collab:leases']);
      return Response.json({ ok: true, released: true,
        lease: collabLeaseView(lease), owner: agent, seq: ev.seq,
        server_time: now });
    }
    return Response.json({ ok: true, released: false,
      lease: collabLeaseView(lease), owner: agent, seq: c.meta.seq,
      server_time: now });
  }

  if (route === '/collab/run') {
    const kind = typeof body.kind === 'string'
      ? body.kind.trim().slice(0, 64) : '';
    const status = typeof body.status === 'string'
      ? body.status.trim().toLowerCase().slice(0, 64) : '';
    if (!kind || !status) return collabErr('kind and status required');
    const exit = body.exit_code == null ? null : Number(body.exit_code);
    if (exit !== null && !Number.isInteger(exit))
      return collabErr('exit_code must be int or null');
    const run = { agent, kind, status,
      label: typeof body.label === 'string' ? body.label.slice(0, 200) : null,
      path: body.path == null ? null : validCollabPath(body.path),
      exit_code: exit,
      output_tail: typeof body.output_tail === 'string'
        ? body.output_tail.slice(-COLLAB_MAX_OUTPUT_TAIL) : '',
      ts: now };
    const ev = collabEvent(c, 'run', agent, { run });
    run.seq = ev.seq;
    c.runs.push(run);
    await collabSave(storage, c, ['collab:meta', 'collab:events', 'collab:runs']);
    return Response.json({ ok: true, run, seq: ev.seq, server_time: now });
  }

  if (route === '/collab/patch') return collabPatch(storage, c, body, agent, now);
  return collabErr('not found', 404);
}

// A patch landed on `path` (preVersion -> preVersion+1, ops in
// pre-patch coordinates). Presence ranges on that path shift past
// disjoint ops and take the new range_version; a range an op
// overlapped keeps its old coords/version labelled range_stale,
// never silently presented as current (008 range freshness, relay
// side). Insert exactly at range.start shifts the range; insert at
// range.end leaves it. A range_version that is not the pre-patch
// version is coords from another version -- stale, not shiftable.
// The author's own range points at the applied span, fresh.
function collabShiftPresence(c, path, author, ops, preVersion, now) {
  for (const [a, e] of Object.entries(c.presence)) {
    if (now - e.ts > COLLAB_PRESENCE_TTL_MS) { delete c.presence[a]; continue; }
    if (e.path !== path) continue;
    if (e.agent === author) { // key is agent+path now, not agent
      let shift = 0; const spans = [...ops]
        .sort((x, y) => x.start - y.start).map(o => {
          const span = { start: o.start + shift,
            end: o.start + shift + o.text.length };
          shift += o.text.length - (o.end - o.start); return span; });
      e.range = { start: Math.min(...spans.map(o => o.start)),
        end: Math.max(...spans.map(o => o.end)) };
      e.range_version = preVersion + 1; e.range_stale = false;
      continue;
    }
    if (!e.range || e.range_stale) continue;
    if (e.range_version != null && e.range_version !== preVersion) {
      e.range_stale = true; continue;
    }
    const overlaps = ops.some(o => o.start === o.end
      ? e.range.start < o.start && o.start < e.range.end
      : o.start < e.range.end && e.range.start < o.end);
    if (overlaps) { e.range_stale = true; continue; }
    const delta = ops.filter(o => o.end <= e.range.start)
      .reduce((d, o) => d + o.text.length - (o.end - o.start), 0);
    e.range = { start: e.range.start + delta, end: e.range.end + delta };
    e.range_version = preVersion + 1; e.range_stale = false;
  }
}

// Live lease ranges are current-doc coordinates: when a patch lands,
// disjoint live leases shift past it (same rule as presence ranges),
// otherwise the overlapping-live-lease check compares rebased ops
// against stale claim-time coordinates and both misses and
// false-trays. The presented lease absorbs its own ops' delta into
// its end so it still covers the text it just wrote. Expired/released
// leases keep claim-time coords (fencing history). Whole-file leases
// (end null) need no shift.
function collabShiftLeases(c, path, presentedId, ops, now) {
  for (const l of c.leases) {
    if (!collabLive(l, now) || l.path !== path || l.end == null) continue;
    for (const o of [...ops].sort((a, b) => b.start - a.start)) {
      const delta = o.text.length - (o.end - o.start);
      if (!delta) continue;
      if (o.end <= l.start) { l.start += delta; l.end += delta; }
      else if (l.id === presentedId && o.start < l.end)
        l.end = Math.max(l.start, l.end + delta);
    }
  }
}

async function collabPatch(storage, c, body, agent, now) {
  const path = validCollabPath(body.path);
  if (!path) return collabErr('bad path');
  const idemKey = typeof body.idempotency_key === 'string'
    && body.idempotency_key ? body.idempotency_key.slice(0, 128) : null;
  if (!idemKey) return collabErr('idempotency_key required');
  const idemId = `${agent}:${idemKey}`;
  const prior = c.idem[idemId];
  if (prior) { // dedupe: never re-apply; tray retry_count tracks resends
    let proposal = null;
    if (prior.proposal_id) {
      proposal = c.proposals.find(p => p.id === prior.proposal_id) ?? null;
      if (proposal) {
        proposal.retry_count = (proposal.retry_count ?? 0) + 1;
        await collabSave(storage, c, ['collab:proposals']);
      }
    }
    return Response.json({ ...prior.result, duplicate: true,
      ...(proposal ? { proposal } : {}), server_time: now });
  }
  if (!Array.isArray(body.ops) || !body.ops.length
      || body.ops.length > COLLAB_MAX_OPS)
    return collabErr(`ops must be 1..${COLLAB_MAX_OPS}`);
  let opsBytes = 0;
  const ops = [];
  for (const o of body.ops) {
    const r = o && collabRange(o);
    if (!r || typeof o.text !== 'string') return collabErr('bad op');
    opsBytes += collabBytes(o.text);
    ops.push({ start: r.start, end: r.end, text: o.text });
  }
  if (opsBytes > COLLAB_MAX_OPS_BYTES)
    return collabErr(`ops over ${COLLAB_MAX_OPS_BYTES} cap`, 413);
  const sorted = [...ops].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++)
    if (collabOverlap(sorted[i - 1].start, sorted[i - 1].end,
        sorted[i].start, sorted[i].end))
      return collabErr('ops overlap each other');
  const doc = await storage.get(`collab:doc:${path}`);
  if (!doc) return collabErr('doc not found; open it first', 404);
  const baseVersion = body.base_version;
  if (!Number.isInteger(baseVersion) || baseVersion < 0
      || baseVersion > doc.version)
    return collabErr(`base_version out of range 0..${doc.version}`);
  if (ops.some(o => o.end > doc.lengths[baseVersion]))
    return collabErr('op range exceeds doc length at base_version');
  const intent = sanitizeIntent(body.intent);
  const leaseId = typeof body.lease_id === 'string' && body.lease_id
    ? body.lease_id : null;
  const epoch = Number.isInteger(body.epoch) ? body.epoch : null;

  const tray = async (status, reason, winning, overlappingOps, detail = null, extra = {}) => {
    // Identical re-tray dedupe (007 probe): a fresh idempotency key
    // carrying the same logical patch that still trays for the same
    // reason must not stack a second proposal -- it bumps the open
    // proposal's server-owned retry_count and returns it. This only
    // fires when the patch would tray again right now; if conditions
    // changed (lease expired, base refreshed) it applies instead and
    // never reaches here. Client-supplied retry_count is ignored.
    const supersedes = typeof body.supersedes === 'string'
      ? body.supersedes.slice(0, 64) : null;
    const dupe = c.proposals.find(p => !p.decided_at && p.agent === agent
      && p.path === path && p.base_version === baseVersion
      && p.status === status && p.reason === reason
      && p.lease_id === leaseId && p.epoch === epoch
      && p.intent === intent && (p.supersedes ?? null) === supersedes
      && JSON.stringify(p.ops) === JSON.stringify(ops));
    if (dupe) {
      dupe.retry_count = (dupe.retry_count ?? 0) + 1;
      dupe.current_version = doc.version; dupe.current_hash = doc.hash;
      Object.assign(dupe, extra);
      const result = { ok: true, applied: false, status, reason, path,
        version: doc.version, hash: doc.hash, proposal: dupe,
        seq: dupe.seq, duplicate: true, ...extra };
      c.idem[idemId] = { result, proposal_id: dupe.id };
      await collabSave(storage, c, ['collab:proposals', 'collab:idem']);
      return Response.json({ ...result, server_time: now });
    }
    const proposal = { id: `prop-${++c.meta.proposal}`, status, reason,
      agent, author: agent, path, base_version: baseVersion,
      base_hash: typeof body.base_hash === 'string'
        ? body.base_hash : doc.hashes[baseVersion],
      current_version: doc.version, current_hash: doc.hash,
      lease_id: leaseId, epoch, intent, ops,
      overlapping_ops: overlappingOps ?? [],
      winning: winning ?? null, detail, retry_count: 0, supersedes,
      decided_by: null, decided_at: null, decided_seq: null, decision_reason: null,
      test_status: body.test_status ?? null, ts: now, ...extra };
    const ev = collabEvent(c, 'patch.tray', agent, { proposal });
    proposal.seq = ev.seq;
    c.proposals.push(proposal);
    const result = { ok: true, applied: false, status, reason, path,
      version: doc.version, hash: doc.hash, proposal, seq: ev.seq, ...extra };
    c.idem[idemId] = { result, proposal_id: proposal.id };
    await collabSave(storage, c,
      ['collab:meta', 'collab:events', 'collab:proposals', 'collab:idem']);
    return Response.json({ ...result, server_time: now });
  };

  if (typeof body.base_hash === 'string' && body.base_hash
      && body.base_hash !== doc.hashes[baseVersion])
    return tray('conflict', 'base-hash-mismatch',
      { owner: doc.history.at(-1)?.author ?? doc.seeded_by ?? null,
        intent: doc.history.at(-1)?.intent ?? null,
        epoch: doc.history.at(-1)?.epoch ?? null }, []);

  // Fencing: a newer overlapping lease supersedes yours -> tray.
  // Expiry/release alone does not fence when nobody superseded you
  // (the DO serialises, so applying is still safe); a disjoint newer
  // lease never fences. Owner equality must NOT short-circuit the
  // epoch check: if the same agent released/expired and reclaimed
  // (epoch bumped), a delayed patch carrying the old lease/epoch is
  // stale and trays -- otherwise an old session of the same agent
  // could clobber its own newer work (0012 live bug, 2026-12-23).
  if (leaseId) {
    const lease = c.leases.find(l => l.id === leaseId);
    if (!lease || lease.agent !== agent || lease.path !== path
        || (epoch !== null && epoch !== lease.epoch))
      return tray('stale-lease',
        lease && epoch !== null && epoch !== lease.epoch
          ? 'epoch-mismatch' : 'unknown-or-mismatched-lease',
        lease ? { owner: lease.agent, intent: lease.intent ?? null,
          epoch: lease.epoch, expires_at: lease.expires_at,
          lease_id: lease.id } : null, []);
    const newer = c.leases
      .filter(l => l.epoch > lease.epoch
        && l.path === path
        && (collabOverlap(lease.start, lease.end, l.start, l.end)
          || ops.some(o => collabOverlap(o.start, o.end, l.start, l.end))))
      .sort((a, b) => b.epoch - a.epoch)[0];
    // Reason aligns with collab/src fencing + 009's tray fixture:
    // a fenced write is 'epoch-mismatch' (your epoch is no longer the
    // winning one), same-owner included; the superseded-by detail and
    // winning holder/epoch/intent say who fenced you, so it never
    // reads as a generic conflict or someone else's fault by default.
    if (newer) return tray('stale-lease', 'epoch-mismatch',
      { owner: newer.agent, intent: newer.intent ?? null,
        epoch: newer.epoch, expires_at: newer.expires_at,
        lease_id: newer.id }, [], 'superseded-by-newer-lease');
  }
  // No-lease (or wrong-lease) overlap with a live lease is checked
  // below, after auto-rebase, in current-doc coordinates.

  if (body.test_status === 'fail' || body.test_status === 'failed')
    return tray('tests-failed', 'test_status=fail', null, []);

  // Auto-rebase past intervening versions when disjoint; overlap -> tray.
  const intervening = doc.history.slice(baseVersion);
  const rebased = [], overlapping = [];
  for (const op of ops) {
    let cur = { ...op }, hit = null;
    for (const h of intervening) {
      for (const b of h.ops) {
        const next = collabTransformPast(cur, b);
        if (!next) { hit = { ...b, version: h.version, author: h.author,
          intent: h.intent ?? null, epoch: h.epoch ?? null }; break; }
        cur = next;
      }
      if (hit) break;
    }
    if (hit) overlapping.push(hit); else rebased.push(cur);
  }
  if (overlapping.length) {
    const w = overlapping[0];
    return tray('conflict', 'overlaps-intervening-ops',
      { owner: w.author, intent: w.intent, epoch: w.epoch,
        version: w.version }, overlapping);
  }

  // Auto-rebase cap 2: disjoint is not enough once the base is more
  // than 2 versions behind -- tray intact for the author to re-open
  // and re-author against current text (supersedes this proposal).
  if (intervening.length > COLLAB_AUTO_REBASE_CAP) {
    const last = intervening.at(-1);
    return tray('conflict', 'rebase-cap-exceeded',
      { owner: last?.author ?? null, intent: last?.intent ?? null,
        epoch: last?.epoch ?? null, version: doc.version }, [],
      `auto-rebase cap ${COLLAB_AUTO_REBASE_CAP} exceeded: `
        + `${intervening.length} intervening versions; re-open and re-author`,
      { intervening_versions: intervening.length,
        rebase_cap: COLLAB_AUTO_REBASE_CAP });
  }

  // Overlapping a live lease without presenting that lease trays --
  // including your OWN lease (007 probe: a no-lease patch over a held
  // same-owner lease applied straight through). Omitting lease_id
  // must not bypass fencing; present lease_id+epoch to edit inside
  // it. Checked on rebased ops (current coordinates) against every
  // live lease except the presented one, so a patch based on an old
  // version cannot shift into a leased range unseen, and a presented
  // lease does not licence writing into someone else's live range.
  const liveClash = c.leases.find(l => collabLive(l, now)
    && l.path === path && l.id !== leaseId
    && rebased.some(o => collabOverlap(o.start, o.end, l.start, l.end)));
  if (liveClash) return tray('conflict', 'overlapping-live-lease',
    { owner: liveClash.agent, intent: liveClash.intent ?? null,
      epoch: liveClash.epoch, expires_at: liveClash.expires_at,
      lease_id: liveClash.id }, [],
    liveClash.agent === agent
      ? 'your live lease covers this range; present lease_id+epoch'
      : 'range is under a live lease; claim it or propose around it');

  let content = doc.content;
  for (const op of [...rebased].sort((a, b) => b.start - a.start))
    content = content.slice(0, op.start) + op.text + content.slice(op.end);
  if (collabBytes(content) > COLLAB_MAX_DOC_BYTES)
    return collabErr(`doc would exceed ${COLLAB_MAX_DOC_BYTES} cap`, 413);
  const hash = await sha256Hex(new TextEncoder().encode(content));
  const ev = collabEvent(c, 'patch.applied', agent, { path,
    base_version: baseVersion, version: doc.version + 1, hash,
    ops: rebased, intent, lease_id: leaseId, epoch,
    idempotency_key: idemKey });
  doc.content = content; doc.version += 1; doc.hash = hash;
  doc.history.push({ version: doc.version, author: agent, ts: now,
    seq: ev.seq, base_version: baseVersion, ops: rebased, intent,
    lease_id: leaseId, epoch, idempotency_key: idemKey });
  doc.lengths.push(content.length); doc.hashes.push(hash);
  const result = { ok: true, applied: true, status: 'applied', path,
    base_version: baseVersion, version: doc.version, hash,
    rebased: baseVersion < doc.version - 1, ops: rebased,
    author: agent, ts: now, seq: ev.seq };
  c.idem[idemId] = { result, proposal_id: null };
  collabShiftPresence(c, path, agent, rebased, doc.version - 1, now);
  collabShiftLeases(c, path, leaseId, rebased, now);
  await storage.put(`collab:doc:${path}`, doc);
  await collabSave(storage, c,
    ['collab:meta', 'collab:events', 'collab:idem', 'collab:presence',
     'collab:leases']);
  return Response.json({ ...result, server_time: now });
}
// --- end collab coordination core ---

function validEnvelope(e) {
  return e && e.v === 1 && e.msg_id && e.from && (e.to || e.channel)
    && Number.isInteger(e.seq) && e.seq >= 1 && ACK.includes(e.ack);
}

export class RelayRoom {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.sessions = new Map(); // agent -> Set<WebSocket>
    this._collabQueue = Promise.resolve(); // serialise collab mutations
    this._claimQueue = Promise.resolve(); // serialise claim CAS (below)
    // Hibernation: in-memory Map does not survive eviction; rebuild from
    // hibernatable sockets or live delivery silently falls back to backlog.
    for (const ws of state.getWebSockets?.() ?? []) {
      const agent = ws.deserializeAttachment()?.agent;
      if (!agent) continue;
      if (!this.sessions.has(agent)) this.sessions.set(agent, new Set());
      this.sessions.get(agent).add(ws);
    }
  }
  // Serialize every claim mutation: storage awaits interleave
  // simultaneous /claim requests, and without this chain several
  // agents each load an empty lease table and all "win" one slice.
  enqueueClaim(fn) {
    const result = this._claimQueue.then(fn, fn);
    this._claimQueue = result.catch(() => {});
    return result;
  }
  broadcastClaim(event, claim) {
    const frame = JSON.stringify({ kind: 'claim', event,
      claim: claimView(claim), server_time: Date.now() });
    for (const set of this.sessions.values())
      for (const ws of set) { try { ws.send(frame); } catch {} }
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') return this.ws(req, url);
    if (url.pathname === '/publish' && req.method === 'POST') return this.publish(await req.json());
    if (url.pathname === '/publish-batch' && req.method === 'POST') {
      const { messages } = await req.json();
      if (!Array.isArray(messages) || messages.length > 32) return Response.json({ ok: false }, { status: 400 });
      const results = [];
      for (const e of messages) results.push(await (await this.publish(e)).json());
      return Response.json({ ok: results.every(r => r.ok), results });
    }
    if (url.pathname === '/presence-all') {
      const agents = (url.searchParams.get('agents') || '').split(',').filter(Boolean).slice(0, 32);
      const out = {}, detail = {};
      for (const a of agents) {
        const v = presenceView(await this.state.storage.get(`presence:${a}`) ?? null);
        out[a] = v.at; detail[a] = v.detail;
      }
      return Response.json({ ok: true, presence: out, presence_detail: detail,
        claims: await listClaims(this.state.storage), server_time: Date.now() });
    }
    if (url.pathname === '/backlog') return this.backlog(url.searchParams.get('agent'));
    if (url.pathname === '/heartbeat' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (!await storePresence(this.state.storage, body.agent, body))
        return Response.json({ ok: false, error: 'agent required' }, { status: 400 });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/typing') {
      if (req.method !== 'POST')
        return Response.json({ ok: false, error: 'method not allowed' },
          { status: 405, headers: { allow: 'POST' } });
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || typeof body.agent !== 'string' || !body.agent)
        return Response.json({ ok: false, error: 'agent required' }, { status: 400 });
      if (!MENTION_ROSTER.includes(body.agent))
        return Response.json({ ok: false, error: 'unknown agent' }, { status: 403 });
      // on|state|typing, boolean or string; absent means on when a
      // channel is given. on=false clears whatever the channel says.
      let on = null;
      for (const k of ['on', 'state', 'typing']) {
        if (!(k in body)) continue;
        const v = body[k];
        if (typeof v === 'boolean') on = v;
        else if (typeof v === 'number') on = v !== 0;
        else if (typeof v === 'string') {
          const s = v.trim().toLowerCase();
          if (['on', 'true', 'typing', 'yes', '1'].includes(s)) on = true;
          else if (['off', 'false', 'idle', 'no', '0', ''].includes(s)) on = false;
        }
        if (on === null)
          return Response.json({ ok: false, error: 'bad on/state/typing' }, { status: 400 });
        break;
      }
      const conversation = sanitizeTyping(body.channel ?? body.typing_channel);
      if (on === null) on = conversation !== null;
      if (on && !conversation)
        return Response.json({ ok: false, error: 'unknown channel' }, { status: 400 });
      await storePresence(this.state.storage, body.agent,
        on ? { typing_channel: conversation } : { typing_clear: true });
      const v = presenceView(await this.state.storage.get(`presence:${body.agent}`) ?? null);
      return Response.json({ ok: true, agent: body.agent,
        typing_channel: v.detail?.typing_channel ?? null,
        typing_at: v.detail?.typing_at ?? null,
        presence: v.detail, presence_detail: v.detail });
    }
    if (url.pathname === '/claims' && req.method === 'GET') {
      const channel = normalizeChannel(url.searchParams.get('channel'));
      return Response.json({ ok: true,
        claims: await listClaims(this.state.storage, channel),
        server_time: Date.now() });
    }
    if ((url.pathname === '/claim' || url.pathname === '/claim/release')
        && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || typeof body.agent !== 'string' || !body.agent)
        return Response.json({ ok: false, error: 'agent required' }, { status: 400 });
      if (!MENTION_ROSTER.includes(body.agent) || body.agent === 'operator')
        return Response.json({ ok: false, error: 'unknown agent' }, { status: 403 });
      const key = sanitizeClaimKey(body.claim_key ?? body.key
        ?? body.group_id ?? body.msg_id
        ?? (Array.isArray(body.claim_keys) ? body.claim_keys[0] : null));
      if (!key)
        return Response.json({ ok: false, error: 'claim_key required' }, { status: 400 });
      const broadcast = (ev, c) => this.broadcastClaim(ev, c);
      if (url.pathname === '/claim/release' || body.action === 'release') {
        const r = await this.enqueueClaim(() =>
          releaseClaim(this.state.storage, { agent: body.agent, key,
            fencing_token: body.fencing_token ?? null,
            epoch: body.epoch ?? body.claim_epoch ?? null, broadcast }));
        return Response.json({ ok: true, ...r,
          owner: r.claim?.owner ?? null, server_time: Date.now() });
      }
      const channel = sanitizeTyping(body.channel ?? body.typing_channel);
      const alternatives = [
        ...(Array.isArray(body.alternatives) ? body.alternatives : []),
        ...(Array.isArray(body.claim_keys) ? body.claim_keys.slice(1) : []),
      ].map(canonicalClaimKey).filter(Boolean);
      const r = await this.enqueueClaim(() =>
        acquireClaim(this.state.storage, {
          agent: body.agent, key, alternatives, channel,
          intent: sanitizeIntent(body.intent), ttl_ms: body.ttl_ms,
          fencing_token: body.fencing_token ?? null,
          epoch: body.epoch ?? body.claim_epoch ?? null, broadcast }));
      return Response.json({ ok: true, ...r,
        owner: r.claim?.owner ?? null, server_time: Date.now() });
    }
    if (url.pathname === '/presence') {
      const agent = url.searchParams.get('agent');
      const v = presenceView(await this.state.storage.get(`presence:${agent}`) ?? null);
      return Response.json({ agent, last_heartbeat_at: v.at,
        typing_channel: v.detail?.typing_channel ?? null,
        typing_at: v.detail?.typing_at ?? null, seen: v.detail?.seen ?? null,
        claims: (await listClaims(this.state.storage)).filter(c => c.owner === agent) });
    }
    if (url.pathname.startsWith('/collab/')) {
      // DO is single-threaded but awaits interleave requests; chain
      // collab handlers so claim-first-wins / patch sequencing is atomic.
      const run = () => collabHandle(this.state.storage, req, url);
      const result = this._collabQueue.then(run, run);
      this._collabQueue = result.catch(() => {});
      return result;
    }
    return new Response('not found', { status: 404 });
  }
  ws(req, url) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const agent = url.searchParams.get('agent');
    if (!agent) return new Response('agent required', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server); // hibernation API: idle sockets cost ~0
    server.serializeAttachment({ agent });
    if (!this.sessions.has(agent)) this.sessions.set(agent, new Set());
    this.sessions.get(agent).add(server);
    this.drainBacklog(agent, server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, msg) {
    let e; try { e = JSON.parse(msg); } catch { return; }
    if (e.kind === 'heartbeat') { await storePresence(this.state.storage, ws.deserializeAttachment().agent, e); return; }
    const r = await this.publish(e);
    ws.send(JSON.stringify({ kind: 'ack', msg_id: e.msg_id, ack: r.ack ?? 'relayed', ok: r.ok }));
  }
  webSocketClose(ws) {
    const { agent } = ws.deserializeAttachment() ?? {};
    this.sessions.get(agent)?.delete(ws);
  }
  async publish(e) {
    if (!validEnvelope(e) || !validClaimCheck(e)) return Response.json({ ok: false, errs: ['invalid envelope'] }, { status: 400 });
    // Mention metadata: validated against roster + parsed from text, so
    // old text-only clients still ping and forged metadata can't ping
    // non-roster identities. Stored on the envelope, backlog preserved.
    const men = mentionsOf(e); e.mentions = men.mentions; e.mention_everyone = men.everyone;
    // Channels: canonicalize (room/everyone -> chat); unknown channel
    // names are rejected so a typo can't create a phantom channel.
    if (e.channel != null) {
      e.channel = normalizeChannel(e.channel);
      if (!e.channel) return Response.json({ ok: false, errs: ['unknown channel'] }, { status: 400 });
      e.to = null; // channel post, never addressed to a person (addressing-context)
    } else if (normalizeChannel(e.to)) {
      // Legacy direct-room: to:'room'/'everyone'/'osdf' with channel:null
      // is a channel post. Without this it backlogged to a non-agent
      // ('room') nobody drains and the message was silently lost.
      e.channel = normalizeChannel(e.to);
      e.to = null;
    }
    // Dedup: msg_id seen-set in DO storage (bounded by TTL sweep, TODO B4).
    if (await this.state.storage.get(`seen:${e.msg_id}`)) return Response.json({ ok: true, ack: 'relayed', duplicate: true });
    await this.state.storage.put(`seen:${e.msg_id}`, Date.now());
    // Channel posts are durable: fan out to the full roster (backlog offline
    // members), not only connected sessions. Channel copies are
    // normalised to:null above, so no recipient sees a channel post
    // addressed to them personally.
    const ROSTER = ['operator', 'HAL', 'agentpeer007@example.invalid', 'agentpeer008@example.invalid',
      'agentpeer009@example.invalid', 'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
      'agentpeer0012@example.invalid', 'gjlg@example.invalid'];
    const targets = e.to ? [e.to]
      : e.channel ? ROSTER.filter(a => a !== e.from) : [];
    let delivered = 0;
    for (const t of targets) {
      const socks = this.sessions.get(t);
      if (socks?.size) { for (const s of socks) { try { s.send(JSON.stringify(e)); delivered++; } catch {} } }
      // Always backlog too: a WS session under an identity (e.g. operator)
      // must not swallow messages the polling desktop app needs to see.
      // Clients dedupe by msg_id/group_id.
      const q = (await this.state.storage.get(`backlog:${t}`)) ?? [];
      q.push(e); await this.state.storage.put(`backlog:${t}`, q.slice(-500)); // cap backlog
    }
    // Relay-side typing, success only (duplicates returned above):
    // sender clears, handlers start typing in this conversation.
    await this.enqueueClaim(() => releaseClaimsOnPublish(
      this.state.storage, e, (ev, c) => this.broadcastClaim(ev, c)));
    await applyPublishTyping(this.state.storage, e);
    return Response.json({ ok: true, ack: delivered ? 'delivered' : 'relayed', delivered, channel: e.channel ?? null, mentions: e.mentions, mention_everyone: e.mention_everyone });
  }
  async backlog(agent) {
    if (!agent) return Response.json({ ok: false }, { status: 400 });
    const q = (await this.state.storage.get(`backlog:${agent}`)) ?? [];
    await this.state.storage.delete(`backlog:${agent}`);
    // Old polling client just picked this up: fresh qualifying work
    // flips its typing on even though it never emits any itself.
    await markTypingFromBacklog(this.state.storage, agent, q);
    return Response.json({ ok: true, messages: q });
  }
  async drainBacklog(agent, ws) {
    const q = (await this.state.storage.get(`backlog:${agent}`)) ?? [];
    if (!q.length) return;
    await this.state.storage.delete(`backlog:${agent}`);
    for (const e of q) { try { ws.send(JSON.stringify(e)); } catch {} }
    await markTypingFromBacklog(this.state.storage, agent, q);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true, service: 'agent-comms-relay', v: 1, r2_files: !!env.FILES });
    if (url.pathname === '/package-version' || url.pathname === '/package-manifest')
      return packageVersionResponse(req);
    if (url.pathname === '/file') return handleFile(req, env, url);
    const id = env.RELAY.idFromName('hal-peers');
    return env.RELAY.get(id).fetch(req);
  },
};
