// Hyperliquid public market data client for Tidecrest Perps Desk (Node 22+, stdlib only).
// Uses public https://api.hyperliquid.xyz/info endpoints with gentle pacing and retry backoff.

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const VENUE_COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'XRP', 'NEAR'];

export function toVenueSymbol(coin) {
  return `${coin}-PERP.HYPERLIQUID`;
}

export function fromVenueSymbol(symbol) {
  const match = /^([A-Za-z0-9]+)-PERP\.HYPERLIQUID$/.exec(String(symbol));
  return match ? match[1] : null;
}

export async function postHyperliquid(payload, { timeoutMs = 20_000, maxAttempts = 5 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(Math.min(12_000, 600 * 2 ** attempt));
    }
    try {
      const res = await fetch(HL_INFO_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'tidecrest-perps-desk/1.0',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        return await res.json();
      }
      const txt = await res.text();
      lastErr = new Error(`Hyperliquid HTTP ${res.status}: ${txt.slice(0, 200)}`);
      if (res.status !== 429 && res.status < 500) {
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/** Fetch current mid prices for all Hyperliquid perpetuals in a single call. */
export async function fetchAllMids(coins = VENUE_COINS) {
  const raw = await postHyperliquid({ type: 'allMids' });
  const mids = {};
  for (const coin of coins) {
    const val = Number(raw?.[coin]);
    if (Number.isFinite(val) && val > 0) {
      mids[coin] = val;
    }
  }
  return mids;
}

/** Fetch 15-minute OHLCV candles for one coin over [startMs, endMs]. */
export async function fetchCandles15m(coin, startMs, endMs) {
  const rows = await postHyperliquid({
    type: 'candleSnapshot',
    req: {
      coin,
      interval: '15m',
      startTime: Math.floor(startMs),
      endTime: Math.floor(endMs),
    },
  });
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      t: Number(r.t),
      o: Number(r.o),
      h: Number(r.h),
      l: Number(r.l),
      c: Number(r.c),
      v: Number(r.v),
    }))
    .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.c) && r.c > 0)
    .sort((a, b) => a.t - b.t);
}

/** Fetch hourly funding history for one coin over [startMs, endMs], handling pagination. */
export async function fetchFundingHistory(coin, startMs, endMs) {
  const byTime = new Map();
  let cursor = Math.floor(startMs);
  for (let page = 0; page < 6; page += 1) {
    const rows = await postHyperliquid({
      type: 'fundingHistory',
      coin,
      startTime: cursor,
      endTime: Math.floor(endMs),
    });
    if (!Array.isArray(rows) || rows.length === 0) break;
    let maxT = cursor;
    for (const r of rows) {
      const t = Number(r.time);
      const rate = Number(r.fundingRate);
      if (Number.isFinite(t) && Number.isFinite(rate)) {
        byTime.set(Math.floor(t / 3_600_000) * 3_600_000, rate);
        if (t > maxT) maxT = t;
      }
    }
    if (rows.length < 400 || maxT <= cursor) break;
    cursor = maxT + 1;
    await sleep(180);
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * Fetch a live synchronized market snapshot for all venue coins:
 * - 80 hours of 15-minute candles (~320 bars, enough for 72h beta + 24h residual/vol)
 * - 12 hours of hourly funding history
 * - Current mids from allMids
 */
export async function fetchLiveMarketSnapshot(coins = VENUE_COINS) {
  const nowMs = Date.now();
  const candleStartMs = nowMs - 80 * 3_600_000;
  const fundingStartMs = nowMs - 12 * 3_600_000;

  const mids = await fetchAllMids(coins);
  const candles = {};
  const funding8h = {};

  for (const coin of coins) {
    const bars = await fetchCandles15m(coin, candleStartMs, nowMs);
    candles[coin] = bars;
    await sleep(160);

    const fRows = await fetchFundingHistory(coin, fundingStartMs, nowMs);
    const recent = fRows.slice(-8);
    funding8h[coin] =
      recent.length > 0 ? recent.reduce((acc, row) => acc + row[1], 0) / recent.length : 0;
    await sleep(160);
  }

  return { nowMs, mids, candles, funding8h };
}
