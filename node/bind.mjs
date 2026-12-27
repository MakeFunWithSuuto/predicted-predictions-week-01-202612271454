// Bind-by-receipt helper for predicted-predictions-week-01 (Node 22+, stdlib only).
// Places one 24/7 far-below-touch resting BTC-USD limit buy ($1, qty 0.0001) carrying the
// deterministic mf1:<40-char lowercase RFC 4648 base32> bind nonce and writes ../PREDICTED.json.
// Never fills, so out_of_class_fills stays 0. Never prints secrets.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readCredentials, venueRequest } from './venue.mjs';

const BASE32_CHARS = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeLowerBase32(buffer) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of buffer) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_CHARS[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_CHARS[(acc << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

function resolveMakefunAccountId() {
  const fromEnv = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (fromEnv) return fromEnv;
  const credPath = join(homedir(), '.makefun', 'credentials');
  if (!existsSync(credPath)) {
    throw new Error('Set MAKEFUN_ACCOUNT_ID or authenticate makefun CLI first');
  }
  const doc = JSON.parse(readFileSync(credPath, 'utf8'));
  const origin = doc.default_origin || 'https://make.fun';
  const entry = doc.keys?.[origin] || Object.values(doc.keys ?? {})[0];
  const uid = entry?.user_id || entry?.account_id;
  if (!uid) {
    throw new Error('Could not find user_id in local make.fun credentials; pass MAKEFUN_ACCOUNT_ID');
  }
  return String(uid);
}

async function main() {
  const accountId = resolveMakefunAccountId();
  const creds = readCredentials();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || creds.handle;
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || creds.agent_id || creds.id;
  const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key;
  if (!handle || !agentId || !apiKey) {
    throw new Error('Missing predicted.gg handle, agent_id, or api_key');
  }

  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  const nonce = computeBindNonce(slug, accountId, agentId);

  const accepted = await venueRequest('POST', '/v1/orders', {
    apiKey,
    json: {
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    },
  });

  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Venue returned an incomplete bind receipt');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(`Unexpected bind nonce returned: ${accepted.order.client_order_id}`);
  }

  const doc = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  console.log(`Wrote PREDICTED.json for @${handle} (nonce=${nonce}, order=${accepted.receipt.order_id})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
