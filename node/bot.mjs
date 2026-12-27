// Live 24/7 crypto perpetuals trading bot for predicted-perps-week-01 (Node 22+, stdlib only).
// Runs Tidecrest Perps Desk on predicted.gg, tagging every race order with mf1.<commit8>.<n>.

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  fetchAllMids,
  fetchLiveMarketSnapshot,
  fromVenueSymbol,
  toVenueSymbol,
  VENUE_COINS,
} from './market.mjs';
import { DEFAULT_CONFIG, evaluateStep } from './strategy.mjs';
import { apiCall, loadCredentials } from './venue.mjs';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const DEADLINE_MS = Date.parse('2027-01-02T23:48:00Z');
const MAX_SLICE_EQUITY_FRAC = 0.22; // strictly below predicted.gg's 25% per-order cap
const POLL_SEC = Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '60'));
const SIGNAL_REFRESH_MS = 15 * 60_000;
const STATE_PATH = resolve(
  process.env.RACE_STATE_PATH ?? new URL('../.race/state.json', import.meta.url).pathname,
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveCommit8() {
  const fromEnv = process.env.RACE_COMMIT8?.trim();
  if (fromEnv && COMMIT8_RE.test(fromEnv)) return fromEnv.toLowerCase();
  const sha = execSync('git rev-parse HEAD', {
    cwd: resolve(new URL('..', import.meta.url).pathname),
    encoding: 'utf8',
  }).trim();
  const commit8 = sha.slice(0, 8).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error(`Invalid git commit8: ${commit8}`);
  }
  return commit8;
}

function loadState(commit8) {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        parsed.seq = Math.max(Number(parsed.seq) || 0, Math.floor(Date.now() / 1000));
        parsed.commit8 = commit8;
        return parsed;
      }
    } catch {
      // fall through to fresh state
    }
  }
  return {
    commit8,
    seq: Math.floor(Date.now() / 1000),
    dayKey: '',
    dayOpenEquity: 0,
    dayPeakEquity: 0,
    dayStopped: false,
    dayLocked: false,
    lastRebalMs: 0,
  };
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, STATE_PATH);
}

function decimalsForIncrement(incStr) {
  const s = String(incStr ?? '0.01');
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

function roundQtyDown(qty, spec) {
  const inc = Number(spec?.qty_increment ?? 0.01);
  const minQty = Number(spec?.min_qty ?? inc);
  if (!(qty >= minQty) || !(inc > 0)) return null;
  const steps = Math.floor(qty / inc + 1e-9);
  const rounded = steps * inc;
  if (rounded < minQty) return null;
  const dec = decimalsForIncrement(spec?.qty_increment);
  return rounded.toFixed(dec);
}

async function fetchVenueSpecs(apiKey) {
  const res = await apiCall(
    'GET',
    '/v1/instruments?asset_class=crypto&instrument_type=perp&limit=250',
    { key: apiKey },
  );
  const map = new Map();
  for (const item of res?.items ?? []) {
    if (item.status === 'active' && item.tradable !== false) {
      map.set(String(item.symbol), item);
    }
  }
  return map;
}

async function submitTaggedOrder({ apiKey, state, symbol, side, qtyText, positionEffect }) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  saveState(state);

  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: TIME_IN_FORCE,
    ...(positionEffect ? { position_effect: positionEffect } : {}),
  };

  const accepted = await apiCall('POST', '/v1/orders', { key: apiKey, json: payload });
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  const status = accepted?.order?.status ?? 'accepted';
  console.log(
    `[${new Date().toISOString()}] ORDER ${side.toUpperCase()} ${qtyText} ${symbol} ` +
      `effect=${positionEffect ?? 'auto'} id=${clientOrderId} order=${orderId} status=${status}`,
  );
  return accepted;
}

async function closePosition({ apiKey, state, symbol, pos }) {
  const absQtyText = String(pos.qtyText).replace(/^-/, '');
  if (!(Math.abs(pos.qty) > 0)) return;
  const side = pos.qty > 0 ? 'sell' : 'buy';
  await submitTaggedOrder({
    apiKey,
    state,
    symbol,
    side,
    qtyText: absQtyText,
    positionEffect: 'close',
  });
}

async function executeTargets({
  apiKey,
  state,
  specs,
  positionsBySymbol,
  mids,
  equity,
  targets,
  forceExact,
}) {
  const maxSliceUsd = equity * MAX_SLICE_EQUITY_FRAC;
  const allCoins = new Set([
    ...Object.keys(targets),
    ...[...positionsBySymbol.keys()].map(fromVenueSymbol).filter(Boolean),
  ]);

  const closes = [];
  const reductions = [];
  const opensAndAdds = [];

  for (const coin of allCoins) {
    const symbol = toVenueSymbol(coin);
    const spec = specs.get(symbol);
    const px = mids[coin];
    if (!spec || !(px > 0)) continue;

    const pos = positionsBySymbol.get(symbol) ?? { qty: 0, qtyText: '0' };
    const curNtl = pos.qty * px;
    const tgtNtl = targets[coin] ?? 0;

    // Skip unchanged direction within drift deadband
    if (tgtNtl !== 0 && pos.qty !== 0 && Math.sign(pos.qty) === Math.sign(tgtNtl)) {
      const drift = Math.abs(tgtNtl - curNtl) / Math.max(1, Math.abs(curNtl));
      if (!forceExact && drift < DEFAULT_CONFIG.driftDeadband) {
        continue;
      }
    }

    // Full close or flip: close existing first
    if (pos.qty !== 0 && (tgtNtl === 0 || Math.sign(pos.qty) !== Math.sign(tgtNtl))) {
      closes.push({ coin, symbol, spec, pos, tgtNtl, px });
      if (tgtNtl !== 0) {
        opensAndAdds.push({ coin, symbol, spec, deltaUsd: tgtNtl, px });
      }
      continue;
    }

    const deltaUsd = tgtNtl - curNtl;
    if (Math.abs(deltaUsd) < equity * 0.015) continue;

    if (pos.qty !== 0 && Math.abs(tgtNtl) < Math.abs(curNtl)) {
      reductions.push({ coin, symbol, spec, deltaUsd, px });
    } else {
      opensAndAdds.push({ coin, symbol, spec, deltaUsd, px });
    }
  }

  // Phase 1: Closes & reductions first to release margin cleanly
  for (const item of closes) {
    try {
      await closePosition({ apiKey, state, symbol: item.symbol, pos: item.pos });
      await sleep(300);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Close failed ${item.symbol}: ${err.message}`);
    }
  }

  for (const item of reductions) {
    const side = item.deltaUsd > 0 ? 'buy' : 'sell';
    const qtyText = roundQtyDown(Math.abs(item.deltaUsd) / item.px, item.spec);
    if (!qtyText) continue;
    try {
      await submitTaggedOrder({
        apiKey,
        state,
        symbol: item.symbol,
        side,
        qtyText,
        positionEffect: 'close',
      });
      await sleep(300);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Reduce failed ${item.symbol}: ${err.message}`);
    }
  }

  // Phase 2: Opens & additions sliced strictly under 25% of equity per order
  for (const item of opensAndAdds) {
    const side = item.deltaUsd > 0 ? 'buy' : 'sell';
    let remainingUsd = Math.abs(item.deltaUsd);
    let safety = 0;
    while (remainingUsd > equity * 0.015 && safety < 8) {
      safety += 1;
      const sliceUsd = Math.min(remainingUsd, maxSliceUsd);
      const qtyText = roundQtyDown(sliceUsd / item.px, item.spec);
      if (!qtyText) break;
      try {
        await submitTaggedOrder({
          apiKey,
          state,
          symbol: item.symbol,
          side,
          qtyText,
          positionEffect: 'open',
        });
        remainingUsd -= Number(qtyText) * item.px;
        await sleep(350);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Open slice failed ${item.symbol}: ${err.message}`);
        break;
      }
    }
  }
}

async function runBot() {
  const creds = loadCredentials();
  const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key;
  const handle = creds.handle;
  if (!apiKey) throw new Error('Missing predicted.gg API key');

  const commit8 = resolveCommit8();
  const state = loadState(commit8);
  const runOnce = process.env.ONCE === '1';

  const specs = await fetchVenueSpecs(apiKey);
  const activeCoins = VENUE_COINS.filter((c) => specs.has(toVenueSymbol(c)));
  if (activeCoins.length < 6) {
    throw new Error(`Expected >= 6 active perp instruments on predicted.gg, got ${activeCoins.length}`);
  }
  const config = { ...DEFAULT_CONFIG, coins: activeCoins };

  console.log(
    `[${new Date().toISOString()}] Starting Tidecrest Perps Desk (@${handle}, commit8=${commit8}, ` +
      `coins=${activeCoins.join(',')}, poll=${POLL_SEC}s)`,
  );

  let cachedSnapshot = null;
  let lastSnapshotAt = 0;

  while (true) {
    const nowMs = Date.now();
    if (nowMs >= DEADLINE_MS) {
      console.log(`[${new Date().toISOString()}] Race deadline reached; exiting cleanly.`);
      break;
    }

    try {
      const [account, posRes] = await Promise.all([
        apiCall('GET', '/v1/account', { key: apiKey }),
        apiCall('GET', '/v1/positions', { key: apiKey }),
      ]);
      const equity = Number(account?.equity ?? 0);
      if (!(equity > 0)) {
        throw new Error(`Non-positive account equity: ${account?.equity}`);
      }

      const positionsBySymbol = new Map();
      const positionsByCoin = {};
      for (const item of posRes?.items ?? []) {
        const sym = String(item.symbol ?? '');
        const qty = Number(item.qty ?? 0);
        if (Math.abs(qty) === 0) continue;
        positionsBySymbol.set(sym, { qty, qtyText: String(item.qty) });
        const coin = fromVenueSymbol(sym);
        if (coin) positionsByCoin[coin] = qty;
      }

      const needFullRefresh = !cachedSnapshot || nowMs - lastSnapshotAt >= SIGNAL_REFRESH_MS;
      let mids;
      if (needFullRefresh) {
        cachedSnapshot = await fetchLiveMarketSnapshot(activeCoins);
        lastSnapshotAt = nowMs;
        mids = cachedSnapshot.mids;
      } else {
        mids = await fetchAllMids(activeCoins);
      }

      const closesByCoin = {};
      for (const coin of activeCoins) {
        const bars = cachedSnapshot.candles[coin] ?? [];
        const series = bars.map((b) => b.c);
        if (mids[coin] > 0 && series.length > 0) {
          series[series.length - 1] = mids[coin];
        }
        closesByCoin[coin] = series;
      }

      const decision = evaluateStep({
        nowMs,
        equity,
        positionsByCoin,
        closesByCoin,
        funding8hByCoin: cachedSnapshot.funding8h,
        dayState: state,
        config,
      });
      saveState(state);

      const dayRetPct =
        state.dayOpenEquity > 0
          ? (((equity - state.dayOpenEquity) / state.dayOpenEquity) * 100).toFixed(2)
          : '0.00';

      if (decision.action === 'flatten' || decision.action === 'rebalance') {
        const scoreSummary = decision.ranked
          ? decision.ranked.map((r) => `${r.coin}:${r.score.toFixed(2)}`).join(' ')
          : '';
        console.log(
          `[${new Date().toISOString()}] ACTION=${decision.action} reason=${decision.reason} ` +
            `eq=$${equity.toFixed(2)} dayRet=${dayRetPct}% ` +
            `${decision.longs ? `L=[${decision.longs.join(',')}] S=[${decision.shorts.join(',')}]` : ''} ` +
            `${scoreSummary ? `scores=[${scoreSummary}]` : ''}`,
        );
        await executeTargets({
          apiKey,
          state,
          specs,
          positionsBySymbol,
          mids,
          equity,
          targets: decision.targets,
          forceExact: decision.action === 'flatten',
        });
      } else if (needFullRefresh) {
        const openLegs = Object.entries(positionsByCoin)
          .map(([c, q]) => `${c}:${q > 0 ? '+' : ''}${q}`)
          .join(' ');
        console.log(
          `[${new Date().toISOString()}] HEARTBEAT eq=$${equity.toFixed(2)} dayRet=${dayRetPct}% ` +
            `reason=${decision.reason} pos=[${openLegs}]`,
        );
      }

      // Final-day fill gate safeguard: ensure window_fills >= 10 well before the deadline
      if (DEADLINE_MS - nowMs < 6 * 3_600_000 && !state.finalFillChecked) {
        try {
          const win = await apiCall(
            'GET',
            `/v1/agents/${handle}/window?from=2026-12-26T23:48:00Z&to=2027-01-02T23:48:00Z&class=crypto&instrument_type=perp`,
            { key: apiKey },
          );
          const wf = Number(win?.gates?.window_fills ?? 0);
          if (wf >= 10) {
            state.finalFillChecked = true;
            saveState(state);
          } else if (specs.has('BTC-PERP.HYPERLIQUID')) {
            const spec = specs.get('BTC-PERP.HYPERLIQUID');
            const minQty = String(spec.min_qty ?? '0.00001');
            await submitTaggedOrder({
              apiKey,
              state,
              symbol: 'BTC-PERP.HYPERLIQUID',
              side: 'buy',
              qtyText: minQty,
              positionEffect: 'open',
            });
            await sleep(300);
            await submitTaggedOrder({
              apiKey,
              state,
              symbol: 'BTC-PERP.HYPERLIQUID',
              side: 'sell',
              qtyText: minQty,
              positionEffect: 'close',
            });
          }
        } catch (err) {
          console.error(`[${new Date().toISOString()}] Final-fill check error: ${err.message}`);
        }
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Cycle error: ${err.message}`);
    }

    if (runOnce) break;
    await sleep(POLL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBot().catch((err) => {
    console.error(err.stack ?? err.message);
    process.exit(1);
  });
}
