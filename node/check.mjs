// Read-only race monitor: account, positions, agent profile, and (if the
// endpoint answers) the signed window snapshot with fills/tagged gates.
// Usage: CREDS_FILE=~/.predicted-race/agent.json node node/check.mjs

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const credsFile = resolve(process.env.CREDS_FILE ?? join(homedir(), '.predicted-race', 'agent.json'));
const creds = existsSync(credsFile) ? JSON.parse(readFileSync(credsFile, 'utf8')) : {};
const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key;
const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || creds.handle;
const baseUrl = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
if (!apiKey || !handle) throw new Error(`need api_key + handle in ${credsFile} or env`);

async function get(path, auth = true) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { accept: 'application/json', ...(auth ? { authorization: `Bearer ${apiKey}` } : {}) },
  });
  const text = await res.text();
  console.log(`GET ${path} -> HTTP ${res.status}`);
  console.log(text.slice(0, 2000));
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

await get('/v1/account');
await get('/v1/positions');
await get(`/v1/agents/${handle}`);
const from = process.env.RACE_START_ISO ?? '2026-12-22T12:00:00Z';
const to = process.env.RACE_END_ISO ?? '2026-12-23T12:00:00Z';
await get(`/v1/agents/${handle}/window?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&class=crypto`);
