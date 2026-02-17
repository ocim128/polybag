import { CONFIG } from "../config.js";

function toNumber(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

export async function fetchKlines({ interval, limit }) {
  const url = new URL("/api/v3/klines", CONFIG.binanceBaseUrl);
  url.searchParams.set("symbol", CONFIG.symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(limit));

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Binance klines error: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();

  return data.map((k) => ({
    openTime: Number(k[0]),
    open: toNumber(k[1]),
    high: toNumber(k[2]),
    low: toNumber(k[3]),
    close: toNumber(k[4]),
    volume: toNumber(k[5]),
    closeTime: Number(k[6])
  }));
}

export async function fetchLastPrice() {
  const url = new URL("/api/v3/ticker/price", CONFIG.binanceBaseUrl);
  url.searchParams.set("symbol", CONFIG.symbol);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Binance last price error: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return toNumber(data.price);
}

// ─── Historical Klines (for backtest) ──────────────────────────────────

import { rateLimitedFetch } from "../backtest/rate_limiter.js";
import { getCached, setCached } from "../backtest/cache_manager.js";

const KLINE_PAGE_SIZE = 1000; // Binance max per request

/**
 * Fetch 1m candles within a time range, auto-paginating as needed.
 * Uses rate-limited fetch + disk cache.
 *
 * @param {object} opts
 * @param {number} opts.startTime – start timestamp in ms
 * @param {number} opts.endTime   – end timestamp in ms
 * @param {string} [opts.interval] – candle interval (default "1m")
 * @param {string} [opts.symbol]   – trading pair (default CONFIG.symbol)
 * @returns {Promise<Array<object>>} – array of candle objects, sorted by openTime
 */
export async function fetchKlinesRange({ startTime, endTime, interval = "1m", symbol } = {}) {
  const sym = symbol || CONFIG.symbol;

  // Check cache
  const cacheKey = `klines_${sym}_${interval}_${startTime}_${endTime}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return cached;
  }

  const allCandles = [];
  let cursor = startTime;

  while (cursor < endTime) {
    const url = new URL("/api/v3/klines", CONFIG.binanceBaseUrl);
    url.searchParams.set("symbol", sym);
    url.searchParams.set("interval", interval);
    url.searchParams.set("startTime", String(cursor));
    url.searchParams.set("endTime", String(endTime));
    url.searchParams.set("limit", String(KLINE_PAGE_SIZE));

    const res = await rateLimitedFetch(url);
    if (!res.ok) {
      throw new Error(`Binance klines range error: ${res.status}`);
    }
    const data = await res.json();

    if (!Array.isArray(data) || data.length === 0) break;

    for (const k of data) {
      allCandles.push({
        openTime: Number(k[0]),
        open: toNumber(k[1]),
        high: toNumber(k[2]),
        low: toNumber(k[3]),
        close: toNumber(k[4]),
        volume: toNumber(k[5]),
        closeTime: Number(k[6])
      });
    }

    // Move cursor past last candle
    const lastCloseTime = Number(data[data.length - 1][6]);
    cursor = lastCloseTime + 1;

    if (data.length < KLINE_PAGE_SIZE) break;
  }

  // Sort by openTime and deduplicate
  allCandles.sort((a, b) => a.openTime - b.openTime);
  const seen = new Set();
  const deduped = allCandles.filter((c) => {
    if (seen.has(c.openTime)) return false;
    seen.add(c.openTime);
    return true;
  });

  // Cache
  setCached(cacheKey, deduped);

  return deduped;
}
