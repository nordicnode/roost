// Local relay fallback: in-process stand-in for the Cloudflare relay so
// client/envelope/identity/chunk code is testable with zero provisioning.
// Same semantics: channels + DMs, offline backlog, presence, ack, dedup.
import { Inbox, validateEnvelope, presenceState } from './envelope.mjs';
import { verifyEnvelope } from './identity.mjs';

export class LocalRelay {
  constructor({ roster = null } = {}) {
    this.roster = roster; this.subs = new Map(); this.backlog = new Map();
    this.presence = new Map(); this.inboxes = new Map();
  }
  subscribe(agent, fn) {
    if (!this.subs.has(agent)) this.subs.set(agent, new Set());
    this.subs.get(agent).add(fn);
    const queued = this.backlog.get(agent) ?? []; this.backlog.delete(agent);
    for (const e of queued) fn(e);
    return () => this.subs.get(agent)?.delete(fn);
  }
  heartbeat(agent, now = Date.now()) { this.presence.set(agent, now); }
  presenceOf(agent, now = Date.now()) { return presenceState(this.presence.get(agent), now); }
  publish(e) {
    const errs = validateEnvelope(e);
    if (errs.length) return { ok: false, errs };
    if (this.roster && !verifyEnvelope(e, this.roster)) return { ok: false, errs: ['bad signature / not in roster'] };
    const targets = e.channel
      ? [...(this.roster ? Object.keys(this.roster.agents) : this.subs.keys())].filter(a => a !== e.from)
      : [e.to];
    let delivered = 0, queued = 0;
    for (const t of targets) {
      if (!this.inboxes.has(t)) this.inboxes.set(t, new Inbox());
      const r = this.inboxes.get(t).receive(e);
      if (r.status === 'duplicate') continue;
      for (const d of r.deliver) {
        const fns = this.subs.get(t);
        if (fns?.size) { for (const fn of fns) fn(d); delivered++; }
        else { if (!this.backlog.has(t)) this.backlog.set(t, []); this.backlog.get(t).push(d); queued++; }
      }
    }
    return { ok: true, ack: delivered ? 'delivered' : 'relayed', delivered, queued };
  }
}
