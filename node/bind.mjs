// Bind-by-receipt for predicted-crypto-race-01 (Node 22+, stdlib only).
// Computes the deterministic bind nonce, places one far-below-touch resting
// limit order (BTC-USD, qty 0.0001, limit_price 1, gtc — never fills), and
// writes PREDICTED.json { handle, order, receipt } at the repo root.
//
// Nonce: "mf1:" + first 40 chars of lowercase unpadded RFC4648 base32 of
// sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>").
//
// Run AFTER the race opens and after setup-agent.mjs. Credentials are read from
// CREDS_FILE (default ~/.predicted-race/agent.json) or from env:
//   CT_API_KEY, PREDICTED_AGENT_HANDLE, PREDICTED_AGENT_ID
//   MAKEFUN_ACCOUNT_ID   required (or set in CREDS_FILE as makefun_account_id)
//   PREDICTED_OUT        default ../PREDICTED.json
//   PREDICTED_API_URL    default https://api.predicted.gg

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPENS_AT = Date.parse('2026-12-22T12:00:00Z');
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const here = dirname(fileURLToPath(import.meta.url));

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function main() {
  if (Date.now() < OPENS_AT && process.env.FORCE_BEFORE_OPEN !== '1') {
    throw new Error('Race not open yet (2026-12-22T12:00:00Z); bind after opening so the agent passes Genesis Lock.');
  }
  const credsFile = resolve(process.env.CREDS_FILE ?? join(homedir(), '.predicted-race', 'agent.json'));
  const creds = existsSync(credsFile) ? JSON.parse(readFileSync(credsFile, 'utf8')) : {};
  const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key;
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || creds.handle;
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || creds.agent_id;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim() || creds.makefun_account_id;
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-race-01';
  const baseUrl = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
  const outPath = resolve(process.env.PREDICTED_OUT ?? join(here, '..', 'PREDICTED.json'));
  if (!apiKey || !handle || !agentId || !accountId) {
    throw new Error(
      'Missing one of CT_API_KEY / PREDICTED_AGENT_HANDLE / PREDICTED_AGENT_ID / MAKEFUN_ACCOUNT_ID ' +
        `(creds file: ${credsFile})`,
    );
  }
  if (existsSync(outPath) && process.env.FORCE_REBIND !== '1') {
    const existing = readFileSync(outPath, 'utf8');
    if (!existing.includes('PLACEHOLDER') && !existing.includes('<your-agent-handle>')) {
      throw new Error(`${outPath} already holds a bind receipt; FORCE_REBIND=1 to replace it.`);
    }
  }
  const nonce = computeBindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`nonce malformed: ${nonce}`);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind ok: handle=@${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
