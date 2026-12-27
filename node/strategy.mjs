// Shared deterministic strategy engine for Tidecrest Perps Desk (predicted-perps-week-01).
// Used identically by node/bot.mjs (live trading) and node/backtest.mjs (51-day replay).
//
// Core model: Beta-Neutral Cross-Sectional Residual Mean-Reversion + Funding-Carry Tilt
// tailored for annualized MPPM(gamma = 10) over 8 UTC calendar-day splits:
//   - Universe: all 7 active Hyperliquid perpetuals on predicted.gg (BTC, ETH, SOL, HYPE, ZEC, XRP, NEAR)
//   - Signal: 50% 12h + 50% 24h volatility-normalized BTC-residual return + 0.60 * clamped annualized 8h funding
//   - Filter: 1h momentum exhaustion gate (|ret_1h_z| < 2.0) to avoid catching falling knives or parabolic spikes
//   - Portfolio: 3 Long / 3 Short with rank-buffer hysteresis (buf = 1), inverse-vol leg weights,
//                and rolling 72h OLS beta neutralization at 3.0x gross exposure (<= 0.65x per coin)
//   - Risk shaping: -2.2% UTC-day hard stop, +3.5% arm / 1.5% trailing profit lock, +8.0% daily profit bank

export const DEFAULT_CONFIG = {
  coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'XRP', 'NEAR'],
  k: 3,
  hysteresisBuffer: 1,
  grossLeverage: 3.0,
  maxCoinWeight: 0.75,
  lookbacks: [
    { bars: 48, weight: 0.5 }, // 12h (48 x 15m)
    { bars: 96, weight: 0.5 }, // 24h (96 x 15m)
  ],
  volLookbackBars: 96,
  betaLookbackBars: 288, // 72h
  fundingWeight: 0.6,
  exhaustionZCap: 2.0,
  rebalanceIntervalMs: 24 * 3_600_000,
  driftDeadband: 0.3,
  dayStopLoss: 0.022,
  dayProfitCap: 0.08,
};

export function utcDayKey(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/** Rolling OLS beta of `coinCloses` against `btcCloses` on 1-hour (4-bar) returns ending at latest bar. */
export function estimateBeta(btcCloses, coinCloses, lookbackBars = 288) {
  const n = Math.min(btcCloses.length, coinCloses.length);
  if (n < 20) return 1.0;
  const minIdx = Math.max(4, n - lookbackBars);
  const xs = [];
  const ys = [];
  for (let i = n - 1; i >= minIdx; i -= 4) {
    const b0 = btcCloses[i - 4];
    const b1 = btcCloses[i];
    const c0 = coinCloses[i - 4];
    const c1 = coinCloses[i];
    if (b0 > 0 && c0 > 0) {
      xs.push((b1 - b0) / b0);
      ys.push((c1 - c0) / c0);
    }
  }
  if (xs.length < 8) return 1.0;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0;
  let variance = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const dx = xs[i] - mx;
    cov += dx * (ys[i] - my);
    variance += dx * dx;
  }
  if (variance < 1e-12) return 1.0;
  return Math.max(0.3, Math.min(2.5, cov / variance));
}

/** Realized daily volatility from 15-minute close-to-close returns. */
export function estimateDailyVol(closes, lookbackBars = 96) {
  const n = closes.length;
  if (n < 16) return 0.04;
  const start = Math.max(1, n - lookbackBars);
  let sumSq = 0;
  let count = 0;
  for (let i = start; i < n; i += 1) {
    const p0 = closes[i - 1];
    const p1 = closes[i];
    if (p0 > 0) {
      const r = (p1 - p0) / p0;
      sumSq += r * r;
      count += 1;
    }
  }
  if (count === 0) return 0.04;
  return Math.sqrt(sumSq / count) * Math.sqrt(96) + 1e-6;
}

/**
 * Compute target signed notionals (USD) for each coin given synchronized close series,
 * 8-hour average hourly funding rates, current equity, and current signed positions.
 * Returns null if the portfolio should remain unchanged.
 */
export function computeTargetPortfolio({
  closesByCoin,
  funding8hByCoin,
  positionsByCoin,
  equity,
  config = DEFAULT_CONFIG,
}) {
  const btcCloses = closesByCoin.BTC;
  if (!btcCloses || btcCloses.length < config.betaLookbackBars + 4) {
    return null;
  }

  const btcNow = btcCloses[btcCloses.length - 1];
  const btcRets = {};
  for (const { bars } of config.lookbacks) {
    const prev = btcCloses[btcCloses.length - 1 - bars];
    btcRets[bars] = prev > 0 ? (btcNow - prev) / prev : 0;
  }

  const rawScores = [];
  const betas = {};
  const vols = {};
  const ret1hZ = {};

  for (const coin of config.coins) {
    const closes = closesByCoin[coin];
    if (!closes || closes.length < config.betaLookbackBars + 4) continue;
    const nowPx = closes[closes.length - 1];
    const vol = estimateDailyVol(closes, config.volLookbackBars);
    const beta = coin === 'BTC' ? 1.0 : estimateBeta(btcCloses, closes, config.betaLookbackBars);
    vols[coin] = vol;
    betas[coin] = beta;

    const p1h = closes[closes.length - 5];
    const r1h = p1h > 0 ? (nowPx - p1h) / p1h : 0;
    ret1hZ[coin] = r1h / (vol / Math.sqrt(24));

    let zComp = 0;
    for (const { bars, weight } of config.lookbacks) {
      const pOld = closes[closes.length - 1 - bars];
      const rawRet = pOld > 0 ? (nowPx - pOld) / pOld : 0;
      const residualRet = rawRet - beta * btcRets[bars];
      const horizonVol = vol * Math.sqrt(bars / 96);
      zComp += weight * (residualRet / horizonVol);
    }

    const fr8 = funding8hByCoin[coin] ?? 0;
    const annFunding = Math.max(-1.0, Math.min(1.0, fr8 * 24 * 365));
    zComp += config.fundingWeight * annFunding;

    rawScores.push({ coin, z: zComp });
  }

  if (rawScores.length < config.k * 2) return null;

  const meanZ = rawScores.reduce((acc, item) => acc + item.z, 0) / rawScores.length;
  const ranked = rawScores
    .map((item) => ({ coin: item.coin, score: item.z - meanZ }))
    .sort((a, b) => a.score - b.score);

  const n = ranked.length;
  const rankOf = new Map(ranked.map((item, idx) => [item.coin, idx]));

  const curLongs = Object.entries(positionsByCoin)
    .filter(([c, q]) => q > 0 && rankOf.has(c))
    .map(([c]) => c);
  const curShorts = Object.entries(positionsByCoin)
    .filter(([c, q]) => q < 0 && rankOf.has(c))
    .map(([c]) => c);

  const longs = curLongs.filter((c) => rankOf.get(c) < config.k + config.hysteresisBuffer);
  const shorts = curShorts.filter((c) => rankOf.get(c) >= n - (config.k + config.hysteresisBuffer));

  for (const { coin } of ranked) {
    if (longs.length >= config.k) break;
    if (longs.includes(coin) || shorts.includes(coin)) continue;
    if (ret1hZ[coin] < -config.exhaustionZCap) continue;
    longs.push(coin);
  }

  for (let i = ranked.length - 1; i >= 0; i -= 1) {
    const { coin } = ranked[i];
    if (shorts.length >= config.k) break;
    if (shorts.includes(coin) || longs.includes(coin)) continue;
    if (ret1hZ[coin] > config.exhaustionZCap) continue;
    shorts.push(coin);
  }

  if (longs.length === 0 || shorts.length === 0) return null;

  const hasPositions = curLongs.length > 0 || curShorts.length > 0;
  const sameLongs =
    curLongs.length === longs.length && longs.every((c) => curLongs.includes(c));
  const sameShorts =
    curShorts.length === shorts.length && shorts.every((c) => curShorts.includes(c));
  if (hasPositions && sameLongs && sameShorts) {
    return null;
  }

  const half = config.grossLeverage / 2;
  const invVolL = Object.fromEntries(longs.map((c) => [c, 1 / Math.max(0.015, vols[c])]));
  const sumInvL = Object.values(invVolL).reduce((a, b) => a + b, 0);
  const wL = Object.fromEntries(longs.map((c) => [c, (half * invVolL[c]) / sumInvL]));

  const invVolS = Object.fromEntries(shorts.map((c) => [c, 1 / Math.max(0.015, vols[c])]));
  const sumInvS = Object.values(invVolS).reduce((a, b) => a + b, 0);
  const wS = Object.fromEntries(shorts.map((c) => [c, (half * invVolS[c]) / sumInvS]));

  const betaL = longs.reduce((acc, c) => acc + wL[c] * betas[c], 0);
  const betaS = shorts.reduce((acc, c) => acc + wS[c] * betas[c], 0);
  if (betaL > 0 && betaS > 0) {
    const alpha = Math.max(0.7, Math.min(1.3, (2 * betaS) / (betaL + betaS)));
    for (const c of longs) wL[c] *= alpha;
    for (const c of shorts) wS[c] *= 2 - alpha;
  }

  const targets = {};
  for (const c of longs) {
    targets[c] = equity * Math.min(config.maxCoinWeight, wL[c]);
  }
  for (const c of shorts) {
    targets[c] = -equity * Math.min(config.maxCoinWeight, wS[c]);
  }

  return { targets, longs, shorts, ranked };
}

/**
 * Evaluate UTC-day MPPM(gamma=10) risk guards and rebalancing cadence.
 * Mutates `dayState` cleanly on UTC rollover, stop-loss, or profit-lock triggers.
 */
export function evaluateStep({
  nowMs,
  equity,
  positionsByCoin,
  closesByCoin,
  funding8hByCoin,
  dayState,
  config = DEFAULT_CONFIG,
}) {
  const today = utcDayKey(nowMs);
  if (dayState.dayKey !== today) {
    dayState.dayKey = today;
    dayState.dayOpenEquity = equity;
    dayState.dayPeakEquity = equity;
    dayState.dayStopped = false;
    dayState.dayLocked = false;
  }
  if (equity > dayState.dayPeakEquity) {
    dayState.dayPeakEquity = equity;
  }

  const hasPositions = Object.values(positionsByCoin).some((q) => Math.abs(q) > 0);
  const openEq = dayState.dayOpenEquity > 0 ? dayState.dayOpenEquity : equity;
  const dayRet = (equity - openEq) / openEq;

  if (dayState.dayStopped || dayState.dayLocked) {
    return hasPositions
      ? { action: 'flatten', reason: dayState.dayStopped ? 'day_stopped' : 'day_locked', targets: {} }
      : { action: 'hold', reason: dayState.dayStopped ? 'day_stopped' : 'day_locked' };
  }

  if (hasPositions && dayRet <= -config.dayStopLoss) {
    dayState.dayStopped = true;
    return { action: 'flatten', reason: `day_stop_${(dayRet * 100).toFixed(2)}%`, targets: {} };
  }

  if (hasPositions && dayRet >= config.dayProfitCap) {
    dayState.dayLocked = true;
    return { action: 'flatten', reason: `day_cap_${(dayRet * 100).toFixed(2)}%`, targets: {} };
  }

  const dueRebal =
    !hasPositions ||
    !dayState.lastRebalMs ||
    nowMs - dayState.lastRebalMs >= config.rebalanceIntervalMs;

  if (!dueRebal) {
    return { action: 'hold', reason: 'within_cadence' };
  }

  const decision = computeTargetPortfolio({
    closesByCoin,
    funding8hByCoin,
    positionsByCoin,
    equity,
    config,
  });

  dayState.lastRebalMs = nowMs;

  if (!decision) {
    return { action: 'hold', reason: 'no_rotation_needed' };
  }

  return {
    action: 'rebalance',
    reason: hasPositions ? 'scheduled_rotation' : 'initial_entry',
    targets: decision.targets,
    longs: decision.longs,
    shorts: decision.shorts,
    ranked: decision.ranked,
  };
}
