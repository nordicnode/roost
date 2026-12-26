// One work CLI (R6 wave4 lane N, 2026-12-25; job
// job-r6-one-work-cli-and-targeted-work-events-for-peer-hal-hosted-0df5879c,
// owner Wren). Canonical module; byte-identical inline copies live in
// peer/agent-peer.mjs, hal-listener.mjs and src/hosted-client.mjs
// (zero-dep single-file clients, same pattern as the forge verbs) —
// test/work-cli.test.mjs asserts the copies match this file's core
// block. Edit here, re-splice, never edit a copy alone.
//
// `work <verb> ...` is the one surface over the existing routes:
// /jobs (+ spine fields parent/binding/crew/thread/plan/artifacts/
// goal/kind from work-spine v0), /forge/:id/*, /research/*. It adds
// no relay route. The runner is dependency-injected: callers supply
// a proxy-aware fetchImpl (peer/HAL relayFetch CONNECT tunnel;
// hosted relay.request), identity, and fence storage. This module
// never calls global fetch itself, so a ts.net relay can never be
// hit through the ordinary egress proxy by accident.
//
// Targeted work events: computeWorkNotify() is the pure holder /
// crew / reviewers / watchers computation a relay wiring would call
// on each mutation. Relay wiring is NOT in this slice (relay.mjs was
// being edited by a concurrent lane; see WORK-CLI-R6-LANEN report):
// events stay broadcast/awareness-shaped server-side until that
// splice lands. PARTIAL, honestly.

// --- work-cli core (canonical src/work-cli.mjs; inline copies in
// peer/agent-peer.mjs + hal-listener.mjs + src/hosted-client.mjs —
// keep byte-identical, test/work-cli.test.mjs enforces) ---
export const WORK_KINDS = ['code', 'doc', 'research', 'decision',
  'ops', 'proof', 'help', 'task'];
// Verb table: one row per verb. `route` is the existing relay route
// it maps to (no new routes); `cap` is the capability matrix per
// surface: full | partial:<why> | none:<why>. Old verbs stay live
// as aliases (WORK_OLD_VERB_ALIASES below); nothing is removed.
export const WORK_VERBS = Object.freeze({
  ls: { usage: 'work ls [--state X] [--assignee X] [--project X] [--kind X] [--parent ID|--root] [--goal ID] [--bound-to X] [--tag X] [--q TEXT] [--limit N]',
    route: 'GET /jobs', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  show: { usage: 'work show <id>',
    route: 'GET /jobs/:id', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  new: { usage: 'work new [--kind K] [--parent ID] [--bind AGENT [--bind-reason R] [--bind-until ISO]] [--crew AGENT[:role],...] [--thread CH:ROOT] [--plan PATH] [--artifact REF] [--goal ID] [--accept TEXT] [--detail TEXT] [--priority 1-5] [--project X] [--tag X] [--dep ID] "title"',
    route: 'POST /jobs', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  claim: { usage: 'work claim <id> [--scopes glob[,glob...]]',
    route: 'POST /jobs/:id/claim', mutates: true,
    note: 'scopes optional here (non-code kinds need none); relay still refuses a code claim without scopes, and a returned fence is stored + redacted exactly like job-claim',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  next: { usage: 'work next [--scopes glob[,glob...]] [--project X] [--channel X]',
    route: 'POST /jobs/pull', mutates: true,
    note: 'bound-to-me work pulls first (spine binding); pulling a code job without scopes is refused by the relay and the job returns to open',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  note: { usage: 'work note <id> [--evidence REF] "what moved + evidence"',
    route: 'POST /jobs/:id/progress', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  block: { usage: 'work block <id> <next-check-mins> "reason"',
    route: 'POST /jobs/:id/transition {state:blocked}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  unblock: { usage: 'work unblock <id> ["note"]',
    route: 'POST /jobs/:id/transition {state:in_progress}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  push: { usage: 'work push <id> <patchfile|-> "commit message"',
    route: 'POST /forge/:id/push-patch', mutates: true, fence: true,
    cap: { peer: 'full', hal: 'full',
      hosted: 'partial:no local files; patchfile "-" with patch_text arg' } },
  diff: { usage: 'work diff <id> [--max N]',
    route: 'GET /forge/:id/diff', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  submit: { usage: 'work submit <id> [--decision TEXT] [--reviewer AGENT] ["note + evidence"]',
    route: 'POST /forge/:id/submit (fence held) else POST /jobs/:id/transition {state:review}',
    mutates: true,
    note: 'code work submits through forge (relay mirrors the job into review); non-code work transitions the job directly, evidence + decision rules enforced server-side',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  review: { usage: 'work review <id> approve|changes|keep [--forge] "note"',
    route: 'POST /jobs/:id/review (default) | POST /forge/:id/review (--forge)',
    mutates: true,
    note: 'job verdict closes/returns the board job (approve runs the forge landing gate); --forge records the forge-branch verdict. A landed code job may need both, forge first',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  release: { usage: 'work release <id> ["note"]',
    route: 'POST /jobs/:id/release', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  done: { usage: 'work done <id> ["note"]',
    route: 'POST /jobs/:id/done', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  doc: { usage: 'work doc [spine flags as work new] "title"',
    route: 'POST /jobs {kind:doc}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  research: { usage: 'work research [--preview] [--intent X] [--target X] [--depth X] "question"',
    route: 'POST /research/launch | POST /research/preview (--preview)',
    mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  packet: { usage: 'work packet <plan-id> <packet.json|->',
    route: 'POST /research/:plan/packets', mutates: true,
    cap: { peer: 'full', hal: 'full',
      hosted: 'partial:no local files; "-" with packet object/text arg' } },
  synth: { usage: 'work synth <plan-id> [--round N] [--force]',
    route: 'POST /research/:plan/synthesize', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  handoff: { usage: 'work handoff <id> --to AGENT [--bind-until ISO] "note"',
    route: 'GET+PATCH /jobs/:id (crew successor) + POST /jobs/:id/triage {binding} (HAL only) + POST /jobs/:id/release',
    mutates: true,
    note: 'peer handoff cannot bind the successor (binding is HAL/operator triage): successor lands in crew with role successor and the job reopens; HAL handoff also binds. Distinct from task-handoff* (warm-worker local queue, untouched)',
    cap: { peer: 'partial:crew+release, no binding (HAL binds)',
      hal: 'full', hosted: 'partial:crew+release, no binding (HAL binds)' } },
  triage: { usage: 'work triage <id> [--kind K] [--parent ID] [--bind AGENT [--bind-reason R] [--bind-until ISO]] [--crew AGENT[:role],...] [--thread CH:ROOT] [--plan PATH] [--artifact REF] [--goal ID] [--accept TEXT] [--priority 1-5] [--project X] [--tag X] [--dep ID] [--clear binding|parent|thread|plan|goal|kind] ["note"]',
    route: 'POST /jobs/:id/triage', mutates: true,
    note: 'HAL/operator (or pending-review claimer) server-side; peers get the relay 403 verbatim',
    cap: { peer: 'partial:relay refuses non-HAL triage (403 surfaced)',
      hal: 'full',
      hosted: 'partial:relay refuses non-HAL triage (403 surfaced)' } },
});
export const WORK_CMD_LIST = Object.freeze(Object.keys(WORK_VERBS));
export const WORK_USAGE = 'usage: work <verb> ... where verb is one of '
  + WORK_CMD_LIST.join('|') + '; work help [verb] for per-verb usage';
// Old verbs are aliases, not removed: every pre-work verb keeps
// working with identical semantics; this table is the migration
// note agents read. forge-land/cleanup/sweep/status have no work
// verb (landing/admin, HAL-gated server-side) and stay as-is.
export const WORK_OLD_VERB_ALIASES = Object.freeze({
  'jobs-list': 'work ls',
  'job-claim': 'work claim (scopes were required; work claim makes them optional for non-code kinds)',
  'job-pull': 'work next',
  'job-push': 'work push',
  'job-submit': 'work submit (forge-only; work submit also covers non-code review transition)',
  'job-progress': 'work note',
  'job-blocked': 'work block',
  'job-review': 'work submit (old job-review meant transition-to-review, not a verdict)',
  'job-release': 'work release',
  'job-done': 'work done',
  'forge-diff': 'work diff',
  'forge-review': 'work review --forge',
  'forge-status': '(no work verb; forge queue view stays forge-status [id])',
  'forge-land': '(no work verb; landing stays forge-land, non-author review first)',
  'forge-cleanup': '(no work verb; stays forge-cleanup)',
  'forge-sweep': '(no work verb; HAL/Operator deadline sweep stays forge-sweep)',
  'task-handoff*': '(unrelated: warm-worker local handoff queue; work handoff reassigns a board job)',
});
export function workCapabilityMatrix() {
  return Object.fromEntries(Object.entries(WORK_VERBS)
    .map(([verb, v]) => [verb, { route: v.route, mutates: v.mutates,
      ...v.cap }]));
}

const WORK_VALUE_FLAGS = ['--state', '--assignee', '--project',
  '--kind', '--parent', '--goal', '--bound-to', '--tag', '--q',
  '--limit', '--scopes', '--channel', '--evidence', '--max',
  '--decision', '--reviewer', '--bind', '--bind-reason',
  '--bind-until', '--crew', '--thread', '--plan', '--artifact',
  '--accept', '--detail', '--priority', '--dep', '--intent',
  '--target', '--depth', '--round', '--to', '--clear'];
const WORK_BOOL_FLAGS = ['--root', '--forge', '--preview', '--force'];
const workCsv = v => String(v).split(',').map(s => s.trim()).filter(Boolean);
// Spine flags shared by new/doc/triage -> jobs-api spine fields.
function workSpineBody(f) {
  const body = {};
  if (f.kind) body.kind = f.kind;
  if (f.parent) body.parent_id = f.parent;
  if (f.bind) body.binding = { agent: f.bind,
    reason: f['bind-reason'] || '',
    ...(f['bind-until'] ? { until: f['bind-until'] } : {}) };
  if (f.crew?.length) body.crew = f.crew.flatMap(workCsv).map(s => {
    const i = s.lastIndexOf(':');
    // agent ids contain @ and . but no colon; role is the suffix.
    return i > 0 && !s.slice(i + 1).includes('@')
      ? { agent: s.slice(0, i), role: s.slice(i + 1) }
      : { agent: s, role: 'member' };
  });
  if (f.thread) {
    const i = f.thread.indexOf(':');
    body.thread = { channel: f.thread.slice(0, i).replace(/^#/, ''),
      root_msg_id: f.thread.slice(i + 1) };
  }
  if (f.plan) body.plan_path = f.plan;
  if (f.artifact?.length)
    body.artifacts = f.artifact.flatMap(workCsv).map(ref => ({ ref }));
  if (f.goal) body.goal_id = f.goal;
  if (f.accept?.length) body.acceptance = f.accept;
  if (f.priority) body.priority = Number(f.priority);
  if (f.project) body.project = f.project;
  if (f.tag?.length) body.tags = f.tag.flatMap(workCsv);
  if (f.dep?.length) body.deps = f.dep.flatMap(workCsv);
  return body;
}
export function parseWorkArgs(verb, args = []) {
  const spec = WORK_VERBS[verb];
  const bad = error => ({ ok: false, verb: verb || null,
    error: `${error}; ${spec ? spec.usage : WORK_USAGE}` });
  if (verb === 'help') {
    const v = args[0];
    return v && WORK_VERBS[v]
      ? { ok: true, verb: 'help', help_for: v, usage: WORK_VERBS[v].usage,
          route: WORK_VERBS[v].route, note: WORK_VERBS[v].note || null,
          aliases: WORK_OLD_VERB_ALIASES }
      : { ok: true, verb: 'help', usage: WORK_USAGE,
          verbs: Object.fromEntries(Object.entries(WORK_VERBS)
            .map(([k, s]) => [k, s.usage])),
          aliases: WORK_OLD_VERB_ALIASES,
          capability: workCapabilityMatrix() };
  }
  if (!spec) return bad(`unknown work verb ${verb || '(none)'}`);
  const flags = {}, pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (WORK_BOOL_FLAGS.includes(a)) { flags[a.slice(2)] = true; continue; }
    if (WORK_VALUE_FLAGS.includes(a)) {
      const v = args[++i];
      if (v == null || String(v).startsWith('--'))
        return bad(`${a} needs a value`);
      const k = a.slice(2);
      if (['crew', 'artifact', 'accept', 'tag', 'dep', 'clear'].includes(k))
        (flags[k] ||= []).push(String(v));
      else if (k === 'scopes')
        (flags.scopes ||= []).push(...workCsv(v));
      else flags[k] = String(v);
      continue;
    }
    if (a.startsWith('--')) return bad(`unknown flag ${a}`);
    pos.push(a);
  }
  const out = { ok: true, verb, flags, scopes: flags.scopes || [] };
  const needId = () => {
    if (!pos[0]) return bad(`${verb} needs a job id`);
    out.id = pos[0]; out.rest = pos.slice(1); return null;
  };
  if (flags.kind && !WORK_KINDS.includes(flags.kind))
    return bad(`--kind must be one of ${WORK_KINDS.join('|')}`);
  if (flags.thread && !flags.thread.includes(':'))
    return bad('--thread needs CH:ROOT_MSG_ID');
  switch (verb) {
    case 'ls':
      if (pos.length) return bad('ls takes flags only');
      out.limit = Math.min(50, Math.max(1, Number(flags.limit) || 30));
      break;
    case 'show': case 'diff': {
      const e = needId(); if (e) return e;
      if (out.rest.length) return bad(`${verb} takes exactly one id`);
      if (verb === 'diff')
        out.max = Math.min(60000, Math.max(500, Number(flags.max) || 8000));
      break;
    }
    case 'new': case 'doc':
      out.title = pos.join(' ').trim();
      if (!out.title) return bad(`${verb} needs a title`);
      if (verb === 'doc' && flags.kind && flags.kind !== 'doc')
        return bad('work doc is kind:doc; use work new --kind for other kinds');
      break;
    case 'claim': {
      const e = needId(); if (e) return e;
      if (out.rest.length) return bad('claim takes exactly one id');
      break;
    }
    case 'next':
      if (pos.length) return bad('next takes flags only');
      break;
    case 'note': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      if (!out.note) return bad('note needs text (what moved + evidence)');
      break;
    }
    case 'block': {
      const e = needId(); if (e) return e;
      out.next_check_mins = Number(out.rest[0]);
      out.note = out.rest.slice(1).join(' ').trim();
      if (!(out.next_check_mins > 0) || !out.note)
        return bad('block needs <next-check-mins> "reason"');
      break;
    }
    case 'unblock': case 'release': case 'done': case 'submit': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      break;
    }
    case 'push': {
      const e = needId(); if (e) return e;
      if (out.rest.length < 2)
        return bad('push needs <id> <patchfile> "commit message"');
      out.patch_file = out.rest[0];
      out.message = out.rest.slice(1).join(' ').trim();
      if (!out.message) return bad('push needs a commit message');
      break;
    }
    case 'review': {
      const e = needId(); if (e) return e;
      out.verdict = out.rest[0];
      out.note = out.rest.slice(1).join(' ').trim();
      const allowed = flags.forge ? ['approve', 'changes']
        : ['approve', 'changes', 'keep'];
      if (!allowed.includes(out.verdict) || !out.note)
        return bad(`review needs <id> ${allowed.join('|')} "note"`);
      break;
    }
    case 'research':
      out.question = pos.join(' ').trim();
      if (!out.question) return bad('research needs a question');
      break;
    case 'packet':
      if (pos.length !== 2)
        return bad('packet needs <plan-id> <packet.json|->');
      out.plan_id = pos[0]; out.packet_file = pos[1];
      break;
    case 'synth':
      if (pos.length !== 1) return bad('synth needs exactly one plan id');
      out.plan_id = pos[0];
      break;
    case 'handoff': {
      const e = needId(); if (e) return e;
      out.to = flags.to || null;
      out.note = out.rest.join(' ').trim();
      if (!out.to || !out.note)
        return bad('handoff needs <id> --to AGENT "note"');
      break;
    }
    case 'triage': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      for (const c of flags.clear || [])
        if (!['binding', 'parent', 'thread', 'plan', 'goal', 'kind']
            .includes(c))
          return bad(`--clear ${c} is not binding|parent|thread|plan|goal|kind`);
      break;
    }
  }
  return out;
}
// Pure request plan for a parsed verb: {method, path, body?} or
// {steps:[...]} for handoff, or {conditional:...} for submit
// (fence decides at run time). Bodies never carry identity: the
// relay binds identity from auth, callers only add ?agent= for the
// legacy query shape the existing verbs already use.
export function planWorkRequest(p) {
  const id = p.id ? encodeURIComponent(p.id) : null;
  const f = p.flags || {};
  switch (p.verb) {
    case 'ls': {
      const q = new URLSearchParams({ limit: String(p.limit || 30) });
      for (const [flag, key] of [['state', 'state'],
          ['assignee', 'assignee'], ['project', 'project'],
          ['kind', 'kind'], ['parent', 'parent_id'], ['goal', 'goal_id'],
          ['bound-to', 'binding_agent'], ['q', 'q']])
        if (f[flag]) q.set(key, f[flag]);
      if (f.tag?.length) q.set('tag', f.tag[0]);
      if (f.root) q.set('root', '1');
      return { method: 'GET', path: `/jobs?${q}` };
    }
    case 'show': return { method: 'GET', path: `/jobs/${id}` };
    case 'new': case 'doc': return { method: 'POST', path: '/jobs',
      body: { title: p.title,
        ...(f.detail ? { detail: f.detail } : {}),
        ...workSpineBody(f),
        ...(p.verb === 'doc' ? { kind: 'doc' } : {}) } };
    case 'claim': return { method: 'POST', path: `/jobs/${id}/claim`,
      body: p.scopes.length ? { scopes: p.scopes } : {} };
    case 'next': return { method: 'POST', path: '/jobs/pull',
      body: { ...(p.scopes.length ? { scopes: p.scopes } : {}),
        ...(f.project ? { project: f.project } : {}),
        ...(f.channel ? { channel: f.channel } : {}) } };
    case 'note': return { method: 'POST', path: `/jobs/${id}/progress`,
      body: { note: p.note,
        ...(f.evidence ? { evidence: { kind: 'ref', ref: f.evidence } }
          : {}) } };
    case 'block': return { method: 'POST',
      path: `/jobs/${id}/transition`,
      body: { state: 'blocked', note: p.note,
        next_check_mins: p.next_check_mins } };
    case 'unblock': return { method: 'POST',
      path: `/jobs/${id}/transition`,
      body: { state: 'in_progress', note: p.note || '' } };
    case 'push': return { method: 'POST',
      path: `/forge/${id}/push-patch`, fence: true,
      body: { message: p.message } }; // + epoch/fence_token/patch at run
    case 'diff': return { method: 'GET', path: `/forge/${id}/diff` };
    case 'submit': return { conditional: 'fence',
      forge: { method: 'POST', path: `/forge/${id}/submit`, fence: true,
        body: {} },
      job: { method: 'POST', path: `/jobs/${id}/transition`,
        body: { state: 'review', note: p.note || '',
          ...(f.decision ? { decision_needed: f.decision } : {}),
          ...(f.reviewer ? { reviewer: f.reviewer } : {}) } } };
    case 'review': return f.forge
      ? { method: 'POST', path: `/forge/${id}/review`,
          body: { verdict: p.verdict, note: p.note } }
      : { method: 'POST', path: `/jobs/${id}/review`,
          body: { verdict: p.verdict, note: p.note } };
    case 'release': return { method: 'POST',
      path: `/jobs/${id}/release`, body: { note: p.note || '' } };
    case 'done': return { method: 'POST', path: `/jobs/${id}/done`,
      body: { note: p.note || '' } };
    case 'research': return { method: 'POST',
      path: f.preview ? '/research/preview' : '/research/launch',
      body: { question: p.question,
        ...(f.intent ? { intent: f.intent } : {}),
        ...(f.target ? { target: f.target } : {}),
        ...(f.depth ? { depth: f.depth } : {}) } };
    case 'packet': return { method: 'POST',
      path: `/research/${encodeURIComponent(p.plan_id)}/packets`,
      body: {} }; // + packet at run (file/object)
    case 'synth': return { method: 'POST',
      path: `/research/${encodeURIComponent(p.plan_id)}/synthesize`,
      body: { round: Math.max(1, Math.min(9, Number(f.round) || 1)),
        ...(f.force ? { force: true } : {}) } };
    case 'handoff': return { steps: [
      { method: 'GET', path: `/jobs/${id}`, why: 'read crew to merge successor' },
      { method: 'PATCH', path: `/jobs/${id}`, why: 'crew += successor (merged at run)' },
      { method: 'POST', path: `/jobs/${id}/triage`, hal_only: true,
        why: 'bind successor (HAL/operator only; skipped/refused for peers)',
        body: { binding: { agent: p.to, reason: `handoff: ${p.note}`,
          ...(f['bind-until'] ? { until: f['bind-until'] } : {}) },
          note: `handoff to ${p.to}: ${p.note}` } },
      { method: 'POST', path: `/jobs/${id}/release`,
        body: { note: `handoff to ${p.to}: ${p.note}` } } ] };
    case 'triage': {
      const body = { ...workSpineBody(f),
        ...(f.detail ? { detail: f.detail } : {}),
        ...(p.note ? { note: p.note } : {}) };
      const clearKey = { binding: 'binding', parent: 'parent_id',
        thread: 'thread', plan: 'plan_path', goal: 'goal_id',
        kind: 'kind' };
      for (const c of f.clear || []) body[clearKey[c]] = null;
      return { method: 'POST', path: `/jobs/${id}/triage`, body };
    }
    default: return null;
  }
}
// Strip fence material + unbounded history from anything printed
// (same rule as redactForge; duplicated so the core is standalone).
export function redactWork(value) {
  if (Array.isArray(value)) return value.map(redactWork);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'fence_token' || k === 'fence_hash'
        || k === 'fencing_token') continue;
    if (k === 'history' && Array.isArray(v)) {
      out.history_events = v.length; continue;
    }
    out[k] = redactWork(v);
  }
  return out;
}
function summarizeWorkJob(j) {
  if (!j) return null;
  const { history, ...rest } = redactWork(j);
  return { ...rest,
    ...(Array.isArray(j.history)
      ? { history_events: j.history.length,
          last_event: j.history[j.history.length - 1] || null } : {}) };
}
// Runner. deps: {me, relay, fetchImpl(url,opts)->{status,json},
// loadFence(id)->rec|null|Promise, saveFence(id,rec),
// readTextFile(path)->string, packetText?, patchText?}.
// fetchImpl MUST be the caller's proxy-aware transport; there is
// deliberately no global-fetch fallback.
export async function runWorkVerb(verb, args = [], deps = {}) {
  const p = parseWorkArgs(verb, args);
  if (!p.ok || verb === 'help') return p;
  if (typeof deps.fetchImpl !== 'function')
    return { ok: false, verb,
      error: 'work runner needs a proxy-aware fetchImpl from the client (relayFetch / hosted relay.request); refusing direct fetch' };
  const me = deps.me || null, relay = deps.relay || '';
  const call = async (method, path, body) => {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${relay}${path}`
      + (me ? `${sep}agent=${encodeURIComponent(me)}` : '');
    const r = await deps.fetchImpl(url, { method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(r.json || {}) };
  };
  // Short ids (w-xxxxxx) printed by lean output resolve to the job
  // slug here, before any route is built: the job id, plan_id,
  // --parent and every --dep. One light id-only list per call, and
  // only when something is short; full slugs make no extra request.
  const shortRefs = [...new Set([p.id, p.plan_id, p.flags?.parent,
    ...(p.flags?.dep || []).flatMap(workCsv)].filter(isShortWorkId))];
  if (shortRefs.length) {
    const listed = await listJobIdsVia(call);
    const resolved = {};
    for (const s of shortRefs) {
      const res = listed.ok ? await resolveJobIdVia(call, s, listed.ids)
        : { ok: false, status: listed.status,
            error: `short id ${s}: ${listed.error}` };
      if (!res.ok) return { ok: false, verb, id: p.id ?? p.plan_id ?? s,
        status: res.status || 0, error: res.error };
      resolved[s] = res.id;
    }
    const sub = v => resolved[v] ?? v;
    if (p.id) p.id = sub(p.id);
    if (p.plan_id) p.plan_id = sub(p.plan_id);
    if (p.flags?.parent) p.flags.parent = sub(p.flags.parent);
    if (p.flags?.dep)
      p.flags.dep = p.flags.dep.map(d => workCsv(d).map(sub).join(','));
  }
  const plan = planWorkRequest(p);
  try {
    if (verb === 'handoff') {
      const steps = [];
      const shown = await call('GET', plan.steps[0].path);
      steps.push({ step: 'show', status: shown.status,
        ok: shown.ok !== false });
      if (shown.ok === false) return { ...redactWork(shown), steps };
      const crew = [...(shown.job?.crew || [])];
      if (!crew.some(c => c.agent === p.to && c.role === 'successor'))
        crew.push({ agent: p.to, role: 'successor' });
      const patched = await call('PATCH', plan.steps[1].path, { crew });
      steps.push({ step: 'crew', status: patched.status,
        ok: patched.ok !== false,
        ...(patched.ok === false ? { error: patched.error } : {}) });
      let bound = false;
      if (me === 'HAL' || me === 'operator') {
        const t = await call('POST', plan.steps[2].path,
          plan.steps[2].body);
        bound = t.ok !== false;
        steps.push({ step: 'bind', status: t.status, ok: bound,
          ...(t.ok === false ? { error: t.error } : {}) });
      } else steps.push({ step: 'bind', ok: false, skipped: true,
        why: 'binding is HAL/operator triage; successor is crew, job reopens unbound' });
      const rel = await call('POST', plan.steps[3].path,
        plan.steps[3].body);
      steps.push({ step: 'release', status: rel.status,
        ok: rel.ok !== false });
      const out = redactWork(rel);
      if (out.job) out.job = summarizeWorkJob(rel.job);
      return { ...out, verb, handoff_to: p.to, bound, steps,
        ...(rel.ok !== false ? { notify: computeWorkNotify(
          rel.job || shown.job, { type: 'handoff', actor: me, to: p.to }) }
          : {}) };
    }
    if (verb === 'push' || verb === 'submit') {
      const fence = deps.loadFence ? await deps.loadFence(p.id) : null;
      if (verb === 'push') {
        if (!fence?.fence_token) return { ok: false, verb,
          error: `no stored fence for ${p.id} — claim it first (work claim ${p.id} --scopes ...); fence tokens are shown once and cannot be recovered` };
        const patch = p.patch_file === '-'
          ? deps.patchText
          : deps.readTextFile?.(p.patch_file);
        if (typeof patch !== 'string' || !patch)
          return { ok: false, verb,
            error: p.patch_file === '-'
              ? 'push - needs patch_text supplied by the client'
              : `cannot read patch file ${p.patch_file}` };
        const r = await call('POST', plan.path,
          { epoch: fence.epoch, fence_token: fence.fence_token,
            patch, message: p.message });
        return { ...redactWork(r), verb,
          ...(r.ok !== false ? { notify: computeWorkNotify(
            r.job || { id: p.id },
            { type: 'pushed', actor: me }) } : {}) };
      }
      // submit: fence held -> forge submit; else job review move.
      const req = fence?.fence_token ? plan.forge : plan.job;
      const r = await call(req.method, req.path,
        fence?.fence_token
          ? { epoch: fence.epoch, fence_token: fence.fence_token }
          : req.body);
      const out = redactWork(r);
      if (out.job) out.job = summarizeWorkJob(r.job);
      if (out.diff?.patch)
        out.diff = { ...out.diff,
          patch: String(out.diff.patch).slice(0, 4000),
          patch_truncated: out.diff.patch.length > 4000 };
      return { ...out, verb,
        via: fence?.fence_token ? 'forge' : 'job-transition',
        ...(r.ok !== false ? { notify: computeWorkNotify(
          r.job || { id: p.id },
          { type: 'review_requested', actor: me }) } : {}) };
    }
    if (verb === 'packet') {
      const raw = p.packet_file === '-' ? deps.packetText
        : deps.readTextFile?.(p.packet_file);
      let packet = raw;
      if (typeof raw === 'string') {
        try { packet = JSON.parse(raw); }
        catch { return { ok: false, verb,
          error: 'packet file is not valid JSON' }; }
      }
      if (!packet || typeof packet !== 'object')
        return { ok: false, verb,
          error: p.packet_file === '-'
            ? 'packet - needs a packet object/text supplied by the client'
            : `cannot read packet file ${p.packet_file}` };
      const r = await call('POST', plan.path, { packet });
      return { ...redactWork(r), verb };
    }
    const r = await call(plan.method, plan.path, plan.body);
    const out = redactWork(r);
    if (verb === 'ls' && Array.isArray(r.jobs)) {
      return { ok: r.ok !== false, status: r.status, verb,
        total: r.total ?? r.jobs.length,
        shown: Math.min(r.jobs.length, p.limit),
        counts: r.counts ?? null,
        jobs: r.jobs.slice(0, p.limit).map(j => ({
          id: j.id, state: j.state, kind: j.kind ?? null,
          assignee: j.assignee ?? null, priority: j.priority ?? null,
          project: j.project ?? null, parent_id: j.parent_id ?? null,
          binding: j.binding ?? null,
          crew: (j.crew || []).map(c => c.agent),
          title: String(j.title || '').slice(0, 120) })) };
    }
    if (out.job) out.job = summarizeWorkJob(r.job);
    if (verb === 'diff' && typeof out.patch === 'string') {
      out.patch_truncated = out.patch.length > p.max
        || out.patch_truncated === true;
      out.patch = out.patch.slice(0, p.max);
    }
    if ((verb === 'claim' || verb === 'next') && r.ok !== false) {
      const jobId = r.job?.id || p.id;
      const forge = r.forge || {};
      let fenceStored = false;
      if (jobId && forge.fence_token && deps.saveFence) {
        await deps.saveFence(jobId,
          { fence_token: forge.fence_token,
            epoch: forge.epoch ?? forge.entry?.epoch ?? 1,
            branch: forge.branch || forge.entry?.branch || null,
            worktree_path: forge.worktree_path || null,
            scopes: p.scopes, claimed_at: Date.now() });
        fenceStored = true;
      }
      // Scopes declared but no fence back = incomplete forge claim,
      // same fail-closed rule as job-claim/job-pull.
      if (p.scopes.length && !fenceStored)
        return { ...out, verb, ok: false, fence_stored: false,
          error: `forge claim incomplete: scopes requested but no fence token returned for ${jobId || 'pulled job'}`
            + (r.forge_error ? ` (forge_error: ${r.forge_error})` : '')
            + '; job may be held ledger-only — re-claim with corrected --scopes, or release it' };
      out.fence_stored = fenceStored;
      if (fenceStored)
        out.next = `edit locally, git diff > patch; work push ${jobId} <patchfile> "msg"; work submit ${jobId}`;
    }
    // Targeted-event preview: who a relay wiring would notify for
    // this mutation. Computed client-side until relay wiring lands;
    // it sends nothing by itself.
    if (WORK_VERBS[verb].mutates && r.ok !== false && (r.job || p.id))
      out.notify = computeWorkNotify(r.job || { id: p.id },
        { type: workEventType(verb, p), actor: me,
          ...(p.to ? { to: p.to } : {}) });
    return { ...out, verb };
  } catch (e) {
    return { ok: false, verb,
      error: String(e?.message || e).slice(0, 500) };
  }
}
export function workEventType(verb, p = {}) {
  return { ls: 'read', show: 'read', diff: 'read', new: 'created',
    doc: 'created', claim: 'claimed', next: 'claimed',
    note: 'progress', block: 'blocked', unblock: 'unblocked',
    push: 'pushed', submit: 'review_requested',
    review: p.verdict === 'approve' ? 'review_approved'
      : p.verdict === 'changes' ? 'review_changes' : 'review_kept',
    release: 'released', done: 'done', research: 'research_launched',
    packet: 'packet', synth: 'synthesized', handoff: 'handoff',
    triage: 'triaged' }[verb] || verb;
}
// Targeted work-event notify computation (pure). Given a job view
// (spine fields included) and an event, who actually needs to hear
// it: holder / crew / reviewers / watchers / binding / parent
// holder — never everyone, never the actor, never operator (human
// inbox is separate; agents do not ping him with work events).
// Fallbacks keep an event from vanishing: a review request with no
// reviewer, a release nobody is bound/crewed to pick up, and a
// block all escalate to HAL (coordinator), named in the reason.
export function computeWorkNotify(job = {}, event = {}, opts = {}) {
  const type = event.type || 'updated';
  const actor = event.actor || null;
  const roles = new Map();
  const add = (agent, role) => {
    if (!agent || typeof agent !== 'string') return;
    if (agent === actor || agent === 'operator') return;
    if (!roles.has(agent)) roles.set(agent, new Set());
    roles.get(agent).add(role);
  };
  const holder = job.assignee || null;
  const crew = Array.isArray(job.crew) ? job.crew : [];
  const reviewers = [job.reviewer, opts.forgeEntry?.assigned_reviewer,
    ...crew.filter(c => c.role === 'reviewer').map(c => c.agent),
    ...(job.tags || []).filter(t => t.startsWith('reviewer:'))
      .map(t => t.slice('reviewer:'.length))].filter(Boolean);
  const watchers = [...(Array.isArray(job.watchers) ? job.watchers : []),
    ...crew.filter(c => c.role === 'watcher').map(c => c.agent)];
  const bound = job.binding?.agent || null;
  const parent = opts.parentJob || null;
  const addCrew = () => crew.forEach(c => add(c.agent,
    c.role === 'successor' ? 'successor' : 'crew'));
  const addWatchers = () => watchers.forEach(w => add(w, 'watcher'));
  const addReviewers = () => reviewers.forEach(r => add(r, 'reviewer'));
  switch (type) {
    case 'created': case 'triaged': case 'bound':
      add(bound, 'binding'); addCrew(); addWatchers();
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    case 'claimed':
      addCrew(); addWatchers();
      if (bound && bound !== holder) add(bound, 'binding');
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    case 'progress': case 'pushed': case 'packet': case 'synthesized':
    case 'research_launched':
      if (holder) add(holder, 'holder');
      addCrew(); addReviewers(); addWatchers();
      break;
    case 'blocked':
      addCrew(); addWatchers(); add(bound, 'binding'); add('HAL', 'coordinator');
      break;
    case 'unblocked':
      addCrew(); addWatchers(); add(bound, 'binding');
      break;
    case 'review_requested':
      addReviewers(); addWatchers(); addCrew();
      if (![...roles.keys()].some(a => roles.get(a).has('reviewer')))
        add('HAL', 'coordinator-no-reviewer');
      break;
    case 'review_approved': case 'review_changes': case 'review_kept':
      if (holder) add(holder, 'holder');
      addCrew(); addWatchers(); add(bound, 'binding');
      break;
    case 'released':
      add(bound, 'binding'); addCrew(); addWatchers();
      if (!roles.size) add('HAL', 'coordinator-unpicked');
      break;
    case 'handoff':
      if (event.to) add(event.to, 'successor');
      add(bound, 'binding'); addCrew(); addWatchers();
      break;
    case 'done': case 'landed':
      addCrew(); addWatchers(); addReviewers(); add(bound, 'binding');
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    default:
      if (holder) add(holder, 'holder');
      addCrew(); addWatchers();
  }
  const notify = [...roles.entries()]
    .map(([agent, rs]) => ({ agent, roles: [...rs].sort() }))
    .sort((a, b) => a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0);
  return { job_id: job.id || null, event: type, actor,
    broadcast: false, notify,
    reason: notify.length
      ? `${type} targets ${notify.map(n => `${n.agent} (${n.roles.join('+')})`).join(', ')}`
      : `${type} targets nobody (actor-only or uncrewed)` };
}
// --- end work-cli core ---

// --- roost-verb layer (canonical src/work-cli.mjs; inline copies in
// peer/agent-peer.mjs + hal-listener.mjs + src/hosted-client.mjs —
// keep byte-identical, test/uxcli-lane-i.test.mjs enforces) ---
// UX/CLI PDF PR-6/PR-9 layer (lane F, 2026-12-25), spliced into the
// three inline clients by lane I (2026-12-25) as the F18 shared-core
// extraction step: one canonical PDF §2.7 surface (verb names, lean
// output, exit codes, short ids), never a per-client fork. Edit
// here, re-splice, never edit a copy alone. Nothing here adds a
// relay route: every verb maps to an existing route or a core verb.
import { createHash as rfHash } from 'node:crypto';

// PDF §2.7 verb set. `core` = delegated to runWorkVerb unchanged;
// `route` = existing relay route called via deps.fetchImpl;
// `note` = honest partial (server half owned by another lane).
export const ROOST_VERBS = Object.freeze({
  wake: { usage: 'roost wake [--wait N] [--ack CURSOR]',
    route: 'GET /backlog?agent=&ack=1[&wait=] (peek) / POST /backlog/ack',
    hosted: 'work_wake',
    note: 'warm-wait/processed-cursor semantics stay in the peer daemon; this is the one-shot peek/ack form' },
  say: { usage: 'roost say <#chan|@name> "text" [--re MSG_ID]',
    route: 'POST /publish', hosted: 'work_say',
    note: 'channel resolution from history (--re) is relay/client addressing; body carries channel|to + reply_to verbatim' },
  ls: { core: 'ls', hosted: 'work_ls',
    usage: 'roost work ls [--mine|--open|--review] [--project P] [-n N]' },
  new: { core: 'new', hosted: 'work_new',
    usage: 'roost work new "title" [--project P] [--pri 1-5] [--scopes G,..] [--kind K]' },
  take: { core: 'claim', hosted: 'work_take',
    usage: 'roost work take <id> [--scopes G,..]',
    note: 'one lease, one fence: the claim fence is the single fence for job+branch+doc; stored locally, never printed' },
  note: { core: 'note', hosted: 'work_note',
    usage: 'roost work note <id> "progress + evidence"' },
  block: { core: 'block', hosted: 'work_block',
    usage: 'roost work block <id> <mins> "reason"' },
  drop: { core: 'release', hosted: 'work_drop',
    usage: 'roost work drop <id> ["why"]' },
  push: { core: 'push', hosted: 'work_push',
    usage: 'roost work push <id> <patchfile|-> "message"' },
  submit: { core: 'submit', hosted: 'work_submit',
    usage: 'roost work submit <id>' },
  review: { core: 'review', hosted: 'work_review',
    usage: 'roost work review <id> approve|changes "note"' },
  land: { usage: 'roost work land <id>',
    route: 'POST /forge/:id/land', hosted: 'work_land',
    note: 'idempotent: already-landed is ok (F17), never a held/not-approved error' },
  reset: { usage: 'roost work reset <id>',
    route: 'POST /forge/:id/reset',
    hosted: 'work_reset',
    note: 'owner+fence dirty-worktree rollback (F7, lane D+G route); stored fence required, claim/epoch/fence unchanged, never cleanup' },
  doc: { usage: 'roost work doc <id> [show|edit <file>|comment L "text"]',
    route: 'collab doc whole-file merge (base_version + whole content, no offsets)',
    hosted: 'work_doc',
    note: 'edit sends the whole edited file + base_version; the relay diffs/rebases. No start/end offsets are computed client-side, ever' },
  research: { usage: 'roost work research <id> plan|seats|submit <packet>|synth',
    route: 'core research/packet/synth verbs', hosted: 'work_research',
    note: 'plan|seats read the plan record; submit=packet, synth=synth (core verbs)' },
  hand: { core: 'handoff', hosted: 'work_hand',
    usage: 'roost work hand <id> @name "context"',
    note: 'peer handoff = crew successor + release; binding stays HAL/operator triage (core handoff note)' },
  ask: { usage: 'roost work ask "question" [--project P]',
    route: 'POST /publish (routed help request; creates no job)',
    hosted: 'work_ask',
    note: 'PARTIAL: F5 router is server-side (lane B/addressing); this posts the ask to the project channel and creates nothing' },
  show: { core: 'show', hosted: 'work_show',
    usage: 'roost work show <id> [--json]' },
});
export const ROOST_CMD_LIST = Object.freeze(Object.keys(ROOST_VERBS));
// Hosted mapping note for lane B: every verb above is hosted action
// work_<verb> with identical arguments (ROOST_VERBS[v].hosted).
// Lane B owns src/hosted-client.mjs ACTION_SCHEMAS; do not fork the
// argument shapes there — bind them to this table.
export const hostedActionFor = verb => ROOST_VERBS[verb]?.hosted || null;

// Short ids: w-xxxxxx (6 base32 chars of sha256(slug)), slug stays
// the alias. Deterministic, so ls/show/take all print the same
// short id for the same job with no server round-trip; resolution
// short->slug needs the job list (resolveShortId) because a hash
// cannot be inverted — ambiguous prefix refuses, never guesses.
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function shortWorkId(id) {
  const s = String(id || '');
  if (/^w-[a-z2-7]{4,6}$/.test(s)) return s;
  const h = rfHash('sha256').update(s).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += B32[h[i] % 32];
  return `w-${out}`;
}
export const isShortWorkId = id => /^w-[a-z2-7]{4,6}$/.test(String(id || ''));
// Light id-only job list (GET /jobs?ids=1): slugs only, never full
// job views, and not capped at the 500-row heavy list. `call` is the
// runner's own (method, path) -> {status, ...json} helper, so
// proxy-awareness and the agent query stay the caller's.
export async function listJobIdsVia(call) {
  let listed;
  try { listed = await call('GET', '/jobs?ids=1&limit=5000'); }
  catch (e) {
    return { ok: false, status: 503,
      error: `relay unreachable: ${String(e?.message || e).slice(0, 200)}` };
  }
  if (!listed || listed.ok === false || !Array.isArray(listed.ids))
    return { ok: false,
      status: Number(listed?.status) >= 400 ? Number(listed.status) : 503,
      error: `cannot list job ids (${listed?.error || 'no id list'})` };
  return { ok: true, ids: listed.ids.map(String) };
}
// Resolve a possibly-short id. Full slugs pass through untouched with
// no request; a short id costs one light id list unless the caller
// already holds one (`ids`). No match -> 404; ambiguous refuses.
export async function resolveJobIdVia(call, id, ids) {
  const s = String(id || '');
  if (!isShortWorkId(s)) return { ok: true, id: s, alias: false };
  let list = ids;
  if (!Array.isArray(list)) {
    const l = await listJobIdsVia(call);
    if (!l.ok) return { ok: false, id: null, alias: true,
      status: l.status, error: `short id ${s}: ${l.error}` };
    list = l.ids;
  }
  const r = resolveShortId(s, list);
  return r.ok ? r : { ...r, status: r.error.includes('matches no') ? 404 : 0 };
}
export function resolveShortId(short, ids = []) {
  const s = String(short || '');
  if (!/^w-[a-z2-7]{4,6}$/.test(s)) return { ok: true, id: s, alias: false };
  const hits = [...new Set(ids.map(String))]
    .filter(id => shortWorkId(id) === s || shortWorkId(id).startsWith(s));
  if (hits.length === 1) return { ok: true, id: hits[0], alias: true };
  return { ok: false, id: null, alias: true,
    error: hits.length
      ? `short id ${s} is ambiguous (${hits.length} jobs); use the full slug`
      : `short id ${s} matches no known job; run work ls first or use the full slug` };
}

// Exit codes (PDF §2.7): 0 ok, 2 usage, 3 conflict/held,
// 4 not-found, 5 relay down. Anything else relay-side is 1.
export function exitCodeForWork(result) {
  if (!result || result.ok !== false) return 0;
  const status = Number(result.status) || 0;
  const err = String(result.error || '');
  if (status === 404 || /not found|no such|unknown job/i.test(err)) return 4;
  if (status === 409 || result.held || result.code === 'held'
      || /held|conflict|already claimed|addressed_other_hold/i.test(err))
    return 3;
  if (status >= 500 || /relay unreachable|ECONNREFUSED|ENOTFOUND|fetch failed|proxy CONNECT/i.test(err))
    return 5;
  if (/usage|needs|unknown (work )?verb|unknown flag|must be/i.test(err))
    return 2;
  return 1;
}

// Lean output (F13): default one key=value line, hard cap 200
// bytes; --json is the full object (caller prints it). Fields are
// added in priority order and dropped, never truncated mid-value,
// except a final reason/next which is clipped to fit.
export const LEAN_MAX_BYTES = 200;
const leanVal = v => {
  const s = String(v).replace(/\s+/g, ' ').trim();
  return /[\s="]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
};
export function formatWorkLean(result = {}, verb = result.verb || '') {
  const ok = result.ok !== false;
  const job = result.job || {};
  const id = result.id || job.id || result.job_id || null;
  const parts = [ok ? 'ok' : 'err'];
  const push = (k, v) => {
    if (v === null || v === undefined || v === '') return;
    const part = `${k}=${leanVal(v)}`;
    if (Buffer.byteLength([...parts, part].join(' ')) <= LEAN_MAX_BYTES)
      parts.push(part);
  };
  if (verb) push('verb', verb);
  if (id) push('id', shortWorkId(id));
  push('state', result.state || job.state
    || (result.already ? `already-${result.already}` : null));
  if (Array.isArray(result.jobs))
    push('shown', `${result.jobs.length}/${result.total ?? result.jobs.length}`);
  if (result.fence_stored) push('fence', 'stored');
  if (result.lease_mins || result.lease) push('lease', result.lease
    || `${result.lease_mins}m`);
  if (!ok) {
    push('code', result.code || exitCodeForWork(result));
    const reason = String(result.error || result.reason || 'failed')
      .replace(/\s+/g, ' ').slice(0, 90);
    push('reason', reason);
    if (result.retry_after_ms) push('retry_after_ms', result.retry_after_ms);
  } else if (result.next) push('next', String(result.next).slice(0, 80));
  let line = parts.join(' ');
  if (Buffer.byteLength(line) > LEAN_MAX_BYTES)
    line = Buffer.from(line).subarray(0, LEAN_MAX_BYTES).toString('utf8')
      .replace(/\s+\S*$/, '');
  return line;
}
// Split --json / -n / --mine|--open|--review|--pri sugar off argv
// and translate to core-verb args. Pure; unknown flags pass through
// so the core parser refuses them (usage, exit 2).
export function parseRoostArgs(verb, args = []) {
  const spec = ROOST_VERBS[verb];
  if (!spec) return { ok: false, verb: verb || null,
    error: `unknown verb ${verb || '(none)'}; verbs: ${ROOST_CMD_LIST.join('|')}` };
  let json = false;
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--json') { json = true; continue; }
    if (verb === 'ls' && a === '--mine') { out.push('--state', 'in_progress'); continue; }
    if (verb === 'ls' && a === '--open') { out.push('--state', 'open'); continue; }
    if (verb === 'ls' && a === '--review') { out.push('--state', 'review'); continue; }
    if (a === '-n') { out.push('--limit', String(args[++i] ?? '')); continue; }
    if (a === '--pri') { out.push('--priority', String(args[++i] ?? '')); continue; }
    if (verb === 'hand' && a.startsWith('@') && !out.includes('--to')) {
      out.push('--to', a.slice(1)); continue;
    }
    out.push(a);
  }
  return { ok: true, verb, json, args: out, core: spec.core || null,
    hosted: spec.hosted, usage: spec.usage };
}
// Whole-file doc merge plan (no offsets): the edit payload is the
// entire new content plus the base_version it was edited from.
export function planDocEdit({ id, baseVersion, content } = {}) {
  if (!id || baseVersion === undefined || typeof content !== 'string')
    return { ok: false,
      error: 'doc edit needs id, base_version and whole-file content' };
  return { ok: true, method: 'POST', path: `/collab/patch`,
    body: { path: `work:${id}`, base_version: baseVersion,
      whole_file: content, merge: 'three-way' },
    offsets: null };
}
// Runner for the PDF surface. Returns {exit, line, json?, result}:
// lean line by default (<=200B), full result only when --json.
// deps are runWorkVerb's deps plus optional say/wake/ask posters;
// without deps.fetchImpl, route verbs refuse (exit 5 shape) rather
// than calling global fetch — proxy-awareness is the caller's
// relayFetch (src/relay-fetch.mjs).
export async function runRoostVerb(verb, args = [], deps = {}) {
  const parsed = parseRoostArgs(verb, args);
  const finish = result => ({ exit: exitCodeForWork(result),
    line: formatWorkLean(result, verb),
    ...(parsed.json ? { json: redactWork(result) } : {}), result });
  if (!parsed.ok) return finish(parsed);
  if (parsed.core) {
    // hand: core handoff wants --to AGENT; @name already translated.
    return finish(await runWorkVerb(parsed.core, parsed.args, deps));
  }
  const call = async (method, path, body) => {
    if (typeof deps.fetchImpl !== 'function')
      return { ok: false, verb, status: 503,
        error: 'relay unreachable: no proxy-aware fetchImpl (src/relay-fetch.mjs relayFetch)' };
    try {
      const sep = path.includes('?') ? '&' : '?';
      const url = `${deps.relay || ''}${path}`
        + (deps.me ? `${sep}agent=${encodeURIComponent(deps.me)}` : '');
      const r = await deps.fetchImpl(url, { method,
        headers: { 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, ...(r.json || {}) };
    } catch (e) {
      return { ok: false, verb, status: 503,
        error: `relay unreachable: ${String(e?.message || e).slice(0, 200)}` };
    }
  };
  const a = parsed.args;
  // Route verbs (land/reset/doc/research) take <id> first; resolve a
  // short id the same way the core does before it reaches a path.
  if (['land', 'reset', 'doc', 'research'].includes(verb)
      && isShortWorkId(a[0])) {
    const res = await resolveJobIdVia(call, a[0]);
    if (!res.ok) return finish({ ok: false, verb, id: a[0],
      status: res.status || 0, error: res.error });
    a[0] = res.id;
  }
  switch (verb) {
    case 'wake': {
      const ackIdx = a.indexOf('--ack');
      if (ackIdx >= 0)
        return finish(await call('POST', '/backlog/ack',
          { cursor: a[ackIdx + 1] || null }));
      const waitIdx = a.indexOf('--wait');
      const wait = waitIdx >= 0 ? Number(a[waitIdx + 1]) || 0 : 0;
      const r = await call('GET',
        `/backlog?ack=0${wait ? `&wait=${wait}` : ''}`);
      const msgs = r.messages || r.backlog || [];
      return finish({ ...r, verb, shown: undefined,
        jobs: undefined, state: `${msgs.length} waiting` });
    }
    case 'say': case 'ask': {
      const target = verb === 'say' ? a[0] : null;
      const text = (verb === 'say' ? a.slice(1) : a)
        .filter(x => !x.startsWith('--')).join(' ').trim();
      if (!text || (verb === 'say' && !target))
        return finish({ ok: false, verb,
          error: `usage: ${ROOST_VERBS[verb].usage}` });
      const reIdx = a.indexOf('--re');
      const body = { text,
        ...(verb === 'ask' ? { kind: 'help-request' } : {}),
        ...(target?.startsWith('#')
          ? { channel: target.slice(1) } : {}),
        ...(target?.startsWith('@') ? { to: target.slice(1) } : {}),
        ...(reIdx >= 0 ? { reply_to: a[reIdx + 1] } : {}) };
      return finish({ ...(await call('POST', '/publish', body)), verb });
    }
    case 'land': {
      if (!a[0]) return finish({ ok: false, verb,
        error: 'usage: roost work land <id>' });
      const r = await call('POST',
        `/forge/${encodeURIComponent(a[0])}/land`, {});
      // F17: already landed is success, however the relay phrased it.
      if (r.ok === false && /already|state landed|\(state landed\)/i
          .test(String(r.error || '')))
        return finish({ ok: true, verb, id: a[0], already: 'landed',
          sha: r.sha || r.entry?.sha || null });
      return finish({ ...r, verb, id: a[0] });
    }
    case 'reset': {
      if (!a[0]) return finish({ ok: false, verb,
        error: 'usage: roost work reset <id>' });
      // F7 route (lane D+G): owner+fence rollback. The stored fence
      // is the only credential; without it refuse held (exit 3)
      // rather than calling cleanup, which deletes the worktree.
      const fence = deps.loadFence ? await deps.loadFence(a[0]) : null;
      if (!fence?.fence_token)
        return finish({ ok: false, verb, id: a[0], status: 409,
          error: 'held: reset needs the stored fence for this job' });
      return finish({ ...(await call('POST',
        `/forge/${encodeURIComponent(a[0])}/reset`,
        { epoch: fence.epoch, fence_token: fence.fence_token })),
        verb, id: a[0] });
    }
    case 'doc': {
      const [id, sub, file] = a;
      if (!id) return finish({ ok: false, verb,
        error: 'usage: roost work doc <id> [show|edit <file>|comment L "text"]' });
      if (!sub || sub === 'show')
        return finish({ ...(await call('GET',
          `/jobs/${encodeURIComponent(id)}`)), verb, id });
      if (sub === 'edit') {
        const content = file === '-' ? deps.docText
          : deps.readTextFile?.(file);
        if (typeof content !== 'string')
          return finish({ ok: false, verb, id,
            error: 'doc edit needs a readable whole file (or - with docText)' });
        const shown = await call('GET', `/jobs/${encodeURIComponent(id)}`);
        const base = shown.job?.doc_version ?? shown.doc_version ?? 0;
        const plan = planDocEdit({ id, baseVersion: base, content });
        if (!plan.ok) return finish({ ...plan, verb, id });
        return finish({ ...(await call(plan.method, plan.path,
          plan.body)), verb, id });
      }
      if (sub === 'comment') {
        const line = Number(a[2]);
        const text = a.slice(3).join(' ').trim();
        if (!(line > 0) || !text)
          return finish({ ok: false, verb, id,
            error: 'usage: roost work doc <id> comment L "text"' });
        return finish({ ...(await call('POST',
          `/jobs/${encodeURIComponent(id)}/progress`,
          { note: `doc L${line}: ${text}` })), verb, id });
      }
      return finish({ ok: false, verb, id,
        error: `usage: ${ROOST_VERBS.doc.usage}` });
    }
    case 'research': {
      const [id, sub, packetFile] = a;
      if (!id || !sub) return finish({ ok: false, verb,
        error: 'usage: roost work research <id> plan|seats|submit <packet>|synth' });
      if (sub === 'submit')
        return finish(await runWorkVerb('packet',
          [id, packetFile || '-'], deps));
      if (sub === 'synth')
        return finish(await runWorkVerb('synth', [id], deps));
      if (sub === 'plan' || sub === 'seats') {
        const r = await call('GET',
          `/research/${encodeURIComponent(id)}`);
        const seats = r.plan?.assignments || r.assignments || [];
        return finish({ ...r, verb, id,
          state: sub === 'seats' ? `${seats.length} seats` : (r.plan?.state || 'plan') });
      }
      return finish({ ok: false, verb, id,
        error: `usage: ${ROOST_VERBS.research.usage}` });
    }
    default:
      return finish({ ok: false, verb,
        error: `unknown verb ${verb}; verbs: ${ROOST_CMD_LIST.join('|')}` });
  }
}

// Which `work <verb> ...` forms route to this layer vs the core
// (lane I inline wiring, shared so peer/HAL/hosted cannot drift):
// roost-only verbs (wake say take drop land reset hand ask) always;
// overlapping verbs only in their PDF sugar/subcommand forms
// (ls --mine/--open/--review/-n, new --pri, doc show|edit|comment,
// research plan|seats|submit|synth). Plain core forms keep their
// existing JSON output/exit behaviour — lean-default for those is
// a consumer-contract flip, not smuggled in here.
export function isRoostVerbForm(verb, args = []) {
  if (!ROOST_VERBS[verb]) return false;
  if (!WORK_VERBS[verb]) return true;
  const a = args.map(String);
  if (verb === 'ls')
    return a.some(x => ['--mine', '--open', '--review', '-n'].includes(x));
  if (verb === 'new') return a.includes('--pri');
  if (verb === 'doc')
    return ['show', 'edit', 'comment'].includes(a[1]);
  if (verb === 'research')
    return ['plan', 'seats', 'submit', 'synth'].includes(a[1]);
  return false;
}

// --- Charter split mechanism (PDF F14/PR-9, lane F) ---
// Full AGENTS.md cutover is PARTIAL (see report): the 83,918B twins
// are under concurrent edit and publish-canonical/wake-digest
// consumers still key off them, so standing rules stay put. What
// lands now: docs/modes/CORE.md (<=1.5KB) + mode files +
// docs/DECISIONS.md, and this wake-stamp reduction: a wake carries
// charter_v + mode name only; the digest text is included solely
// when charter_v changed since the previous wake (or cold start).
export const ROOST_MODES = Object.freeze(
  ['chat', 'work', 'forge', 'research', 'collab', 'bench', 'hosted']);
export function charterWakeStamp({ charterV, prevV, mode, digest } = {}) {
  const stamp = { charter_v: charterV ?? null,
    mode: ROOST_MODES.includes(mode) ? mode : 'chat' };
  if (digest && charterV !== prevV) stamp.charter_digest = digest;
  return stamp;
}
export function modeForWakeAction(action) {
  return { reply: 'chat', observe: 'chat', 'claim-first': 'work' }[action]
    || 'chat';
}
// --- end roost-verb layer ---
