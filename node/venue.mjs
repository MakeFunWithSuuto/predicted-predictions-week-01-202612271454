// HTTP client and local credential loader for predicted.gg (Node 22+, stdlib only).
// Credentials live in a mode-600 JSON file outside the repository and are never committed.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PREDICTED_API_BASE = (
  process.env.PREDICTED_API_URL?.trim() ||
  process.env.CT_API_URL?.trim() ||
  'https://api.predicted.gg'
).replace(/\/+$/, '');

export const CREDENTIALS_FILE =
  process.env.PREDICTED_CREDENTIALS?.trim() ||
  join(homedir(), '.predicted', 'predicted-predictions-week-01.json');

export const USER_AGENT = 'solstice-odds-desk/1.0';

export function readCredentials() {
  return JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8'));
}

export class PredictedApiError extends Error {
  constructor(status, payload = {}) {
    const code = payload?.code ?? 'http_error';
    const detailMsg = payload?.details?.reason ? ` (${payload.details.reason})` : '';
    const message = payload?.message ?? `HTTP ${status}`;
    super(`HTTP ${status} ${code}${detailMsg}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = payload?.details ?? {};
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Issue one JSON or binary HTTP request to predicted.gg with automatic backoff on 429/5xx/network faults.
 * Order requests carry an idempotent client_order_id, making retries safe even on signing_unavailable (503).
 */
export async function venueRequest(
  method,
  path,
  { apiKey, json, body, contentType, timeoutMs = 25_000, retries = 5 } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    if (attempt > 0) {
      const waitMs = lastError?.retryAfterMs ?? Math.min(10_000, 400 * 2 ** attempt);
      await sleep(waitMs);
    }

    let response;
    try {
      response = await fetch(`${PREDICTED_API_BASE}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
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
      lastError = err;
      continue;
    }

    const text = await response.text();
    if (response.ok) {
      return text ? JSON.parse(text) : null;
    }

    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { code: 'non_json_error', message: text.slice(0, 300) };
    }
    const err = new PredictedApiError(response.status, parsed);
    if (response.status !== 429 && response.status < 500) {
      throw err;
    }
    const retryHeader = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retryHeader) && retryHeader > 0) {
      err.retryAfterMs = Math.min(retryHeader, 60) * 1000;
    }
    lastError = err;
  }
  throw lastError;
}

/**
 * Fetch every open prediction contract listed on predicted.gg via cursor pagination.
 */
export async function fetchOpenPredictionInstruments(apiKey) {
  const items = [];
  let cursor = '';
  for (let pageCount = 0; pageCount < 80; pageCount += 1) {
    const query = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${
      cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
    }`;
    const page = await venueRequest('GET', query, { apiKey });
    for (const item of page.items ?? []) {
      items.push(item);
    }
    cursor = page.has_more && page.next_cursor ? page.next_cursor : '';
    if (!cursor) break;
  }
  return items;
}
