// Autonomous live prediction market trading bot for Solstice Odds Desk (predicted-predictions-week-01).
// Runs continuously on the entrant's machine during the 7-day race window (2026-12-26T23:47Z to 2027-01-02T23:47Z),
// tagging 100% of live orders with client_order_id "mf1.<commit8>.<n>" in asset_class="prediction".

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  RACE_DEADLINE_MS,
  fetchOrderBooks,
  formatPrice,
  formatQty,
  quantizeDown,
  refreshMarketCatalog,
} from './market.mjs';
import {
  DEFAULT_CONFIG,
  buildPortfolioPlan,
  evaluatePositionStop,
  getUtcBoundaryMode,
} from './strategy.mjs';
import { PredictedApiError, readCredentials, venueRequest } from './venue.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';

const HERE = dirname(fileURLToPath(import.meta.url));
const RACE_DIR = resolve(HERE, '../.race');
const STATE_PATH = resolve(RACE_DIR, 'state.json');
const TELEMETRY_PATH = resolve(RACE_DIR, 'telemetry.jsonl');

function resolveCommit8() {
  const fromEnv = process.env.RACE_COMMIT8?.trim();
  if (fromEnv && COMMIT8_RE.test(fromEnv)) return fromEnv.toLowerCase();
  const gitSha = execSync('git rev-parse --short=8 HEAD', { cwd: resolve(HERE, '..'), encoding: 'utf8' }).trim();
  if (!COMMIT8_RE.test(gitSha)) {
    throw new Error(`Invalid RACE_COMMIT8 / git HEAD: ${gitSha}`);
  }
  return gitSha.toLowerCase();
}

function loadBotState() {
  mkdirSync(RACE_DIR, { recursive: true });
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (typeof parsed.seq === 'number' && parsed.seq > 0) {
        return parsed;
      }
    } catch {
      // Fall through to clean state initialization
    }
  }
  return {
    seq: Math.floor(Date.now() / 1000),
    utcDay: '',
    dayOpenEquity: 0,
    dayPeakEquity: 0,
    ordersSent: 0,
    lastCatalogAt: 0,
  };
}

function saveBotState(state) {
  mkdirSync(RACE_DIR, { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function logEvent(record) {
  mkdirSync(RACE_DIR, { recursive: true });
  appendFileSync(TELEMETRY_PATH, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8');
}

function nextClientOrderId(state, commit8) {
  state.seq += 1;
  saveBotState(state);
  return `mf1.${commit8}.${state.seq}`;
}

async function fetchOpenOrders(apiKey) {
  const resp = await venueRequest('GET', '/v1/orders?limit=200', { apiKey });
  const items = resp?.items ?? [];
  return items.filter(
    (o) =>
      o.asset_class === ASSET_CLASS &&
      (o.status === 'accepted' || o.status === 'partially_filled') &&
      !o.cancel_requested,
  );
}

async function cancelOrderSafe(apiKey, order, reason) {
  try {
    await venueRequest('DELETE', `/v1/orders/${order.id}`, { apiKey, retries: 2 });
    console.log(`[${new Date().toISOString()}] CANCEL ${order.symbol} id=${order.id} (${reason})`);
    logEvent({ action: 'cancel', symbol: order.symbol, orderId: order.id, reason });
    return true;
  } catch (err) {
    if (err instanceof PredictedApiError && (err.status === 404 || err.status === 409)) {
      return false;
    }
    console.error(`[${new Date().toISOString()}] cancel failed ${order.symbol} (${order.id}): ${err.message}`);
    return false;
  }
}

async function submitLimitOrder(state, commit8, apiKey, { symbol, side, qty, limitPrice, tick, qtyIncrement, reason, cooldowns }) {
  const qtyStr = typeof qty === 'string' ? qty : formatQty(qty, qtyIncrement);
  if (!(Number(qtyStr) > 0)) return null;
  const priceStr = formatPrice(limitPrice, tick);
  const clientOrderId = nextClientOrderId(state, commit8);

  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'limit',
    qty: qtyStr,
    limit_price: priceStr,
    time_in_force: TIME_IN_FORCE,
  };

  try {
    const accepted = await venueRequest('POST', '/v1/orders', { apiKey, json: payload });
    state.ordersSent = (state.ordersSent || 0) + 1;
    saveBotState(state);
    const ord = accepted?.order ?? {};
    const rec = accepted?.receipt ?? {};
    const oid = rec.order_id || ord.id || '';
    console.log(
      `[${new Date().toISOString()}] ${side.toUpperCase()} ${qtyStr} ${symbol} @ ${priceStr} ` +
        `cid=${clientOrderId} oid=${oid} status=${ord.status || 'accepted'} (${reason})`,
    );
    logEvent({
      action: 'order',
      side,
      symbol,
      qty: qtyStr,
      limitPrice: priceStr,
      clientOrderId,
      orderId: oid,
      status: ord.status || 'accepted',
      reason,
    });
    return accepted;
  } catch (err) {
    const now = Date.now();
    let cdMs = 5 * 60_000;
    const errReason = err?.details?.reason || '';
    if (errReason === 'volume_cap') cdMs = 95_000;
    else if (errReason === 'market_disputed' || errReason === 'instrument_not_tradable' || errReason === 'close_only') {
      cdMs = 60 * 60_000;
    }
    cooldowns.set(symbol, now + cdMs);
    console.error(`[${new Date().toISOString()}] REFUSED ${side} ${qtyStr} ${symbol} @ ${priceStr}: ${err.message}`);
    logEvent({ action: 'refused', side, symbol, qty: qtyStr, limitPrice: priceStr, error: err.message, cooldownMs: cdMs });
    return null;
  }
}

function updateDrawdownBrake(state, equity, nowMs, cfg) {
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);
  if (state.utcDay !== utcDay || !(state.dayOpenEquity > 0)) {
    state.utcDay = utcDay;
    state.dayOpenEquity = equity;
    state.dayPeakEquity = equity;
    saveBotState(state);
  } else if (equity > state.dayPeakEquity) {
    state.dayPeakEquity = equity;
    saveBotState(state);
  }

  const ddFromPeak = state.dayPeakEquity > 0 ? (state.dayPeakEquity - equity) / state.dayPeakEquity : 0;
  const ddFromOpen = state.dayOpenEquity > 0 ? (state.dayOpenEquity - equity) / state.dayOpenEquity : 0;
  const dd = Math.max(ddFromPeak, ddFromOpen);

  if (dd >= cfg.redDrawdownFrac) return { level: 'red', dd };
  if (dd >= cfg.orangeDrawdownFrac) return { level: 'orange', dd };
  if (dd >= cfg.yellowDrawdownFrac) return { level: 'yellow', dd };
  return { level: 'green', dd };
}

export async function runLiveCycle(ctx) {
  const { apiKey, commit8, state, cfg, cooldowns, strikeCounts } = ctx;
  const nowMs = Date.now();

  // Refresh catalog every 10 minutes to catch new listings, tick sizes, and close_only / disputed flips.
  if (!ctx.catalog || nowMs - ctx.catalogAt > 10 * 60_000) {
    ctx.catalog = await refreshMarketCatalog(apiKey);
    ctx.catalogAt = nowMs;
    ctx.symbolMeta = new Map();
    for (const m of ctx.catalog.markets) {
      if (m.YES) ctx.symbolMeta.set(m.YES.symbol, { market: m, leg: m.YES, oppLeg: m.NO });
      if (m.NO) ctx.symbolMeta.set(m.NO.symbol, { market: m, leg: m.NO, oppLeg: m.YES });
    }
    console.log(
      `[${new Date().toISOString()}] catalog refreshed: ${ctx.catalog.markets.length} markets (${ctx.catalog.instrumentsBySymbol.size} symbols)`,
    );
  }

  const [account, posResp, openOrders] = await Promise.all([
    venueRequest('GET', '/v1/account', { apiKey }),
    venueRequest('GET', '/v1/positions', { apiKey }),
    fetchOpenOrders(apiKey),
  ]);

  const equity = Number(account.equity || 0);
  const cash = Number(account.cash || 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  const positions = new Map();
  for (const p of posResp?.items ?? []) {
    if (p.asset_class !== ASSET_CLASS) continue;
    const qty = Number(p.qty || 0);
    if (qty <= 0) continue;
    positions.set(String(p.symbol), {
      symbol: String(p.symbol),
      qty,
      qtyText: String(p.qty || '0'),
      avgCost: Number(p.avg_cost || 0),
      markPrice: p.mark_price !== undefined ? Number(p.mark_price) : null,
      marketValue: p.market_value !== undefined ? Number(p.market_value) : qty * Number(p.avg_cost || 0),
    });
  }

  // Fetch Polymarket order books for all active markets + held positions.
  const tokenIds = [];
  for (const m of ctx.catalog.markets) {
    if (m.YES) tokenIds.push(m.YES.tokenId);
    if (m.NO) tokenIds.push(m.NO.tokenId);
  }
  const books = await fetchOrderBooks(tokenIds);

  const brake = updateDrawdownBrake(state, equity, nowMs, cfg);
  const utcMode = getUtcBoundaryMode(nowMs, cfg);

  // 1. Check cross-book CRRA-10 shock stops on all open directional positions.
  const directionalPositions = [];
  for (const [symbol, pos] of positions.entries()) {
    const meta = ctx.symbolMeta.get(symbol);
    if (!meta) continue;
    const oppSym = meta.oppLeg?.symbol;
    // Skip directional stop on hedged pair-lock inventory (both sides held).
    if (oppSym && positions.has(oppSym) && positions.get(oppSym).qty >= pos.qty * 0.8) continue;

    const ownBook = books.get(meta.leg.tokenId);
    const oppBook = meta.oppLeg ? books.get(meta.oppLeg.tokenId) : null;
    directionalPositions.push({ symbol, pos, meta, ownBook });

    const stopDecision = evaluatePositionStop(pos, ownBook, oppBook, equity, strikeCounts, cfg);
    if (stopDecision.action === 'exit' || stopDecision.action === 'trim') {
      const sellQty =
        stopDecision.action === 'exit' ? pos.qtyText : formatQty(pos.qty * stopDecision.trimFrac, meta.leg.qtyIncrement);
      const sellPx = quantizeDown(ownBook.bid, meta.leg.tick);
      await submitLimitOrder(state, commit8, apiKey, {
        symbol,
        side: 'sell',
        qty: sellQty,
        limitPrice: sellPx,
        tick: meta.leg.tick,
        qtyIncrement: meta.leg.qtyIncrement,
        reason: stopDecision.reason,
        cooldowns,
      });
      cooldowns.set(symbol, nowMs + 6 * 3_600_000);
    }
  }

  // 1b. Enforce Orange (<=35%) / Red (<=20%) directional exposure trim if intraday drawdown brake triggered.
  if (brake.level === 'orange' || brake.level === 'red') {
    const capFrac = brake.level === 'red' ? 0.20 : 0.35;
    let dirValue = directionalPositions.reduce((s, d) => s + d.pos.marketValue, 0);
    const capUsd = equity * capFrac;
    if (dirValue > capUsd) {
      // Trim lowest-certainty (lowest bid) directional positions first.
      const riskOrdered = [...directionalPositions]
        .filter((d) => d.ownBook && d.ownBook.bid > 0 && d.ownBook.bid < 0.992)
        .sort((a, b) => a.ownBook.bid - b.ownBook.bid);
      for (const item of riskOrdered) {
        if (dirValue <= capUsd) break;
        const sellPx = quantizeDown(item.ownBook.bid, item.meta.leg.tick);
        const res = await submitLimitOrder(state, commit8, apiKey, {
          symbol: item.symbol,
          side: 'sell',
          qty: item.pos.qtyText,
          limitPrice: sellPx,
          tick: item.meta.leg.tick,
          qtyIncrement: item.meta.leg.qtyIncrement,
          reason: `dd_brake_${brake.level}_trim`,
          cooldowns,
        });
        if (res) {
          dirValue -= item.pos.marketValue;
          cooldowns.set(item.symbol, nowMs + 4 * 3_600_000);
        }
      }
    }
  }

  // 2. Build fresh target plan (pair locks + CRRA-10 favorite carry).
  const plan = buildPortfolioPlan(ctx.catalog.markets, books, equity, nowMs, cooldowns, cfg);
  const targetMap = new Map(plan.targets.map((t) => [t.symbol, t]));

  // 3. Manage resting open buy orders: cancel stale/out-of-plan/re-priced orders, or pull before UTC midnight.
  const pendingBuyBySymbol = new Map();
  let activeOpenCount = openOrders.length;

  for (const ord of openOrders) {
    if (ord.side !== 'buy') continue;
    const sym = String(ord.symbol);
    const target = targetMap.get(sym);
    const createdMs = Date.parse(ord.accepted_at || ord.updated_at || '') || nowMs;
    const ageMs = nowMs - createdMs;
    const ordPrice = Number(ord.limit_price || 0);
    const tickNum = Number(target?.tick || 0.001);

    let cancelReason = '';
    if (brake.level === 'orange' || brake.level === 'red') {
      cancelReason = `dd_brake_${brake.level}`;
    } else if (utcMode.pullPassive && (!target || target.spread >= 0.004)) {
      cancelReason = 'utc_midnight_passive_pull';
    } else if (!target) {
      cancelReason = 'dropped_from_plan';
    } else if (Math.abs(ordPrice - target.entryPrice) >= tickNum * 1.9) {
      cancelReason = `reprice(${ordPrice.toFixed(3)}->${target.entryPrice.toFixed(3)})`;
    } else if (ageMs > 25 * 60_000 && target.execMode === 'passive' && ordPrice < target.entryPrice) {
      cancelReason = 'stale_refresh';
    }

    if (cancelReason) {
      const ok = await cancelOrderSafe(apiKey, ord, cancelReason);
      if (ok) activeOpenCount = Math.max(0, activeOpenCount - 1);
      continue;
    }

    const remQty = Math.max(0, Number(ord.qty || 0) - Number(ord.filled_qty || 0));
    pendingBuyBySymbol.set(sym, (pendingBuyBySymbol.get(sym) || 0) + remQty * ordPrice);
  }

  // Stop opening new positions in the final 2 hours before race deadline.
  if (nowMs >= RACE_DEADLINE_MS - 2 * 3_600_000) {
    console.log(`[${new Date().toISOString()}] final 2h hold mode: equity=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} positions=${positions.size}`);
    return;
  }

  let availCash = cash * 0.96; // Keep a small settlement/rounding safety margin.

  // 4. Execute immediate Sum-to-1 pair locks (allowed even under Yellow brake since settlement risk is zero).
  if (brake.level !== 'red' && activeOpenCount < 150) {
    for (const lock of plan.pairLocks) {
      const pairCost = lock.qty * lock.sumAsk;
      if (pairCost > availCash) continue;
      const clipQty = Math.min(lock.qty, Math.floor((cfg.clipUsdMax / lock.sumAsk) * 100) / 100);
      if (clipQty < 5) continue;

      const yRes = await submitLimitOrder(state, commit8, apiKey, {
        symbol: lock.yes.symbol,
        side: 'buy',
        qty: clipQty,
        limitPrice: lock.yes.limitPrice,
        tick: lock.yes.tick,
        qtyIncrement: lock.yes.qtyIncrement,
        reason: `pair_lock_yes(sum=${lock.sumAsk.toFixed(4)},edge=${(lock.edge * 100).toFixed(2)}%)`,
        cooldowns,
      });
      if (yRes) {
        await submitLimitOrder(state, commit8, apiKey, {
          symbol: lock.no.symbol,
          side: 'buy',
          qty: clipQty,
          limitPrice: lock.no.limitPrice,
          tick: lock.no.tick,
          qtyIncrement: lock.no.qtyIncrement,
          reason: `pair_lock_no(sum=${lock.sumAsk.toFixed(4)},edge=${(lock.edge * 100).toFixed(2)}%)`,
          cooldowns,
        });
        availCash -= clipQty * lock.sumAsk;
        activeOpenCount += 2;
      }
    }
  }

  // 5. Execute staged favorite-carry clips if drawdown brake is Green.
  let clipsSentThisCycle = 0;
  const maxClipsPerCycle = 6;

  if (brake.level === 'green') {
    for (const t of plan.targets) {
      if (clipsSentThisCycle >= maxClipsPerCycle) break;
      if (activeOpenCount >= 45) break;
      if (availCash < cfg.clipUsdMin) break;

      if (t.execMode === 'marketable' && utcMode.blockTaker) continue;
      if (t.execMode === 'passive' && utcMode.pullPassive) continue;

      const heldVal = positions.get(t.symbol)?.marketValue || 0;
      const pendingVal = pendingBuyBySymbol.get(t.symbol) || 0;
      const gapUsd = t.targetNotional - (heldVal + pendingVal);
      if (gapUsd < Math.max(cfg.clipUsdMin, equity * cfg.topUpGapFrac)) continue;

      // Space consecutive clips on the same symbol by >= 70s to respect predicted.gg's 1-minute volume_cap window.
      if (nowMs - (ctx.lastBuyAt.get(t.symbol) || 0) < 70_000) continue;

      // For passive orders, allow placing up to 1 full clip at bid+tick if no pending order exists on this symbol.
      if (t.execMode === 'passive' && pendingVal > 0) continue;

      const depthBound = t.execMode === 'marketable' ? t.askDepth2TickUsd * cfg.maxBookSharePerClip : cfg.clipUsdMax;
      const clipUsd = Math.min(gapUsd, cfg.clipUsdMax, depthBound, availCash, equity * 0.018);
      if (clipUsd < cfg.clipUsdMin) continue;

      const rawQty = clipUsd / t.entryPrice;
      if (rawQty < t.minQty) continue;

      const accepted = await submitLimitOrder(state, commit8, apiKey, {
        symbol: t.symbol,
        side: 'buy',
        qty: rawQty,
        limitPrice: t.entryPrice,
        tick: t.tick,
        qtyIncrement: t.qtyIncrement,
        reason: `carry_${t.execMode}(ret=${(t.netDiscount * 100).toFixed(2)}%,cl=${t.cluster})`,
        cooldowns,
      });
      if (accepted) {
        ctx.lastBuyAt.set(t.symbol, nowMs);
        availCash -= clipUsd;
        activeOpenCount += 1;
        clipsSentThisCycle += 1;
      }
    }
  }

  const totalPosVal = [...positions.values()].reduce((s, p) => s + p.marketValue, 0);
  console.log(
    `[${new Date().toISOString()}] CYCLE eq=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} ` +
      `exp=${((totalPosVal / equity) * 100).toFixed(1)}% pos=${positions.size} openOrd=${activeOpenCount} ` +
      `targets=${plan.targets.length} brake=${brake.level}(dd=${(brake.dd * 100).toFixed(3)}%) clips=${clipsSentThisCycle}`,
  );
  logEvent({
    action: 'cycle',
    equity: Number(equity.toFixed(2)),
    cash: Number(cash.toFixed(2)),
    exposurePct: Number(((totalPosVal / equity) * 100).toFixed(2)),
    positions: positions.size,
    openOrders: activeOpenCount,
    targets: plan.targets.length,
    brake: brake.level,
    ddPct: Number((brake.dd * 100).toFixed(4)),
    clipsSent: clipsSentThisCycle,
  });
}

async function main() {
  const creds = readCredentials();
  const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key;
  if (!apiKey) throw new Error('Missing predicted.gg API key (CT_API_KEY or credentials file)');

  const commit8 = resolveCommit8();
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC || '45'));
  const runOnce = process.env.ONCE === '1';
  const state = loadBotState();

  const ctx = {
    apiKey,
    commit8,
    state,
    cfg: DEFAULT_CONFIG,
    cooldowns: new Map(),
    strikeCounts: new Map(),
    lastBuyAt: new Map(),
    catalog: null,
    catalogAt: 0,
    symbolMeta: new Map(),
  };

  console.log(
    `[${new Date().toISOString()}] Starting Solstice Odds Desk live bot ` +
      `(handle=${creds.handle || 'env'}, commit8=${commit8}, poll=${pollSec}s, once=${runOnce})`,
  );

  while (true) {
    if (Date.now() > RACE_DEADLINE_MS + 15 * 60_000) {
      console.log(`[${new Date().toISOString()}] Race deadline passed; shutting down cleanly.`);
      break;
    }
    try {
      await runLiveCycle(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      logEvent({ action: 'error', message: err.message });
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
