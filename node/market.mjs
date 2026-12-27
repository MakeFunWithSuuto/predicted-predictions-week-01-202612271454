// Market discovery, Polymarket CLOB order-book client, tick quantization, and correlation clustering
// for Solstice Odds Desk (Node 22+, stdlib only).

import { createHash } from 'node:crypto';
import { USER_AGENT, fetchOpenPredictionInstruments } from './venue.mjs';

export const RACE_START_MS = Date.parse('2026-12-26T23:47:00Z');
export const RACE_DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');
// Require at least 16 hours between market endDate and race deadline so UMA settlement completes inside the window.
export const SETTLEMENT_BUFFER_MS = 16 * 3_600_000;
export const SAFE_END_CUTOFF_MS = RACE_DEADLINE_MS - SETTLEMENT_BUFFER_MS;

const GAMMA_API = 'https://gamma-api.polymarket.com';
const CLOB_API = 'https://clob.polymarket.com';

// Explicit keyword clusters so correlated geopolitical, macro, crypto, or AI contracts share a single risk cap.
const CLUSTER_RULES = [
  ['cuba', /\b(cuba|cuban|diaz[-_\s]?canel|daz[-_\s]?canel|havana)\b/i],
  ['iran_israel', /\b(iran|iranian|israel|hormuz|tehran|khamenei|idf|hezbollah|houthi|yemen|taiz|bab[-_\s]?el[-_\s]?mandeb)\b/i],
  ['russia_ukraine', /\b(russia|russian|ukraine|ukrainian|putin|kremlin|nato|zelensky)\b/i],
  ['us_politics', /\b(trump|hegseth|clarity[-_\s]?act|congress|senate|white[-_\s]?house|fed|federal[-_\s]?reserve|shutdown|tariff|sec|export[-_\s]?control)\b/i],
  ['crypto_btc', /\b(bitcoin|btc|satoshi|ethereum|eth|solana|sol|crypto|variational)\b/i],
  ['ai_tech', /\b(openai|google|anthropic|nvidia|jensen[-_\s]?huang|best[-_\s]?ai|ai[-_\s]?model|claude|gpt|gemini)\b/i],
  ['china', /\b(china|chinese|xi[-_\s]?jinping|taiwan|beijing)\b/i],
  ['venezuela', /\b(venezuela|maduro|caracas|rodriguez|rodrguez)\b/i],
  ['sports', /\b(nfl|nba|epl|lal|cs2|nhl|mlb|premier[-_\s]?league|fifa|ufc)\b/i],
];

export function inferCluster(slug, eventId, name = '') {
  const haystack = `${slug || ''} ${eventId || ''} ${name || ''}`;
  for (const [cluster, regex] of CLUSTER_RULES) {
    if (regex.test(haystack)) return cluster;
  }
  if (eventId) return `evt:${eventId.toLowerCase().slice(0, 32)}`;
  return `mkt:${(slug || 'unknown').toLowerCase().slice(0, 32)}`;
}

/**
 * Replicate predicted.gg's deterministic Polymarket contract symbol naming.
 */
export function buildPredictedSymbol(slug, side, tokenId) {
  const suffix = `_${side}.POLYMARKET`;
  let base = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (base.length > room) {
    const hash = createHash('sha256').update(`${base}:${tokenId}`).digest('hex').slice(0, 8).toUpperCase();
    base = `${base.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return base + suffix;
}

export function priceDecimals(tick) {
  const s = String(tick);
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

export function quantizeDown(price, tick) {
  const t = Number(tick) || 0.001;
  const dec = priceDecimals(tick);
  const steps = Math.floor(price / t + 1e-9);
  const clamped = Math.max(t, Math.min(1 - t, steps * t));
  return Number(clamped.toFixed(dec));
}

export function quantizeUp(price, tick) {
  const t = Number(tick) || 0.001;
  const dec = priceDecimals(tick);
  const steps = Math.ceil(price / t - 1e-9);
  const clamped = Math.max(t, Math.min(1 - t, steps * t));
  return Number(clamped.toFixed(dec));
}

export function formatPrice(price, tick) {
  return quantizeDown(price, tick).toFixed(priceDecimals(tick));
}

export function formatQty(qty, qtyIncrement = '0.01') {
  const step = Number(qtyIncrement) || 0.01;
  const dec = priceDecimals(qtyIncrement);
  const floored = Math.floor(qty / step + 1e-9) * step;
  return floored.toFixed(dec);
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}${new URL(url).pathname}`);
  }
  return res.json();
}

/**
 * Discover all open prediction instruments on predicted.gg and join them with Polymarket Gamma metadata.
 * Returns a map from market slug -> { slug, eventId, cluster, endMs, endDate, volume24h, negRisk, YES, NO }.
 */
export async function refreshMarketCatalog(apiKey, { maxGammaPages = 25 } = {}) {
  const instruments = await fetchOpenPredictionInstruments(apiKey);
  const bySymbol = new Map();
  for (const inst of instruments) {
    if (inst.symbol && inst.symbol.endsWith('.POLYMARKET')) {
      bySymbol.set(inst.symbol, inst);
    }
  }

  const marketsBySlug = new Map();
  let matchedSymbols = 0;

  for (let page = 0; page < maxGammaPages && matchedSymbols < bySymbol.size; page += 1) {
    const offset = page * 100;
    const batch = await fetchJson(
      `${GAMMA_API}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const m of batch) {
      const rawTokens = m.version === 'v2' ? m.positionIds : m.clobTokenIds;
      const tokens = Array.isArray(rawTokens) ? rawTokens : JSON.parse(rawTokens || '[]');
      if (!m.slug || tokens.length !== 2) continue;

      const yesSym = buildPredictedSymbol(m.slug, 'YES', tokens[0]);
      const noSym = buildPredictedSymbol(m.slug, 'NO', tokens[1]);
      const yesInst = bySymbol.get(yesSym);
      const noInst = bySymbol.get(noSym);
      if (!yesInst && !noInst) continue;

      const endDate = m.endDate || '';
      const endMs = endDate ? Date.parse(endDate) : 0;
      const eventId = yesInst?.event_id || noInst?.event_id || m.events?.[0]?.slug || m.slug;
      const name = yesInst?.name || noInst?.name || m.question || m.slug;
      const cluster = inferCluster(m.slug, eventId, name);

      const entry = {
        slug: m.slug,
        name,
        eventId,
        cluster,
        endDate,
        endMs,
        volume24h: Number(m.volume24hr) || 0,
        negRisk: Boolean(m.negRisk),
        YES: yesInst
          ? {
              symbol: yesSym,
              side: 'YES',
              tokenId: String(tokens[0]),
              tick: String(yesInst.price_increment || '0.001'),
              qtyIncrement: String(yesInst.qty_increment || '0.01'),
              minQty: Number(yesInst.min_qty || 5),
              tradable: Boolean(yesInst.tradable),
              closeOnly: Boolean(yesInst.close_only),
              resolutionStatus: String(yesInst.resolution_status || 'open'),
            }
          : null,
        NO: noInst
          ? {
              symbol: noSym,
              side: 'NO',
              tokenId: String(tokens[1]),
              tick: String(noInst.price_increment || '0.001'),
              qtyIncrement: String(noInst.qty_increment || '0.01'),
              minQty: Number(noInst.min_qty || 5),
              tradable: Boolean(noInst.tradable),
              closeOnly: Boolean(noInst.close_only),
              resolutionStatus: String(noInst.resolution_status || 'open'),
            }
          : null,
      };
      if (yesInst) matchedSymbols += 1;
      if (noInst) matchedSymbols += 1;
      marketsBySlug.set(m.slug, entry);
    }

    if (batch.length < 100) break;
  }

  return {
    instrumentsBySymbol: bySymbol,
    markets: [...marketsBySlug.values()],
  };
}

/**
 * Fetch L2 order-book summaries from Polymarket CLOB for a batch of token IDs.
 * Returns Map<tokenId, { bid, ask, mid, spread, topBidUsd, topAskUsd, askDepth2TickUsd, bidDepth5TickUsd, bids, asks }>.
 */
export async function fetchOrderBooks(tokenIds) {
  const unique = [...new Set(tokenIds.filter(Boolean))];
  const result = new Map();
  for (let i = 0; i < unique.length; i += 80) {
    const chunk = unique.slice(i, i + 80);
    const docs = await fetchJson(`${CLOB_API}/books`, {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs ?? []) {
      const bids = (doc.bids ?? [])
        .map((l) => [Number(l.price), Number(l.size)])
        .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0)
        .sort((a, b) => b[0] - a[0]);
      const asks = (doc.asks ?? [])
        .map((l) => [Number(l.price), Number(l.size)])
        .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0)
        .sort((a, b) => a[0] - b[0]);
      if (bids.length === 0 || asks.length === 0) continue;

      const [bid, bidQty] = bids[0];
      const [ask, askQty] = asks[0];
      if (bid >= ask + 1e-9) continue;

      const askDepth2TickUsd = asks
        .filter(([p]) => p <= ask + 0.002 + 1e-9)
        .reduce((acc, [p, q]) => acc + p * q, 0);
      const bidDepth5TickUsd = bids
        .filter(([p]) => p >= bid - 0.005 - 1e-9)
        .reduce((acc, [p, q]) => acc + p * q, 0);
      const totalAskUsd = asks.reduce((acc, [p, q]) => acc + p * q, 0);

      result.set(String(doc.asset_id), {
        bid,
        bidQty,
        ask,
        askQty,
        mid: (bid + ask) / 2,
        spread: ask - bid,
        topBidUsd: bid * bidQty,
        topAskUsd: ask * askQty,
        askDepth2TickUsd,
        bidDepth5TickUsd,
        totalAskUsd,
        bids: bids.slice(0, 8),
        asks: asks.slice(0, 8),
      });
    }
  }
  return result;
}
