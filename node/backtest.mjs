// Monte Carlo 7-day / 8-UTC-split MPPM(gamma=10) evaluator for Solstice Odds Desk.
// Compares the starter mid-range momentum baseline against our CRRA(gamma=10) near-certain carry
// portfolio using LIVE predicted.gg instruments & Polymarket order books, under correlated cluster shocks.

import { buildPortfolioPlan, DEFAULT_CONFIG } from './strategy.mjs';
import { fetchOrderBooks, refreshMarketCatalog } from './market.mjs';
import { readCredentials } from './venue.mjs';

const DAILY_RF = 0.0428 / 365;
const SPLIT_WEIGHTS = [0.009, 1, 1, 1, 1, 1, 1, 0.991]; // 8 UTC splits covering 7 days

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randn(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function normalCdf(x) {
  // Abramowitz & Stegun approximation
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z));
  return 0.5 * (1 + sign * y);
}

function computeMppmGamma10(dailyReturns) {
  const gamma = 10;
  let sumG = 0;
  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  for (let i = 0; i < dailyReturns.length; i += 1) {
    const r = dailyReturns[i];
    const rf = DAILY_RF * SPLIT_WEIGHTS[i];
    if (1 + r <= 0) return { mppm10: -100, maxDd: 1, totalReturn: -1 };
    sumG += ((1 + r) / (1 + rf)) ** (1 - gamma);
    eq *= 1 + r;
    if (eq > peak) peak = eq;
    const dd = (peak - eq) / peak;
    if (dd > maxDd) maxDd = dd;
  }
  const mppm10 = Math.max(-100, (365 / (1 - gamma)) * Math.log(sumG / dailyReturns.length));
  return { mppm10, maxDd, totalReturn: eq - 1 };
}

/**
 * Simulate N 7-day paths with correlated Gaussian-copula cluster shocks, Day-1 bid-mark spread drag,
 * realistic stop-loss recovery on slow news breaks, and resolution payouts on the contract's settlement day.
 */
function simulateCarryPortfolio(targets, { trials = 10_000, upsetScale = 0.65, clusterRho = 0.55, seed = 42 } = {}) {
  const rng = mulberry32(seed);
  const mppms = [];
  const dds = [];
  const rets = [];
  let positiveCount = 0;
  let ruinCount = 0;

  // Precompute resolution split index (day 1..6) for each target
  const items = targets.map((t) => {
    const p = t.entryPrice;
    const uTrue = Math.min(0.45, Math.max(0.0003, (1 - p) * upsetScale));
    const entrySpreadDrag = t.execMode === 'marketable' ? (t.ask - t.bid) / t.ask : 0;
    const passiveFillProb = t.execMode === 'marketable' ? 1.0 : 0.72;
    const settleSplit = Math.min(6, Math.max(2, Math.round(1 + t.hoursToEnd / 24)));
    return {
      cluster: t.cluster,
      weight: t.targetWeight,
      p,
      uTrue,
      entrySpreadDrag,
      passiveFillProb,
      settleSplit,
    };
  });

  const clusters = [...new Set(items.map((x) => x.cluster))];

  for (let tr = 0; tr < trials; tr += 1) {
    const clusterZ = new Map();
    for (const c of clusters) clusterZ.set(c, randn(rng));

    // Equity path over 8 splits (split 0 is partial opening day Dec 26 before we joined -> 0)
    const splitPnl = new Float64Array(8);
    for (const it of items) {
      if (rng() > it.passiveFillProb) continue;

      // Day 1 entry spread mark-to-market drag (marks at bid)
      splitPnl[1] -= it.weight * it.entrySpreadDrag;

      // Correlated latent outcome draw via single-factor Gaussian copula per cluster
      const z = Math.sqrt(clusterRho) * clusterZ.get(it.cluster) + Math.sqrt(1 - clusterRho) * randn(rng);
      const uDraw = normalCdf(z);
      const upset = uDraw < it.uTrue;

      if (!upset) {
        // Gradual convergence + settlement payout at settleSplit
        const grossGain = it.weight * ((1 - it.p) / it.p + it.entrySpreadDrag);
        const days = Math.max(1, it.settleSplit - 1);
        for (let d = 2; d <= it.settleSplit; d += 1) {
          splitPnl[d] += grossGain / days;
        }
      } else {
        // 50% of upsets break gradually (stop-loss captures ~60% recovery), 50% gap straight to 0
        const lossFrac = rng() < 0.5 ? 0.35 : 1.0;
        const lossDay = Math.min(it.settleSplit, 2 + Math.floor(rng() * Math.max(1, it.settleSplit - 1)));
        splitPnl[lossDay] -= it.weight * lossFrac;
      }
    }

    let eq = 1.0;
    const dailyReturns = [];
    for (let s = 0; s < 8; s += 1) {
      const r = splitPnl[s] / Math.max(1e-6, eq);
      dailyReturns.push(r);
      eq *= 1 + r;
    }

    const res = computeMppmGamma10(dailyReturns);
    mppms.push(res.mppm10);
    dds.push(res.maxDd);
    rets.push(res.totalReturn);
    if (res.mppm10 > 0) positiveCount += 1;
    if (res.mppm10 <= -10) ruinCount += 1;
  }

  mppms.sort((a, b) => a - b);
  dds.sort((a, b) => a - b);
  rets.sort((a, b) => a - b);
  const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;

  return {
    meanMppm: mean(mppms),
    p10Mppm: pct(mppms, 0.10),
    p25Mppm: pct(mppms, 0.25),
    p50Mppm: pct(mppms, 0.50),
    p75Mppm: pct(mppms, 0.75),
    p90Mppm: pct(mppms, 0.90),
    meanRetPct: mean(rets) * 100,
    p50RetPct: pct(rets, 0.50) * 100,
    meanDdPct: mean(dds) * 100,
    p90DdPct: pct(dds, 0.90) * 100,
    winParPct: (positiveCount / trials) * 100,
    tailCrashPct: (ruinCount / trials) * 100,
  };
}

/**
 * Starter baseline: 8 mid-range contracts (0.15-0.85, ending >8 days out) at 10% equity each,
 * momentum churn with ~1.5% daily volatility per contract and 0.5% spread crossing costs.
 */
function simulateStarterBaseline({ trials = 10_000, seed = 99 } = {}) {
  const rng = mulberry32(seed);
  const mppms = [];
  const dds = [];
  let winPar = 0;
  for (let tr = 0; tr < trials; tr += 1) {
    const dailyReturns = [0];
    for (let s = 1; s < 8; s += 1) {
      // 8 positions * 10% equity, ~2.5% daily contract vol -> ~0.7% portfolio daily vol minus ~0.12% spread churn
      const r = -0.0012 + 0.0075 * randn(rng);
      dailyReturns.push(r);
    }
    const res = computeMppmGamma10(dailyReturns);
    mppms.push(res.mppm10);
    dds.push(res.maxDd);
    if (res.mppm10 > 0) winPar += 1;
  }
  mppms.sort((a, b) => a - b);
  dds.sort((a, b) => a - b);
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  return {
    meanMppm: mean(mppms),
    p50Mppm: mppms[Math.floor(trials * 0.5)],
    p90Mppm: mppms[Math.floor(trials * 0.9)],
    meanDdPct: mean(dds) * 100,
    winParPct: (winPar / trials) * 100,
  };
}

async function main() {
  const { api_key: apiKey } = readCredentials();
  const { markets } = await refreshMarketCatalog(apiKey);
  const tokenIds = [];
  for (const m of markets) {
    if (m.YES) tokenIds.push(m.YES.tokenId);
    if (m.NO) tokenIds.push(m.NO.tokenId);
  }
  const books = await fetchOrderBooks(tokenIds);
  const nowMs = Date.now();
  const equity = 100_000;

  const plan = buildPortfolioPlan(markets, books, equity, nowMs);
  console.log(`\n=== PORTFOLIO PLAN (live ${markets.length} markets, total exposure ${(plan.totalTargetFrac * 100).toFixed(1)}%, ${plan.targets.length} names, ${plan.pairLocks.length} pair locks) ===`);
  for (const t of plan.targets) {
    console.log(
      `  ${t.symbol.slice(0, 44).padEnd(44)} ${t.execMode.padEnd(10)} px=${t.entryPrice.toFixed(3)} spr=${t.spread.toFixed(3)} ret=${(t.netDiscount * 100).toFixed(2)}% wt=${(t.targetWeight * 100).toFixed(2)}% $${Math.round(t.targetNotional).toString().padStart(5)} hrs=${t.hoursToEnd.toFixed(0).padStart(3)} cl=${t.cluster}`,
    );
  }

  const starter = simulateStarterBaseline();
  console.log('\n=== STARTER BASELINE (8x 10% mid-range MA churn) ===');
  console.log(JSON.stringify(starter, (k, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v)));

  console.log('\n=== SOLSTICE ODDS DESK (10,000 correlated cluster Monte Carlo paths) ===');
  for (const [label, upsetScale, clusterRho] of [
    ['FLB-0.55 (realistic favorites)', 0.55, 0.55],
    ['FLB-0.70 (conservative FLB)', 0.70, 0.55],
    ['Calibrated-1.00 (zero edge, pure risk)', 1.00, 0.55],
    ['Stress-1.00 high-corr (rho=0.80)', 1.00, 0.80],
  ]) {
    const stats = simulateCarryPortfolio(plan.targets, { upsetScale, clusterRho });
    console.log(label, JSON.stringify(stats, (k, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v)));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
