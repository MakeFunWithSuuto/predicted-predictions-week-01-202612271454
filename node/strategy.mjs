// Core quantitative strategy engine for Solstice Odds Desk (predicted-predictions-week-01).
// Combines:
//   1. Sum-to-1 parity pair-lock arbitrage (YES + NO < 1.00 inside the race window)
//   2. Window-resolving near-certain favorite carry sized via CRRA(gamma=10) utility + tail/cluster caps
//   3. Passive-first limit execution vs tight-spread marketable clips, UTC-midnight spread guard, and 4 risk brakes

import { SAFE_END_CUTOFF_MS, quantizeDown } from './market.mjs';

export const DEFAULT_CONFIG = {
  gamma: 10,
  // Window & liquidity filters
  minHoursToEnd: 0.5,
  minVolume24h: 12_000,
  minBidDepth5TickUsd: 1_800,
  minAskDepth2TickUsd: 80,
  // Price & yield bands for favorite carry
  minFavAsk: 0.920,
  maxFavAsk: 0.9985,
  minTakerDiscount: 0.0018, // 18 bps minimum gross carry to cross ask
  minPassiveDiscount: 0.0018, // 18 bps minimum gross carry for resting maker bid
  maxTakerSpread: 0.0025, // never cross a spread wider than 25 bps
  maxPassiveSpread: 0.020, // passive bids allowed inside spreads up to 2.0 cents
  minTakerDiscountToSpread: 1.8, // discount must be >= 1.8x spread to cross ask
  // Pair-lock parity arb thresholds & bid-mark gate
  maxPairAskSum: 0.997, // >= 30 bps locked riskless edge
  maxPairMakerTakerSum: 0.998, // (bid_A + tick) + ask_B <= 0.998
  maxPairMtmHit: 0.003, // never accept > 30 bps initial bid-mark drag on a multi-day pair lock
  maxPairLockFrac: 0.10, // up to 10% equity per riskless pair lock
  // Sizing & portfolio caps (CRRA gamma=10 disciplined for 45-68% steady deployment)
  crraFractionHaircut: 0.75,
  maxTotalExposureFrac: 0.72,
  maxClusterGrossFrac: 0.18,
  maxClusterSub985Frac: 0.060, // correlated sub-0.985 cluster cap (e.g. Cuba / AI leaderboard)
  maxClusterRiskBudget: 0.0028, // sum(weight * (1 - price)) <= 28 bps per cluster
  // Execution staging
  clipUsdMin: 350,
  clipUsdMax: 1_800,
  maxBookSharePerClip: 0.30, // never eat more than 30% of top-2-tick ask depth in one clip
  topUpGapFrac: 0.0035, // skip top-up if remaining gap < 0.35% equity
  // 3-tier UTC-day drawdown brakes (Yellow / Orange / Red)
  yellowDrawdownFrac: 0.0020, // freeze new directional buys at -0.20% intraday DD
  orangeDrawdownFrac: 0.0050, // cancel resting bids & trim directional exposure <= 35%
  redDrawdownFrac: 0.0080, // de-risk directional book <= 20% until next UTC day
  // Cross-book shock stop & UTC midnight blackout
  stopMinDropAbs: 0.028, // minimum confirmed cross-book repricing drop
  stopUpsetMultiple: 1.5, // drop >= 1.5 * (1 - entryPrice)
  stopConfirmTicks: 2, // require 2 consecutive cycles (~60-90s)
  utcBlackoutStartMin: 22 * 60 + 30, // 22:30Z: stop crossing spreads before 00:00Z split
  utcBlackoutEndMin: 5, // 00:05Z: resume normal deployment
  utcPassivePullStartMin: 23 * 60 + 45, // 23:45Z: pull resting bids on thin books before snapshot
};

/**
 * Estimate conservative true upset probability with an irreducible oracle/tail floor.
 */
export function conservativeUpsetProb(price) {
  const impliedUpset = Math.max(0.0005, 1 - price);
  if (price >= 0.994) return 0.0005 + 0.35 * impliedUpset;
  if (price >= 0.985) return 0.0008 + 0.42 * impliedUpset;
  if (price >= 0.970) return 0.0012 + 0.48 * impliedUpset;
  return 0.0015 + 0.55 * impliedUpset;
}

/**
 * Exact CRRA(gamma=10) optimal fraction for a binary contract priced at `price`,
 * bounded by tight single-name tail caps so no single upset can ruin 8-day MPPM(10).
 */
export function crraFavoriteWeight(price, spread = 0.001, cfg = DEFAULT_CONFIG) {
  const p = Math.max(0.5, Math.min(0.999, price));
  const qUpset = conservativeUpsetProb(p);
  const qWin = 1 - qUpset;
  const edge = qWin - p;
  if (edge <= 0) return 0;

  const oddsRatio = (qWin * (1 - p)) / (qUpset * p);
  const k = oddsRatio ** (1 / cfg.gamma);
  const netWinRatio = (1 - p) / p;
  const fExact = (k - 1) / (k + netWinRatio);
  const scaled = Math.max(0, fExact * cfg.crraFractionHaircut);

  // Daily MTM bid-drawdown cap: keep single-name adverse bid move small.
  const stressMove = Math.max(0.25 * (1 - p), 2 * spread, 0.004);
  const mtmCap = (0.0010 * p) / stressMove;

  // Hard single-name resolution tail caps calibrated for 8-day MPPM(gamma=10).
  let tailCap = 0.018;
  if (p >= 0.995) tailCap = 0.068;
  else if (p >= 0.990) tailCap = 0.062;
  else if (p >= 0.980) tailCap = 0.038;
  else if (p >= 0.965) tailCap = 0.030;
  else if (p >= 0.945) tailCap = 0.022;

  return Math.min(scaled, mtmCap, tailCap, 0.25);
}

/**
 * Check UTC midnight blackout windows to prevent unrecovered spread drag right at 00:00:00Z split.
 */
export function getUtcBoundaryMode(nowMs, cfg = DEFAULT_CONFIG) {
  const d = new Date(nowMs);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const pullPassive = mins >= cfg.utcPassivePullStartMin || mins < 2;
  const blockTaker = mins >= cfg.utcBlackoutStartMin || mins < cfg.utcBlackoutEndMin;
  return { blockTaker, pullPassive };
}

/**
 * Evaluate a single binary market for immediate Sum-to-1 pair-lock opportunity (YES_ask + NO_ask <= maxPairAskSum),
 * enforcing the mandatory bid-mark drawdown gate so pair locks never stamp artificial MTM drawdown.
 */
export function detectPairLock(market, books, equity, nowMs, cfg = DEFAULT_CONFIG) {
  if (!market.YES || !market.NO) return null;
  if (!market.YES.tradable || !market.NO.tradable) return null;
  if (market.YES.closeOnly || market.NO.closeOnly) return null;
  if (market.YES.resolutionStatus !== 'open' || market.NO.resolutionStatus !== 'open') return null;
  if (!market.endMs || market.endMs <= nowMs + cfg.minHoursToEnd * 3_600_000 || market.endMs > SAFE_END_CUTOFF_MS) {
    return null;
  }

  const yb = books.get(market.YES.tokenId);
  const nb = books.get(market.NO.tokenId);
  if (!yb || !nb) return null;

  // Parity sanity check: reject broken/stale books
  if (yb.bid + nb.bid < 0.95 || yb.ask + nb.ask > 1.05) return null;

  const yLimit = quantizeDown(yb.ask, market.YES.tick);
  const nLimit = quantizeDown(nb.ask, market.NO.tick);
  const sumAsk = yb.ask + nb.ask;
  const sumBid = yb.bid + nb.bid;
  if (sumAsk > cfg.maxPairAskSum) return null;

  const edge = 1 - sumAsk;
  const mtmHit = sumAsk - sumBid;
  const hoursToEnd = (market.endMs - nowMs) / 3_600_000;
  if (hoursToEnd > 24 && (mtmHit > cfg.maxPairMtmHit || edge < 1.5 * mtmHit)) {
    return null;
  }

  const maxByDepth = Math.min(yb.askQty, nb.askQty) * 0.5;
  const maxByEquity = (equity * cfg.maxPairLockFrac) / sumAsk;
  const qty = Math.min(maxByDepth, maxByEquity);
  const minRequired = Math.max(market.YES.minQty, market.NO.minQty);
  if (qty < minRequired) return null;

  return {
    slug: market.slug,
    cluster: market.cluster,
    edge,
    mtmHit,
    sumAsk,
    qty,
    yes: { symbol: market.YES.symbol, limitPrice: yLimit, tick: market.YES.tick, qtyIncrement: market.YES.qtyIncrement },
    no: { symbol: market.NO.symbol, limitPrice: nLimit, tick: market.NO.tick, qtyIncrement: market.NO.qtyIncrement },
  };
}

/**
 * Evaluate all markets and produce ranked favorite-carry targets with cluster and total-exposure caps applied.
 * Returns { pairLocks, targets, totalTargetFrac }.
 */
export function buildPortfolioPlan(markets, books, equity, nowMs, cooldowns = new Map(), cfg = DEFAULT_CONFIG) {
  const pairLocks = [];
  const rawCandidates = [];

  for (const market of markets) {
    const lock = detectPairLock(market, books, equity, nowMs, cfg);
    if (lock) pairLocks.push(lock);

    if (!market.endMs) continue;
    const hoursToEnd = (market.endMs - nowMs) / 3_600_000;
    if (hoursToEnd < cfg.minHoursToEnd || market.endMs > SAFE_END_CUTOFF_MS) continue;
    if (market.volume24h < cfg.minVolume24h) continue;

    for (const leg of [market.YES, market.NO]) {
      if (!leg || !leg.tradable || leg.closeOnly || leg.resolutionStatus !== 'open') continue;
      if ((cooldowns.get(leg.symbol) || 0) > nowMs) continue;

      const book = books.get(leg.tokenId);
      if (!book) continue;
      if (book.ask < cfg.minFavAsk || book.ask > cfg.maxFavAsk) continue;
      if (book.bidDepth5TickUsd < cfg.minBidDepth5TickUsd) continue;
      if (book.spread > cfg.maxPassiveSpread) continue;

      const tickNum = Number(leg.tick) || 0.001;
      const askDiscount = (1 - book.ask) / book.ask;

      // Decide execution mode: tight-spread marketable limit vs passive maker limit inside the spread.
      // For ultra-high-price contracts (>= 0.9965), enter passively at bid so spread never consumes half the carry.
      // For 0.990-0.9965 with 1-tick spread, marketable limit at ask fills immediately with >= 3.5x carry/spread ratio.
      const canCrossAsk =
        book.ask <= 0.9965 &&
        book.spread <= Math.max(cfg.maxTakerSpread, tickNum * 1.5) &&
        askDiscount >= cfg.minTakerDiscount &&
        askDiscount >= book.spread * cfg.minTakerDiscountToSpread &&
        book.askDepth2TickUsd >= cfg.minAskDepth2TickUsd;

      let execMode = 'passive';
      let entryPrice = quantizeDown(
        book.spread >= tickNum * 2 - 1e-9 ? book.bid + tickNum : book.bid,
        leg.tick,
      );
      if (entryPrice >= book.ask - 1e-9) {
        entryPrice = quantizeDown(book.bid, leg.tick);
      }

      if (canCrossAsk) {
        execMode = 'marketable';
        entryPrice = quantizeDown(book.ask, leg.tick);
      } else {
        const passiveDiscount = (1 - entryPrice) / entryPrice;
        if (passiveDiscount < cfg.minPassiveDiscount || entryPrice < cfg.minFavAsk - 0.015) {
          continue;
        }
      }

      const netDiscount = (1 - entryPrice) / entryPrice;
      const daysToEnd = Math.max(0.5, hoursToEnd / 24);
      const rawWeight = crraFavoriteWeight(entryPrice, book.spread, cfg);
      if (rawWeight <= 0.002) continue;

      // Exact CRRA-10 daily certainty-equivalent yield.
      // Note: spread hit on entry is paid once, whereas resolution pays $1.00 with zero exit spread.
      const qUpset = conservativeUpsetProb(entryPrice);
      const entrySpreadHit = execMode === 'marketable' ? (book.ask - book.bid) / book.ask : Math.max(0, (entryPrice - book.bid) / entryPrice);
      const ceNum = (1 - qUpset) * (1 + rawWeight * netDiscount) ** -9 + qUpset * (1 - rawWeight) ** -9;
      const ceGross = (-1 / (9 * rawWeight)) * Math.log(Math.max(1e-9, ceNum));
      const ceNet = ceGross - 0.65 * entrySpreadHit;
      if (ceNet <= 0.00025) continue;

      // Rank by risk-normalized certainty velocity so 0.975-0.996 clean favorites beat noisy 0.92 names inside a cluster.
      const impliedUpset = Math.max(0.003, 1 - entryPrice);
      const score = (ceNet / (daysToEnd + 0.35)) / (impliedUpset ** 0.75);

      rawCandidates.push({
        symbol: leg.symbol,
        slug: market.slug,
        side: leg.side,
        cluster: market.cluster,
        tokenId: leg.tokenId,
        oppTokenId: leg.side === 'YES' ? market.NO?.tokenId : market.YES?.tokenId,
        tick: leg.tick,
        qtyIncrement: leg.qtyIncrement,
        minQty: leg.minQty,
        hoursToEnd,
        volume24h: market.volume24h,
        bid: book.bid,
        ask: book.ask,
        spread: book.spread,
        askDepth2TickUsd: book.askDepth2TickUsd,
        bidDepth5TickUsd: book.bidDepth5TickUsd,
        execMode,
        entryPrice,
        netDiscount,
        ceNet,
        rawWeight,
        score,
      });
    }
  }

  // Sort highest capital-velocity risk-adjusted carry first.
  rawCandidates.sort((a, b) => b.score - a.score);

  const clusterGross = new Map();
  const clusterSub985 = new Map();
  const clusterRisk = new Map();
  const seenSlugs = new Set();
  let totalWeight = 0;
  const targets = [];

  for (const cand of rawCandidates) {
    // Never buy both sides via directional carry (pair locks are handled separately).
    if (seenSlugs.has(cand.slug)) continue;
    const remTotal = cfg.maxTotalExposureFrac - totalWeight;
    if (remTotal <= 0.003) break;

    const cGross = clusterGross.get(cand.cluster) || 0;
    const cSub = clusterSub985.get(cand.cluster) || 0;
    const cRisk = clusterRisk.get(cand.cluster) || 0;

    const remClusterGross = cfg.maxClusterGrossFrac - cGross;
    const isSub985 = cand.entryPrice < 0.985;
    const remClusterSub = isSub985 ? cfg.maxClusterSub985Frac - cSub : remClusterGross;
    const unitRisk = Math.max(0.004, 1 - cand.entryPrice);
    const remClusterByRisk = (cfg.maxClusterRiskBudget - cRisk) / unitRisk;

    const allowed = Math.min(cand.rawWeight, remTotal, remClusterGross, remClusterSub, remClusterByRisk);
    if (allowed < 0.004) continue;

    seenSlugs.add(cand.slug);
    totalWeight += allowed;
    clusterGross.set(cand.cluster, cGross + allowed);
    if (isSub985) clusterSub985.set(cand.cluster, cSub + allowed);
    clusterRisk.set(cand.cluster, cRisk + allowed * unitRisk);

    targets.push({
      ...cand,
      targetWeight: allowed,
      targetNotional: allowed * equity,
    });
  }

  return {
    pairLocks,
    targets,
    totalTargetFrac: totalWeight,
  };
}

/**
 * Evaluate whether an open directional position has suffered a confirmed cross-book information shock
 * AND whether selling/trimming strictly improves CRRA(gamma=10) expected utility vs holding.
 */
export function evaluatePositionStop(position, ownBook, oppBook, equity, strikeCounts, cfg = DEFAULT_CONFIG) {
  if (!ownBook || position.qty <= 0 || position.avgCost <= 0 || equity <= 0) {
    strikeCounts.delete(position.symbol);
    return { action: 'hold', trimFrac: 0, reason: '' };
  }

  // Never panic sell a contract that is already virtually settled (bid >= 0.991).
  if (ownBook.bid >= 0.991) {
    strikeCounts.delete(position.symbol);
    return { action: 'hold', trimFrac: 0, reason: '' };
  }

  const p0 = position.avgCost;
  const impliedUpsetAtEntry = Math.max(0.005, 1 - p0);
  const shockThreshold = Math.max(cfg.stopMinDropAbs, impliedUpsetAtEntry * cfg.stopUpsetMultiple);

  // Cross-book confirmation: reject thin-book bid flickers unless BOTH own ask AND opposite bid moved!
  const ownAskDrop = p0 - ownBook.ask;
  const oppImpliedOwn = oppBook ? 1 - oppBook.bid : ownBook.mid;
  const oppConfirmedDrop = p0 - oppImpliedOwn;

  const confirmedShock = ownAskDrop >= shockThreshold && oppConfirmedDrop >= shockThreshold;
  if (!confirmedShock) {
    strikeCounts.delete(position.symbol);
    return { action: 'hold', trimFrac: 0, reason: '' };
  }

  const nextCount = (strikeCounts.get(position.symbol) || 0) + 1;
  strikeCounts.set(position.symbol, nextCount);
  if (nextCount < cfg.stopConfirmTicks) {
    return { action: 'hold', trimFrac: 0, reason: `shock_warn(${nextCount}/${cfg.stopConfirmTicks})` };
  }

  // Exact CRRA(gamma=10) sell-vs-hold inequality: sell/trim iff locking in current bid beats holding variance.
  const qFair = Math.max(
    0.02,
    Math.min(0.98, oppBook ? Math.min(ownBook.mid, 1 - oppBook.mid) : ownBook.mid),
  );
  const bExit = ownBook.bid;
  const w = Math.min(0.25, (position.qty * p0) / equity);
  const gWin = (1 - p0) / p0;
  const lNow = Math.max(0, w * ((p0 - bExit) / p0));

  const sellUtilityCost = (1 - lNow) ** -9;
  const holdUtilityCost = qFair * (1 + w * gWin) ** -9 + (1 - qFair) * (1 - w) ** -9;

  if (sellUtilityCost < holdUtilityCost) {
    // If position is still meaningful, trim 50% first when qFair >= 0.60, or full exit if collapsing below 0.60.
    const trimFrac = qFair < 0.60 || position.qty * bExit < 600 ? 1.0 : 0.5;
    return {
      action: trimFrac >= 1.0 ? 'exit' : 'trim',
      trimFrac,
      reason: `crra10_stop(p0=${p0.toFixed(3)},q=${qFair.toFixed(3)},bid=${bExit.toFixed(3)},w=${(w * 100).toFixed(2)}%)`,
    };
  }

  return {
    action: 'hold',
    trimFrac: 0,
    reason: `crra10_hold(q=${qFair.toFixed(3)},bid=${bExit.toFixed(3)},spread_too_wide)`,
  };
}
