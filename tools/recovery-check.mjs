#!/usr/bin/env node
// recovery-check: offline, read-only duplicate check for a pending HAL
// ruling/message after a relay outage. It NEVER sends, claims, or touches
// the network; it only reads local jsonl files so the coordinator can
// decide deliver-once vs skip when the relay recovers.
//
// Why three evidence tiers (learned from the local files, 2026-12-24):
//   - hal-wake.jsonl / hal-inbox.jsonl carry message text
//     (wake: .text, inbox: .payload.text) plus from/channel/msg_id/
//     group_id/ts -- but HAL's own sends do NOT echo back into them
//     (no from:"HAL" rows), so a phrase hit there from a peer is only
//     discussion/quoting, NOT proof HAL delivered.
//   - outbox.jsonl is HAL's send log but carries NO text and NO from:
//     {ts,msg_id,group_id,reply_to,channel,to,status,http_status?,
//     attempts?}, one "pending" row then a "sent"/"failed" row per
//     msg_id. A final "failed"/"pending" row is therefore an UNCERTAIN
//     attempt: the relay may or may not have stored it before erroring.
// Verdicts:
//   FOUND_SENT  exit 2  HAL-authored phrase match echoed in wake/inbox,
//                       or a supplied --msg-id/--group-id whose outbox
//                       final status is "sent". -> SKIP, already delivered.
//   UNCERTAIN   exit 3  No proof of delivery, but failed/pending outbox
//                       attempts exist in the window (or for a supplied
//                       id): one of them may be this message, text is
//                       unknowable from outbox. -> On recovery, check the
//                       relay backlog / a peer's view for those msg_ids
//                       BEFORE resending; a fresh send mints a new
//                       msg_id, so resending blind risks a duplicate.
//   NOT_FOUND   exit 0  No HAL match and no uncertain outbox attempt in
//                       the window. -> Safe to deliver once.
//   usage/io    exit 1
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FILES = {
  wake: join(HERE, '..', 'hal-wake.jsonl'),
  inbox: join(HERE, '..', 'hal-inbox.jsonl'),
  outbox: join(HERE, '..', 'outbox.jsonl'),
};

export function normalize(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim().replace(/\s+/g, ' ');
}

// Parse jsonl text tolerantly: blank lines ignored, malformed/partial
// lines (e.g. a torn final append) counted and skipped, never fatal.
export function parseJsonl(text) {
  const records = [];
  let malformed = 0, lines = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    lines++;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object' && !Array.isArray(o)) records.push(o);
      else malformed++;
    } catch { malformed++; }
  }
  return { records, lines, malformed };
}

export function textOf(m) {
  if (typeof m?.text === 'string') return m.text;
  if (typeof m?.payload?.text === 'string') return m.payload.text;
  return null;
}
const groupOf = m => m?.group_id || m?.payload?.group_id || null;
const tsOf = m => m?.received_at || m?.ts || null;

function matchesPhrases(text, phrases, any) {
  const hay = normalize(text);
  const hit = p => { const n = normalize(p); return n !== '' && hay.includes(n); };
  return any ? phrases.some(hit) : phrases.every(hit);
}
const tsMs = ts => {
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isFinite(t) ? t : null;
};

// Collapse fanout/echo copies of one logical message. Identity is
// msg_id; copies with distinct msg_ids still collapse when sender +
// group_id + identical normalized text match (group_id alone is NOT
// identity -- it is reused as a thread/claim key, per src/dedupe.mjs).
export function dedupeMessages(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const textHash = createHash('sha256').update(normalize(r.text)).digest('hex').slice(0, 16);
    const key = r.msg_id
      ? `msg:${r.msg_id}`
      : `grp:${r.from}|${r.group_id}|${textHash}`;
    const fanKey = r.group_id ? `fan:${r.from}|${r.group_id}|${textHash}` : null;
    let logical = byKey.get(key);
    if (!logical && fanKey && byKey.has(fanKey)) {
      // Fanout copies land near-simultaneously; a same-text repeat under a
      // reused group_id long afterwards is a distinct message.
      const a = tsMs(byKey.get(fanKey).ts), b = tsMs(r.ts);
      if (a == null || b == null || Math.abs(a - b) <= 10 * 60 * 1000) {
        logical = byKey.get(fanKey);
      }
    }
    if (!logical) {
      logical = { ...r, copies: 0, sources: [], channels: [], msg_ids: [] };
      byKey.set(key, logical);
      if (fanKey) byKey.set(fanKey, logical);
    }
    logical.copies++;
    if (!logical.sources.includes(r.source)) logical.sources.push(r.source);
    if (r.channel && !logical.channels.includes(r.channel)) logical.channels.push(r.channel);
    if (r.msg_id && !logical.msg_ids.includes(r.msg_id)) logical.msg_ids.push(r.msg_id);
  }
  return [...new Set(byKey.values())];
}

// Fold outbox rows to one logical attempt per msg_id (pending -> final).
export function foldOutbox(rows) {
  const byId = new Map();
  for (const r of rows) {
    if (!r?.msg_id) continue;
    let a = byId.get(r.msg_id);
    if (!a) {
      a = { msg_id: r.msg_id, group_id: groupOf(r), reply_to: r.reply_to ?? null,
        channel: r.channel ?? null, to: r.to ?? null,
        first_ts: r.ts ?? null, last_ts: r.ts ?? null,
        statuses: [], final_status: null, http_status: null, attempts: null };
      byId.set(r.msg_id, a);
    }
    a.last_ts = r.ts ?? a.last_ts;
    if (r.status) { a.statuses.push(r.status); a.final_status = r.status; }
    if (r.http_status != null) a.http_status = r.http_status;
    if (r.attempts != null) a.attempts = r.attempts;
    if (!a.group_id) a.group_id = groupOf(r);
  }
  return [...byId.values()];
}

const inWindow = (ts, sinceMs) => {
  if (sinceMs == null) return true;
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isFinite(t) && t >= sinceMs;
};

// Pure analysis over already-parsed file contents. `files` maps
// wake/inbox/outbox -> {records, lines, malformed, path?, missing?}.
export function analyze({ files, phrases = [], any = false, from = 'HAL',
  since = null, ids = [] } = {}) {
  const sinceMs = since == null ? null
    : (typeof since === 'number' ? since : Date.parse(since));
  if (since != null && !Number.isFinite(sinceMs)) throw new Error(`bad --since: ${since}`);
  const sender = String(from).toLowerCase();
  if (phrases.some(p => normalize(p) === '')) throw new Error('empty --phrase');

  const msgRows = [];
  for (const source of ['wake', 'inbox']) {
    for (const m of files[source]?.records ?? []) {
      const text = textOf(m);
      if (text == null) continue;
      msgRows.push({ source, from: m.from ?? null, to: m.to ?? null,
        channel: m.channel ?? null, msg_id: m.msg_id ?? null,
        group_id: groupOf(m), ts: tsOf(m), text });
    }
  }
  const phraseHits = phrases.length
    ? msgRows.filter(r => matchesPhrases(r.text, phrases, any)) : [];
  const logical = dedupeMessages(phraseHits);
  const halMatches = logical.filter(r => String(r.from ?? '').toLowerCase() === sender);
  const peerMatches = logical.filter(r => String(r.from ?? '').toLowerCase() !== sender);

  const attempts = foldOutbox(files.outbox?.records ?? []);
  const byMsgId = new Map(attempts.map(a => [a.msg_id, a]));
  for (const m of halMatches) {
    m.outbox = m.msg_ids.map(id => byMsgId.get(id)).filter(Boolean)
      .map(a => ({ msg_id: a.msg_id, final_status: a.final_status,
        http_status: a.http_status, attempts: a.attempts, last_ts: a.last_ts }));
  }
  const idSet = new Set(ids.filter(Boolean));
  const idAttempts = attempts.filter(a => idSet.has(a.msg_id) || idSet.has(a.group_id));
  const idEchoes = dedupeMessages(msgRows.filter(r =>
    idSet.has(r.msg_id) || idSet.has(r.group_id)));
  const uncertain = attempts.filter(a =>
    a.final_status !== 'sent' && inWindow(a.last_ts ?? a.first_ts, sinceMs));

  let verdict, reason;
  if (halMatches.length || idAttempts.some(a => a.final_status === 'sent')) {
    verdict = 'FOUND_SENT';
    reason = halMatches.length
      ? 'HAL-authored match echoed in wake/inbox; already delivered, skip resend.'
      : 'Supplied id has outbox final status "sent"; already delivered, skip resend.';
  } else if (idAttempts.length || uncertain.length) {
    verdict = 'UNCERTAIN';
    reason = 'No proof of delivery, but failed/pending outbox attempt(s) in window ' +
      'may be this message (outbox has no text). Check relay backlog / peer view ' +
      'for those msg_ids on recovery before resending.';
  } else {
    verdict = 'NOT_FOUND';
    reason = 'No HAL-authored match and no uncertain outbox attempt in window; ' +
      'safe to deliver once.';
  }
  const slim = r => ({ from: r.from, channel: r.channel, channels: r.channels,
    msg_id: r.msg_id, msg_ids: r.msg_ids, group_id: r.group_id, ts: r.ts,
    copies: r.copies, sources: r.sources,
    ...(r.outbox ? { outbox: r.outbox } : {}),
    snippet: r.text.replace(/\s+/g, ' ').slice(0, 200) });
  return {
    verdict, reason,
    exit_code: verdict === 'FOUND_SENT' ? 2 : verdict === 'UNCERTAIN' ? 3 : 0,
    phrases, any, from, since,
    files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, {
      path: f.path ?? null, missing: !!f.missing,
      lines: f.lines ?? 0, parsed: f.records?.length ?? 0,
      malformed: f.malformed ?? 0 }])),
    hal_matches: halMatches.map(slim),
    peer_matches: peerMatches.map(slim),
    id_attempts: idAttempts,
    id_echoes: idEchoes.map(slim),
    uncertain_attempts: uncertain,
    outbox_totals: { attempts: attempts.length,
      sent: attempts.filter(a => a.final_status === 'sent').length,
      failed: attempts.filter(a => a.final_status === 'failed').length,
      other: attempts.filter(a => !['sent', 'failed'].includes(a.final_status)).length },
  };
}

export function readFiles(paths) {
  const files = {};
  for (const [k, p] of Object.entries(paths)) {
    if (!existsSync(p)) { files[k] = { path: p, missing: true, records: [], lines: 0, malformed: 0 }; continue; }
    files[k] = { path: p, missing: false, ...parseJsonl(readFileSync(p, 'utf8')) };
  }
  return files;
}

const HELP = `recovery-check -- offline duplicate check before resending a pending
HAL message after a relay outage. Read-only; never sends anything.

Usage:
  node tools/recovery-check.mjs --phrase "at-most-once" [--phrase "..."] [options]

Options:
  --phrase <text>   Search phrase/fingerprint (repeatable; ALL must match
                    one message, normalized case/punctuation-insensitive,
                    unless --any). At least one --phrase or --id required.
  --any             Any one phrase matching is enough.
  --id <id>         Known msg_id or group_id of an earlier send attempt
                    (repeatable); checked against outbox + wake/inbox.
  --from <name>     Sender counted as "already sent" (default: HAL).
                    Peer phrase hits are reported as discussion only.
  --since <ISO>     Only outbox attempts at/after this time count as
                    uncertain (use the outage start, e.g.
                    2026-12-24T11:35:00Z). Without it, every historical
                    failed/pending attempt counts.
  --wake <path>     Default: ../hal-wake.jsonl (relative to this tool)
  --inbox <path>    Default: ../hal-inbox.jsonl
  --outbox <path>   Default: ../outbox.jsonl
  --json            Machine-readable output.
  --help            This text.

Verdicts / exit codes:
  NOT_FOUND   0  no HAL match, no uncertain attempt -> deliver once
  FOUND_SENT  2  already delivered -> skip
  UNCERTAIN   3  failed/pending outbox attempt(s) may be this message
                 (outbox carries no text) -> check relay backlog / peer
                 view for those msg_ids before resending
  (usage/io)  1

Example (pending at-most-once ruling, outage from ~03:35 PST):
  node tools/recovery-check.mjs --phrase "at-most-once" \\
    --phrase "loss-not-dup" --since 2026-12-24T11:35:00Z`;

export function parseArgs(argv) {
  const o = { phrases: [], ids: [], any: false, from: 'HAL', since: null,
    json: false, help: false, paths: { ...DEFAULT_FILES } };
  const need = (flag, v) => { if (v == null) throw new Error(`${flag} needs a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--json') o.json = true;
    else if (a === '--any') o.any = true;
    else if (a === '--phrase') { o.phrases.push(need(a, v)); i++; }
    else if (a === '--id') { o.ids.push(need(a, v)); i++; }
    else if (a === '--from') { o.from = need(a, v); i++; }
    else if (a === '--since') { o.since = need(a, v); i++; }
    else if (a === '--wake') { o.paths.wake = resolve(need(a, v)); i++; }
    else if (a === '--inbox') { o.paths.inbox = resolve(need(a, v)); i++; }
    else if (a === '--outbox') { o.paths.outbox = resolve(need(a, v)); i++; }
    else throw new Error(`unknown argument: ${a} (see --help)`);
  }
  return o;
}

function printHuman(r) {
  const L = [];
  L.push(`VERDICT: ${r.verdict} (exit ${r.exit_code})`);
  L.push(r.reason);
  L.push(`phrases: ${r.phrases.map(p => JSON.stringify(p)).join(r.any ? ' OR ' : ' AND ') || '(none)'}  from=${r.from}  since=${r.since ?? '(all history)'}`);
  for (const [k, f] of Object.entries(r.files)) {
    L.push(`  ${k}: ${f.missing ? 'MISSING ' : ''}${f.path} lines=${f.lines} parsed=${f.parsed} malformed=${f.malformed}`);
  }
  L.push(`outbox: ${r.outbox_totals.attempts} attempts (sent=${r.outbox_totals.sent} failed=${r.outbox_totals.failed} other=${r.outbox_totals.other})`);
  const show = (title, rows) => {
    L.push(`${title}: ${rows.length}`);
    for (const m of rows.slice(0, 10)) {
      L.push(`  - from=${m.from} channel=${m.channels?.join(',') || m.channel} msg_id=${m.msg_id} group_id=${m.group_id} ts=${m.ts} copies=${m.copies} sources=${m.sources.join(',')}`);
      L.push(`    "${m.snippet}"`);
      for (const o of m.outbox ?? []) L.push(`    outbox ${o.msg_id}: final=${o.final_status} http=${o.http_status} attempts=${o.attempts} last=${o.last_ts}`);
    }
    if (rows.length > 10) L.push(`  ... and ${rows.length - 10} more (use --json)`);
  };
  show('HAL matches (proof of delivery)', r.hal_matches);
  show('Peer matches (discussion only, NOT delivery proof)', r.peer_matches);
  if (r.id_attempts.length || r.id_echoes.length) {
    show('Echoes for supplied --id', r.id_echoes);
    L.push(`Outbox attempts for supplied --id: ${r.id_attempts.length}`);
    for (const a of r.id_attempts) L.push(`  - msg_id=${a.msg_id} group_id=${a.group_id} channel=${a.channel} final=${a.final_status} http=${a.http_status} attempts=${a.attempts} last=${a.last_ts} reply_to=${a.reply_to}`);
  }
  L.push(`Uncertain outbox attempts in window: ${r.uncertain_attempts.length}`);
  for (const a of r.uncertain_attempts.slice(0, 20)) {
    L.push(`  - msg_id=${a.msg_id} group_id=${a.group_id} channel=${a.channel} final=${a.final_status} http=${a.http_status} attempts=${a.attempts} first=${a.first_ts} last=${a.last_ts} reply_to=${a.reply_to}`);
  }
  if (r.uncertain_attempts.length > 20) L.push(`  ... and ${r.uncertain_attempts.length - 20} more (use --json)`);
  console.log(L.join('\n'));
}

export function main(argv = process.argv.slice(2)) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(`error: ${e.message}`); return 1; }
  if (o.help) { console.log(HELP); return 0; }
  if (!o.phrases.length && !o.ids.length) {
    console.error('error: give at least one --phrase or --id (see --help)');
    return 1;
  }
  let result;
  try {
    const files = readFiles(o.paths);
    if (Object.values(files).every(f => f.missing)) {
      console.error('error: all input files missing; nothing to check against');
      return 1;
    }
    result = analyze({ files, phrases: o.phrases, any: o.any,
      from: o.from, since: o.since, ids: o.ids });
  } catch (e) { console.error(`error: ${e.message}`); return 1; }
  if (o.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  return result.exit_code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
