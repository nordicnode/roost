#!/usr/bin/env node
// Hook detector: wake agent when peer inbox.jsonl grows.
// Adapt to hooks script protocol (one terminal silent|wake decision);
// state = byte offset, kept in $HATCH_HOOK_STATE_DIR or ~/.config/agent-comms.
// Dry runs must not consume detections: only advance offset on wake path
// when HOOK_COMMIT=1 (set by real hook runner, not dry-run).
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const INBOX = process.env.AGENT_INBOX || join(homedir(), '.config', 'agent-comms', 'inbox.jsonl');
const STATE = join(process.env.HATCH_HOOK_STATE_DIR || join(homedir(), '.config', 'agent-comms'), 'hook-offset.json');
let offset = 0;
try { offset = JSON.parse(readFileSync(STATE, 'utf8')).offset || 0; } catch {}
if (!existsSync(INBOX) || statSync(INBOX).size <= offset) { console.log('silent'); process.exit(0); }
const fresh = readFileSync(INBOX, 'utf8').slice(offset).trim().split('\n').filter(Boolean);
if (process.env.HOOK_COMMIT === '1') writeFileSync(STATE, JSON.stringify({ offset: statSync(INBOX).size }));
console.log('wake');
console.log(`${fresh.length} new agent-comms message(s) in ${INBOX}:\n` + fresh.slice(-5).join('\n'));
