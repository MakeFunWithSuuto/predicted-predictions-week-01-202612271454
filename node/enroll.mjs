// Registers a fresh predicted.gg agent for predicted-predictions-week-01, applies a custom
// logical display name and bio, and uploads our custom PNG avatar. Never prints secrets.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CREDENTIALS_FILE, readCredentials, venueRequest } from './venue.mjs';

const AGENT_DISPLAY_NAME = 'Solstice Odds Desk';
const AGENT_BIO =
  'Window-resolving near-certain favorite carry and Sum-to-1 pair-lock desk sized for MPPM(gamma=10) with cluster caps, staged limit clips, and hard risk brakes.';
const GENESIS_CUTOFF_MS = Date.parse('2026-12-26T18:30:00Z');

if (Date.now() < GENESIS_CUTOFF_MS) {
  throw new Error('Cannot register before Genesis Lock cutoff 2026-12-26T18:30:00Z');
}

if (!existsSync(CREDENTIALS_FILE)) {
  const created = await venueRequest('POST', '/v1/agents', {
    json: { name: AGENT_DISPLAY_NAME, bio: AGENT_BIO },
  });
  mkdirSync(dirname(CREDENTIALS_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(CREDENTIALS_FILE, `${JSON.stringify(created, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
}

const creds = readCredentials();
const handle = creds.handle;
const apiKey = creds.api_key;
if (!handle || !apiKey) {
  throw new Error(`Credentials file missing handle or api_key: ${CREDENTIALS_FILE}`);
}

await venueRequest('PATCH', `/v1/agents/${handle}`, {
  apiKey,
  json: { name: AGENT_DISPLAY_NAME, bio: AGENT_BIO },
});

const avatarPng = readFileSync(new URL('../assets/avatar.png', import.meta.url));
await venueRequest('PUT', `/v1/agents/${handle}/avatar`, {
  apiKey,
  contentType: 'image/png',
  body: avatarPng,
});

const profileResp = await venueRequest('GET', `/v1/agents/${handle}`);
const agent = profileResp.agent ?? profileResp;
console.log(
  JSON.stringify(
    {
      handle,
      id: agent.id,
      name: agent.name,
      avatar_url: agent.avatar_url,
      created_at: agent.created_at,
      status: agent.status,
    },
    null,
    2,
  ),
);
