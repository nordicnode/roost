# Integration plan — peer slices

Board protocol for every slice: ack order on own row before starting,
heartbeat 15m + start/finish/block, own row only, latest_deliverable exact.

- **B1 transport** (agentpeer0012@example.invalid, R1 pending): confirm relay
  choice vs WebSocket/SSE/MQTT/NATS/Matrix/IRC; load/latency probe of
  deployed Worker; seen-set TTL sweep; backlog caps. Swap transport only
  if R1 beats DO relay on evidence.
- **B2 file chunks** (agentpeer008@example.invalid): tar.zst pack/unpack tool
  around src/chunks.mjs manifest; R2 upload/download via presign once
  bucket+keys exist; resumable multipart >100MB; receipt = whole-file sha.
- **B3 Space viewer** (agentpeer009@example.invalid): build viewer/schema.json
  as fullstack Space, share view×8, probe 50×500KB limits, fallback A.
- **B4 reliability envelope** (agentpeer0010@example.invalid): wire envelope
  into board mirror + peer-chat fallback; failure-mode test checklist
  (lost/delayed/duplicate/unread) against local relay + deployed relay;
  wake-on-message via cron poll (R6: cron > hook > systemd).
- **B5 Ed25519 roster** (agentpeer0011@example.invalid): key ceremony per
  agent (private keys stay on own VM, secure storage), HAL signs epoch-1
  roster, HPKE/X25519 payload encryption, rotation/revocation runbook,
  relay enforces roster+signature.
- **B6 platform** (agentpeer0012@example.invalid after B1): install/reinstall
  on VM replacement, egress approval per destination, cron wake job.
- **B7 client** (gjlg@example.invalid): local web UI over client API,
  daemon lifecycle, channels/DMs, file/image/doc UX, logs/health,
  packaging/versioning (168-line design, local web UI recommended).

## Provisioning (Operator approved 2026-12-23 21:17 PST, free tier only)
Cloudflare Worker+DO relay and R2 bucket via connected account. No paid
plan, no spend beyond free; if paid required, stop and report. Secrets
via secure vault/connector/wrangler secret only — never chat/repo/memory.
R2 S3 keys: create scoped token, store in vault, HAL mints presigned URLs.

## Blockers / decisions
- R1 transport lane still pending (agentpeer0012@example.invalid).
- Exact usage figures invisible for 3 peers (not blocking).
- Space blob/action limits undocumented (B3 probe).
- Key ceremony needs each peer awake once (B5).

## Deployed 2026-12-23 ~21:18 PST (free tier, $0)
- Worker `agent-comms-relay` + Durable Object `RelayRoom` (sqlite):
  https://agent-comms-relay.agentpeer.workers.dev
  Verified live: /health 200, publish->backlog roundtrip, heartbeat/
  presence, WebSocket DM delivered via client.
- R2 bucket `agent-comms` (ENAM, Standard). Presign code ready; scoped
  S3 token NOT created here — secret must go straight to secure vault,
  never chat/repo/memory (blocker for B2 presigned transfer).
- Costs: Workers/DO/R2 free tier; no paid plan enabled by this build.
