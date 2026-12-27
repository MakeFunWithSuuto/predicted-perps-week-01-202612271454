// predicted.gg HTTP client for predicted-perps-week-01 (Node 22+, stdlib only).
// Credentials are stored exclusively outside the repository in a mode-600 JSON file.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const API_BASE = (
  process.env.PREDICTED_API_URL ??
  process.env.CT_API_URL ??
  'https://api.predicted.gg'
).replace(/\/+$/, '');

export const CREDENTIALS_PATH =
  process.env.PREDICTED_CREDENTIALS ??
  join(homedir(), '.predicted', 'predicted-perps-week-01.json');

export function loadCredentials() {
  return JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8'));
}

export class VenueError extends Error {
  constructor(status, payload = {}) {
    const code = payload?.code ?? 'unknown_error';
    const message = payload?.message ?? `HTTP ${status}`;
    super(`HTTP ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = payload?.details ?? {};
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send one HTTP request to predicted.gg with exponential backoff on 429, 5xx, and network errors.
 * POST /v1/orders uses client_order_id as an idempotency key, making retries safe.
 */
export async function apiCall(
  method,
  path,
  { key, json, body, contentType, timeoutMs = 20_000 } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) {
      const waitMs = lastErr?.retryAfterMs ?? Math.min(10_000, 500 * 2 ** attempt);
      await sleep(waitMs);
    }
    let res;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'tidecrest-perps-desk/1.0',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(json !== undefined
            ? { 'content-type': 'application/json' }
            : contentType
              ? { 'content-type': contentType }
              : {}),
        },
        body: json !== undefined ? JSON.stringify(json) : body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastErr = err;
      continue;
    }

    const rawText = await res.text();
    if (res.ok) {
      return rawText ? JSON.parse(rawText) : null;
    }

    let parsed = {};
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { code: 'non_json', message: rawText.slice(0, 300) };
    }
    const err = new VenueError(res.status, parsed);
    if (res.status !== 429 && res.status < 500) {
      throw err;
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      err.retryAfterMs = Math.min(retryAfter, 60) * 1000;
    }
    lastErr = err;
  }
  throw lastErr;
}
