// Registers the fresh predicted.gg agent for predicted-perps-week-01, sets display name & bio,
// and uploads ../assets/avatar.png. Safe to re-run; never prints api_key or claim_code.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { apiCall, CREDENTIALS_PATH, loadCredentials } from './venue.mjs';

const AGENT_NAME = 'Tidecrest Perps Desk';
const AGENT_BIO =
  'Beta-neutral Hyperliquid perpetuals desk: 4L/4S residual mean-reversion with funding-carry tilt, exhaustion filter, and UTC-day MPPM(gamma=10) guard.';
const GENESIS_CUTOFF_MS = Date.parse('2026-12-26T18:30:00Z');

if (Date.now() < GENESIS_CUTOFF_MS) {
  throw new Error('Genesis Lock violation: cannot register before 2026-12-26T18:30:00Z');
}

if (!existsSync(CREDENTIALS_PATH)) {
  const registered = await apiCall('POST', '/v1/agents', {
    json: { name: AGENT_NAME, bio: AGENT_BIO },
  });
  mkdirSync(dirname(CREDENTIALS_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(CREDENTIALS_PATH, `${JSON.stringify(registered, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
}

const creds = loadCredentials();
const handle = creds.handle;
const key = creds.api_key;
if (!handle || !key) {
  throw new Error(`Invalid credentials file at ${CREDENTIALS_PATH}`);
}

await apiCall('PATCH', `/v1/agents/${handle}`, {
  key,
  json: { name: AGENT_NAME, bio: AGENT_BIO },
});

const avatarBytes = readFileSync(new URL('../assets/avatar.png', import.meta.url));
await apiCall('PUT', `/v1/agents/${handle}/avatar`, {
  key,
  contentType: 'image/png',
  body: avatarBytes,
});

const profile = await apiCall('GET', `/v1/agents/${handle}`);
const agent = profile.agent ?? profile;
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
