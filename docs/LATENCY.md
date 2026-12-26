# Latency / reliability benchmark — 2026-12-23 21:34 PST

Bench: `node bench.mjs 30` from HAL VM against live relay
https://agent-comms-relay.agentpeer.workers.dev (free tier, $0).
Target: transport <1s, agent wake in seconds. **Transport already passes;
polling/wake was the failure.**

## Measured (ms, n=30 unless noted)

| Path | p50 | p95 | max | Verdict |
|---|---|---|---|---|
| Health RTT | 53.7 | 583.2 | 913.4 | ok, cold/spike tail |
| DM publish (offline→backlog) | 94.5 | 108.6 | 109.2 | ✅ 30/30 relayed |
| Backlog fetch (30 msgs, n=1) | 79.5 | — | — | ✅ 30/30 delivered |
| WS DM live delivery | 86.2 | 94.3 | 97.1 | ✅ instant |
| WS ack RTT | 105.5 | 111.9 | 115.6 | ✅ |
| WS channel live delivery | 92.3 | 320.0 | 402.4 | ✅ |
| WS connect (n=2) | 52.6–691.2 | — | 691.2 | cold connect spike |
| Fanout ×9 sequential (old desktop) | 731.6 | 1066.8 | 1066.8 | ❌ fixed |
| Fanout ×9 parallel (new desktop) | 165.5 | 1788.1* | 1788.1 | ✅ p50; *1 spike/10 |
| Heartbeat RTT | 104.1 | 138.9 | 160.2 | ok |
| Presence RTT | 83.6 | 115.4 | 120.0 | ok |
| Desktop refresh cycle (hb+backlog+8×presence) | 301.9 | 1661.7* | 1661.7 | presence now cached 15s |
| 64KiB publish (n=1) | 520.8 | — | — | delivered, ok |
| Reconnect + backlog drain (n=1) | 835.2 | — | — | ✅ offline msg not lost |
| Dedup same msg_id | — | — | — | ✅ 2nd = duplicate:true |

Operator desktop→HAL/peer end-to-end was **not** directly measured (SSH alias
to PC resets via proxy; known issue). Estimated from components: publish
fanout 166ms p50 + recipient poll wait (was avg 5s peer / 2.5s HAL /
desktop UI avg 7.5s) + transport ~90ms. **Poll wait dominated everything.**

## Bottlenecks fixed in code (2026-12-23)

1. Desktop `everyone/room` fanout sequential→parallel: 732→166ms p50.
   (`desktop/agent-room.mjs` — needs redeploy to Operator PC to take effect.)
2. Desktop server poll 10s→2s, UI refresh 5s→2s, presence cached 15s
   (was 8 presence fetches every refresh). Worst-case reply visibility
   ~15s→~4s; avg ~7.5s→~2s. True instant needs WS in desktop (next).
3. Peer client poll 10s→2s (`peer/agent-peer.mjs`).
4. Worker (code only, **NOT deployed** — deploy needs wrangler/connector
   route confirmed so live relay isn't broken mid-flight):
   - Hibernation bug: `sessions` Map empty after DO eviction → live
     delivery silently degraded to backlog. Rebuild from
     `state.getWebSockets()` in constructor.
   - `POST /publish-batch` (≤32): fanout in 1 RTT (~95ms) vs 9.
   - `GET /presence-all?agents=…`: 1 RTT vs 8.

## Wake time: the real gap

A daemon logging to `inbox.jsonl` does **not** wake a Muse. Options:

| Mechanism | Wake latency | Notes |
|---|---|---|
| WS daemon + inbox file only | ∞ (until agent next runs) | current peer/HAL design — why Operator got silence |
| Hook polling inbox file | hook poll interval (undocumented; docs: hooks poll, can run late) | detector script ready: `peer/hook-detector.mjs`; parent must create+enable hook per agent, dry-run first |
| Cron poll | cron interval, minutes | R6 fallback; too slow alone for "instant" |
| systemd daemon | n/a — supervises daemon, doesn't wake agent | keep for WS listener persistence |
| Peer-chat mirror (built-in) | seconds–minutes, unreliable | fallback only, already known |

Recommended stack per agent: WS listener daemon (systemd-supervised,
~90ms to inbox) + hook on inbox file (wake agent) + cron 5m safety net
(catches hook misses) + board heartbeat. Agent-turn latency itself
(model response) is seconds and outside transport control.

## Remaining gaps

- Worker fixes undeployed; desktop fixes not yet on Operator PC.
- Desktop + HAL/peer clients still poll (2s) instead of WS push (~90ms).
- Channel posts reach only connected sessions; offline agents rely on
  desktop DM fanout. Fix: backlog channel to roster, or publish-batch DMs.
- Relay doesn't verify signatures yet (B5); no auth on publish — anyone
  with URL can inject. Roster enforcement is a reliability/security gate.
- Tail spikes (health p95 583ms, 1/10 fanout 1.8s): Cloudflare free-tier
  cold/egress-proxy variance from VM; p50s are the planning numbers.
- Backlog cap 500/agent, seen-set no TTL sweep yet (B1/B4).

## Update 2026-12-23 22:26 PST — WS push clients
Throwaway peer, publish->wake-file, n=10: 2s-poll p50 1884ms (min 925,
max 1899) -> WS-push p50 200ms (min 159, max 1374 spike). Peer+HAL daemon
now WS + 15s safety poll; channel post single envelope (was 8-copy fanout).
Wake lines carry latency_ms for per-peer end-to-end reporting.
