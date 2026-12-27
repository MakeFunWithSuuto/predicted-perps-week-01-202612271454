// Reproducible 51-day 15-minute Hyperliquid perpetuals backtester (Node 22+, stdlib only).
// Replays the exact shared evaluateStep engine from ./strategy.mjs over all rolling 7-day
// windows (8 UTC calendar-day splits: Day 0 partial flat + 7 active days) using real
// Hyperliquid 15m candles and hourly funding rates, with taker fee + slippage sensitivity.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fetchCandles15m, fetchFundingHistory, VENUE_COINS } from './market.mjs';
import { DEFAULT_CONFIG, evaluateStep, utcDayKey } from './strategy.mjs';

const CACHE_DIR = resolve(
  process.env.BACKTEST_CACHE_DIR ?? new URL('../.cache/hl-51d', import.meta.url).pathname,
);
const RF_FULL_DAY = 0.000116;
const RF_DAY0_PARTIAL = 0.000001;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadDataset() {
  mkdirSync(CACHE_DIR, { recursive: true });
  const nowMs = Date.now();
  const chunkMs = 30 * 86_400_000;
  const raw = {};

  for (const coin of VENUE_COINS) {
    const file = resolve(CACHE_DIR, `${coin}.json`);
    if (existsSync(file)) {
      raw[coin] = JSON.parse(readFileSync(file, 'utf8'));
      continue;
    }
    const c1 = await fetchCandles15m(coin, nowMs - 2 * chunkMs, nowMs - chunkMs);
    await sleep(220);
    const c2 = await fetchCandles15m(coin, nowMs - chunkMs, nowMs);
    await sleep(220);
    const byT = new Map();
    for (const row of [...c1, ...c2]) {
      byT.set(row.t, [row.t, row.o, row.h, row.l, row.c, row.v]);
    }
    const candles = [...byT.values()].sort((a, b) => a[0] - b[0]);
    const funding = await fetchFundingHistory(coin, nowMs - 2 * chunkMs, nowMs);
    await sleep(220);
    const doc = { coin, candles, funding };
    writeFileSync(file, JSON.stringify(doc), 'utf8');
    raw[coin] = doc;
  }

  const timestamps = raw.BTC.candles.map((row) => row[0]);
  const aligned = {};
  const fundingMap = {};
  for (const coin of VENUE_COINS) {
    const byT = new Map(raw[coin].candles.map((r) => [r[0], r[4]]));
    const closes = [];
    let last = 0;
    for (const t of timestamps) {
      const c = byT.get(t);
      if (c > 0) last = c;
      closes.push(last);
    }
    aligned[coin] = closes;
    fundingMap[coin] = new Map(
      raw[coin].funding.map(([t, r]) => [Math.floor(t / 3_600_000) * 3_600_000, r]),
    );
  }
  return { timestamps, aligned, fundingMap };
}

function mppmGamma10(dailyReturns) {
  const rfs = [RF_DAY0_PARTIAL, ...dailyReturns.map(() => RF_FULL_DAY)];
  const rets = [0, ...dailyReturns];
  let gSum = 0;
  for (let i = 0; i < rets.length; i += 1) {
    if (1 + rets[i] <= 0) return -100;
    gSum += ((1 + rets[i]) / (1 + rfs[i])) ** -9;
  }
  return Math.max(-100, (365 / -9) * Math.log(gSum / rets.length));
}

function runWindow(dataset, daySlices, startDayIdx, feeBps, config) {
  const { timestamps, aligned, fundingMap } = dataset;
  let cashEquity = 100_000;
  let peakEq = cashEquity;
  let maxDd = 0;
  let fills = 0;
  let turnover = 0;
  const positions = {};
  const entryPx = {};
  const dailyReturns = [];
  const dayState = {
    dayKey: '',
    dayOpenEquity: 100_000,
    dayPeakEquity: 100_000,
    dayStopped: false,
    dayLocked: false,
    lastRebalMs: 0,
  };

  const markEquity = (barIdx) => {
    let eq = cashEquity;
    for (const [c, q] of Object.entries(positions)) {
      eq += q * (aligned[c][barIdx] - entryPx[c]);
    }
    return eq;
  };

  const applyTargets = (barIdx, targets, forceExact) => {
    const eqNow = markEquity(barIdx);
    if (!(eqNow > 0)) return;
    const coins = new Set([...Object.keys(positions), ...Object.keys(targets)]);
    for (const c of coins) {
      const px = aligned[c][barIdx];
      const curQ = positions[c] ?? 0;
      const curNtl = curQ * px;
      const tgtNtl = targets[c] ?? 0;
      const deltaNtl = tgtNtl - curNtl;
      if (tgtNtl !== 0 && curQ !== 0 && Math.sign(curQ) === Math.sign(tgtNtl)) {
        if (!forceExact && Math.abs(deltaNtl) / Math.max(1, Math.abs(curNtl)) < config.driftDeadband) {
          continue;
        }
      }
      if (Math.abs(deltaNtl) < 25) continue;
      if (curQ !== 0) {
        if (tgtNtl === 0 || Math.sign(curQ) !== Math.sign(tgtNtl)) {
          cashEquity += curQ * (px - entryPx[c]);
          const newQ = tgtNtl === 0 ? 0 : tgtNtl / px;
          if (newQ === 0) {
            delete positions[c];
            delete entryPx[c];
          } else {
            positions[c] = newQ;
            entryPx[c] = px;
          }
        } else {
          const dq = tgtNtl / px - curQ;
          if ((curQ > 0 && dq < 0) || (curQ < 0 && dq > 0)) {
            cashEquity += -dq * (px - entryPx[c]);
            positions[c] = curQ + dq;
          } else {
            const newQ = curQ + dq;
            entryPx[c] = (curQ * entryPx[c] + dq * px) / newQ;
            positions[c] = newQ;
          }
        }
      } else {
        positions[c] = tgtNtl / px;
        entryPx[c] = px;
      }
      cashEquity -= Math.abs(deltaNtl) * (feeBps / 10_000);
      turnover += Math.abs(deltaNtl);
      const isCloseOrReduce = tgtNtl === 0 || Math.abs(tgtNtl) < Math.abs(curNtl);
      fills += isCloseOrReduce ? 1 : Math.max(1, Math.ceil(Math.abs(deltaNtl) / (eqNow * 0.22)));
    }
  };

  for (let dOff = 0; dOff < 7; dOff += 1) {
    const bars = daySlices[startDayIdx + dOff];
    const openEq = markEquity(bars[0]);
    for (const barIdx of bars) {
      const tMs = timestamps[barIdx];
      if (tMs % 3_600_000 === 0) {
        for (const [c, q] of Object.entries(positions)) {
          const fr = fundingMap[c].get(tMs) ?? 0;
          cashEquity -= q * aligned[c][barIdx] * fr;
        }
      }
      const curEq = markEquity(barIdx);
      let gross = 0;
      for (const [c, q] of Object.entries(positions)) {
        gross += Math.abs(q * aligned[c][barIdx]);
      }
      if (gross > 0 && curEq <= gross * 0.1) {
        return { mppm: -100, maxDd: 1, fills, turnover, liquidated: true };
      }
      if (curEq > peakEq) peakEq = curEq;
      maxDd = Math.max(maxDd, (peakEq - curEq) / peakEq);

      const closesByCoin = {};
      const funding8hByCoin = {};
      const tHr = Math.floor(tMs / 3_600_000) * 3_600_000;
      for (const c of config.coins) {
        closesByCoin[c] = aligned[c].slice(barIdx - 300, barIdx + 1);
        let fSum = 0;
        for (let h = 0; h < 8; h += 1) {
          fSum += fundingMap[c].get(tHr - h * 3_600_000) ?? 0;
        }
        funding8hByCoin[c] = fSum / 8;
      }

      const decision = evaluateStep({
        nowMs: tMs,
        equity: curEq,
        positionsByCoin: positions,
        closesByCoin,
        funding8hByCoin,
        dayState,
        config,
      });
      if (decision.action === 'flatten' || decision.action === 'rebalance') {
        applyTargets(barIdx, decision.targets, decision.action === 'flatten');
      }
    }
    const closeEq = markEquity(bars[bars.length - 1]);
    dailyReturns.push(openEq > 0 ? (closeEq - openEq) / openEq : -1);
  }
  return { mppm: mppmGamma10(dailyReturns), maxDd, fills, turnover, liquidated: false };
}

function summarize(label, results) {
  const scores = results.map((r) => r.mppm).sort((a, b) => a - b);
  const n = scores.length;
  const mean = scores.reduce((a, b) => a + b, 0) / n;
  const med = scores[Math.floor(n / 2)];
  const p75 = scores[Math.floor(n * 0.75)];
  const p90 = scores[Math.floor(n * 0.9)];
  const win = (scores.filter((s) => s > 0).length / n) * 100;
  const h1 = results.slice(0, Math.floor(n / 2)).reduce((a, r) => a + r.mppm, 0) / Math.floor(n / 2);
  const h2 = results.slice(Math.floor(n / 2)).reduce((a, r) => a + r.mppm, 0) / (n - Math.floor(n / 2));
  const avgDd = (results.reduce((a, r) => a + r.maxDd, 0) / n) * 100;
  const avgFills = results.reduce((a, r) => a + r.fills, 0) / n;
  const liqs = results.filter((r) => r.liquidated).length;
  console.log(
    `${label.padEnd(36)} | win=${win.toFixed(0).padStart(3)}% mean=${mean.toFixed(2).padStart(6)} ` +
      `med=${med.toFixed(2).padStart(6)} p75=${p75.toFixed(2).padStart(6)} p90=${p90.toFixed(2).padStart(6)} ` +
      `| H1=${h1.toFixed(2).padStart(5)} H2=${h2.toFixed(2).padStart(5)} | DD=${avgDd.toFixed(1)}% fills=${avgFills.toFixed(0)} liq=${liqs}`,
  );
}

async function main() {
  const dataset = await loadDataset();
  const byDay = new Map();
  for (let i = 0; i < dataset.timestamps.length; i += 1) {
    const dk = utcDayKey(dataset.timestamps[i]);
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push(i);
  }
  const dayKeys = [...byDay.keys()].filter((k) => byDay.get(k).length >= 90).sort();
  const daySlices = dayKeys.map((k) => byDay.get(k));
  const starts = [];
  for (let s = 3; s <= daySlices.length - 7; s += 1) starts.push(s);

  console.log(`Replaying ${starts.length} rolling 7-day windows across ${dayKeys[0]} .. ${dayKeys[dayKeys.length - 1]}`);
  for (const feeBps of [4, 6, 10]) {
    const res = starts.map((s) => runWindow(dataset, daySlices, s, feeBps, DEFAULT_CONFIG));
    summarize(`Tidecrest 3L/3S @${feeBps}bps/side`, res);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
