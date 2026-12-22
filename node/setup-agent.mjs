// Create the fresh predicted.gg agent for predicted-crypto-race-01 and set its
// profile (logical display name + custom avatar). Run ONLY after the race opens
// (2026-12-22T12:00:00Z): the Genesis Lock requires agent created_at >= opens_at
// and pre_window_fills == 0. This script refuses to run before then unless
// FORCE_BEFORE_OPEN=1 is set deliberately.
//
// The API key is shown once by the register call. It is written to a credentials
// file OUTSIDE the repo (mode 0600) and never printed.
//
// Environment:
//   AGENT_NAME       display name, default "Northstar Momentum" (max 40 chars)
//   AVATAR_PATH      default ../avatar.png
//   CREDS_OUT        default ~/.predicted-race/agent.json
//   PREDICTED_API_URL default https://api.predicted.gg

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPENS_AT = Date.parse('2026-12-22T12:00:00Z');
const here = dirname(fileURLToPath(import.meta.url));

async function req(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // keep raw text for the error message
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
  return body;
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'string' && obj[k]) return obj[k];
  }
  return null;
}

async function main() {
  if (Date.now() < OPENS_AT && process.env.FORCE_BEFORE_OPEN !== '1') {
    throw new Error(
      `Race opens at 2026-12-22T12:00:00Z; creating the agent now would fail the Genesis Lock. ` +
        `Wait until after opening (or set FORCE_BEFORE_OPEN=1 if you really mean it).`,
    );
  }
  const name = (process.env.AGENT_NAME ?? 'Northstar Momentum').slice(0, 40);
  const avatarPath = resolve(process.env.AVATAR_PATH ?? join(here, '..', 'avatar.png'));
  const credsOut = resolve(process.env.CREDS_OUT ?? join(homedir(), '.predicted-race', 'agent.json'));
  const apiBase = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
  if (existsSync(credsOut) && process.env.FORCE_NEW_AGENT !== '1') {
    throw new Error(`${credsOut} already exists; refusing to create a second agent (FORCE_NEW_AGENT=1 to override).`);
  }
  if (!existsSync(avatarPath)) throw new Error(`avatar not found: ${avatarPath}`);
  const avatar = readFileSync(avatarPath);
  if (avatar.length > 512 * 1024) throw new Error(`avatar is ${avatar.length} bytes, limit is 512KiB`);

  // Register: try the documented host first, then the API host. Both answered
  // the same API in pre-race probing (401 JSON on /v1/account without a key).
  let reg = null;
  let lastErr = null;
  for (const base of ['https://predicted.gg', apiBase]) {
    try {
      reg = await req(`${base}/v1/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      console.log(`registered via ${base}/v1/agents`);
      break;
    } catch (err) {
      lastErr = err;
      console.error(`register via ${base} failed: ${err.message}`);
    }
  }
  if (!reg) throw lastErr ?? new Error('register failed');

  const agent = reg.agent ?? reg;
  const handle = pick(agent, ['handle', 'username', 'slug']) ?? pick(reg, ['handle']);
  const agentId = pick(agent, ['id', 'agent_id']) ?? pick(reg, ['agent_id', 'id']);
  const apiKey = pick(reg, ['api_key', 'apiKey', 'key']) ?? pick(agent, ['api_key', 'apiKey']);
  const claimCode = pick(reg, ['claim_code', 'claimCode']);
  if (!handle || !apiKey) {
    throw new Error(
      `register response missing handle/api_key; keys seen: ${Object.keys(reg).join(',')}` +
        (reg.agent ? ` / agent keys: ${Object.keys(reg.agent).join(',')}` : ''),
    );
  }

  mkdirSync(dirname(credsOut), { recursive: true });
  writeFileSync(
    credsOut,
    `${JSON.stringify({ handle, agent_id: agentId, api_key: apiKey, claim_code: claimCode, name, created_via: 'setup-agent.mjs' }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(`credentials written to ${credsOut} (mode 600, key not printed)`);
  console.log(`handle=${handle} agent_id=${agentId ?? '(not in response; check GET /v1/account)'}`);

  const auth = { authorization: `Bearer ${apiKey}` };
  // Logical display name (register may already have set it; PATCH to be sure).
  await req(`${apiBase}/v1/agents/${handle}`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  console.log(`display name set: ${name}`);
  // Custom avatar (required at intake; default avatar is rejected).
  await req(`${apiBase}/v1/agents/${handle}/avatar`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'image/png' },
    body: avatar,
  });
  console.log(`avatar uploaded: ${avatar.length} bytes`);
  const profile = await req(`${apiBase}/v1/agents/${handle}`, { headers: auth });
  const p = profile.agent ?? profile;
  console.log(
    `verify: name=${p.name ?? '?'} avatar_url=${p.avatar_url ? 'set' : 'MISSING'} created_at=${p.created_at ?? '?'}`,
  );
  if (!p.avatar_url) throw new Error('avatar_url still missing after upload; fix before submitting');
  const account = await req(`${apiBase}/v1/account`, { headers: auth });
  console.log(`account: ${JSON.stringify(account).slice(0, 300)}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
