import { CONFIG } from "../config.js";

function toNumber(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

export async function fetchMarketBySlug(slug) {
  const url = new URL("/markets", CONFIG.gammaBaseUrl);
  url.searchParams.set("slug", slug);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gamma markets error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const market = Array.isArray(data) ? data[0] : data;
  if (!market) return null;

  return market;
}

/**
 * Extract official resolved outcome from Gamma market data.
 * @param {object} market - Gamma API market object
 * @returns {{outcome: "UP"|"DOWN"|null, resolved: boolean, outcomePrices?: Array}}
 */
function extractOfficialOutcome(market) {
  if (!market) return { outcome: null, resolved: false };
  
  // Check if market is actually resolved (closed and has outcome)
  const isClosed = market.closed === true || market.umaResolutionStatus === "resolved";
  if (!isClosed) return { outcome: null, resolved: false };

  try {
    const outcomePrices = typeof market.outcomePrices === "string" 
      ? JSON.parse(market.outcomePrices) 
      : market.outcomePrices;
    const outcomes = typeof market.outcomes === "string"
      ? JSON.parse(market.outcomes)
      : market.outcomes;

    if (!Array.isArray(outcomePrices) || outcomePrices.length < 2) {
      return { outcome: null, resolved: false };
    }

    // Find which outcome has price = 1 (the winner)
    for (let i = 0; i < outcomePrices.length; i++) {
      const price = Number(outcomePrices[i]);
      if (price > 0.9) {
        const label = (outcomes?.[i] || "").toLowerCase();
        if (label === "up" || label === "yes") return { outcome: "UP", resolved: true, outcomePrices };
        if (label === "down" || label === "no") return { outcome: "DOWN", resolved: true, outcomePrices };
      }
    }
  } catch {
    // JSON parse failed
  }

  // Fallback: check umaResolutionStatus + resolution field
  if (market.umaResolutionStatus === "resolved") {
    if (market.resolution === "Yes" || market.resolution === "yes") {
      return { outcome: "UP", resolved: true };
    }
    if (market.resolution === "No" || market.resolution === "no") {
      return { outcome: "DOWN", resolved: true };
    }
  }

  return { outcome: null, resolved: false };
}

/**
 * Fetch official resolved outcome for a market by slug.
 * Returns cached result if available and recent.
 * 
 * @param {string} slug - Market slug
 * @param {object} opts - Options
 * @param {boolean} opts.forceRefresh - Force API call even if cached
 * @returns {Promise<{outcome: "UP"|"DOWN"|null, resolved: boolean, source: string}>}
 */
const _outcomeCache = new Map();
const OUTCOME_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export async function fetchOfficialOutcome(slug, { forceRefresh = false } = {}) {
  if (!slug) return { outcome: null, resolved: false, source: "no_slug" };

  // Check cache
  const cached = _outcomeCache.get(slug);
  if (!forceRefresh && cached) {
    const ageMs = Date.now() - cached.cachedAt;
    if (ageMs < OUTCOME_CACHE_TTL_MS) {
      return { ...cached.result, source: "cache" };
    }
  }

  try {
    const market = await fetchMarketBySlug(slug);
    const result = extractOfficialOutcome(market);
    
    // Cache the result
    _outcomeCache.set(slug, { result, cachedAt: Date.now() });
    
    return { ...result, source: "api" };
  } catch (err) {
    console.log(`[OUTCOME] Failed to fetch official outcome for ${slug}: ${err.message}`);
    return { outcome: null, resolved: false, source: "error" };
  }
}

/**
 * Clear outcome cache (useful for testing)
 */
export function clearOutcomeCache() {
  _outcomeCache.clear();
}

export async function fetchMarketsBySeriesSlug({ seriesSlug, limit = 50 }) {
  const url = new URL("/markets", CONFIG.gammaBaseUrl);
  url.searchParams.set("seriesSlug", seriesSlug);
  url.searchParams.set("active", "true");
  url.searchParams.set("closed", "false");
  url.searchParams.set("enableOrderBook", "true");
  url.searchParams.set("limit", String(limit));

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gamma markets(series) error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export async function fetchLiveEventsBySeriesId({ seriesId, limit = 20 }) {
  const url = new URL("/events", CONFIG.gammaBaseUrl);
  url.searchParams.set("series_id", String(seriesId));
  url.searchParams.set("active", "true");
  url.searchParams.set("closed", "false");
  url.searchParams.set("limit", String(limit));

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gamma events(series_id) error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export function flattenEventMarkets(events) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    const markets = Array.isArray(e.markets) ? e.markets : [];
    for (const m of markets) {
      out.push(m);
    }
  }
  return out;
}

export async function fetchActiveMarkets({ limit = 200, offset = 0 } = {}) {
  const url = new URL("/markets", CONFIG.gammaBaseUrl);
  url.searchParams.set("active", "true");
  url.searchParams.set("closed", "false");
  url.searchParams.set("enableOrderBook", "true");
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("offset", String(offset));

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gamma markets(active) error: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

function safeTimeMs(x) {
  if (!x) return null;
  const t = new Date(x).getTime();
  return Number.isFinite(t) ? t : null;
}

export function pickLatestLiveMarket(markets, nowMs = Date.now()) {
  if (!Array.isArray(markets) || markets.length === 0) return null;

  const enriched = markets
    .map((m) => {
      const endMs = safeTimeMs(m.endDate);
      const startMs = safeTimeMs(m.eventStartTime ?? m.startTime ?? m.startDate);
      return { m, endMs, startMs };
    })
    .filter((x) => x.endMs !== null);

  const live = enriched
    .filter((x) => {
      const started = x.startMs === null ? true : x.startMs <= nowMs;
      return started && nowMs < x.endMs;
    })
    .sort((a, b) => a.endMs - b.endMs);

  if (live.length) return live[0].m;

  const upcoming = enriched
    .filter((x) => nowMs < x.endMs)
    .sort((a, b) => a.endMs - b.endMs);

  return upcoming.length ? upcoming[0].m : null;
}

function marketHasSeriesSlug(market, seriesSlug) {
  if (!market || !seriesSlug) return false;

  const events = Array.isArray(market.events) ? market.events : [];
  for (const e of events) {
    const series = Array.isArray(e.series) ? e.series : [];
    for (const s of series) {
      if (String(s.slug ?? "").toLowerCase() === String(seriesSlug).toLowerCase()) return true;
    }
    if (String(e.seriesSlug ?? "").toLowerCase() === String(seriesSlug).toLowerCase()) return true;
  }
  if (String(market.seriesSlug ?? "").toLowerCase() === String(seriesSlug).toLowerCase()) return true;
  return false;
}

export function filterBtcUpDown15mMarkets(markets, { seriesSlug, slugPrefix } = {}) {
  const prefix = (slugPrefix ?? "").toLowerCase();
  const wantedSeries = (seriesSlug ?? "").toLowerCase();

  return (Array.isArray(markets) ? markets : []).filter((m) => {
    const slug = String(m.slug ?? "").toLowerCase();
    const matchesPrefix = prefix ? slug.startsWith(prefix) : false;
    const matchesSeries = wantedSeries ? marketHasSeriesSlug(m, wantedSeries) : false;
    return matchesPrefix || matchesSeries;
  });
}

export async function fetchClobPrice({ tokenId, side }) {
  const url = new URL("/price", CONFIG.clobBaseUrl);
  url.searchParams.set("token_id", tokenId);
  url.searchParams.set("side", side);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`CLOB price error: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return toNumber(data.price);
}

export async function fetchOrderBook({ tokenId }) {
  const url = new URL("/book", CONFIG.clobBaseUrl);
  url.searchParams.set("token_id", tokenId);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`CLOB book error: ${res.status} ${await res.text()}`);
  }
  return await res.json();
}

export function summarizeOrderBook(book, depthLevels = 5) {
  const bids = Array.isArray(book?.bids) ? book.bids : [];
  const asks = Array.isArray(book?.asks) ? book.asks : [];

  const bestBid = bids.length
    ? bids.reduce((best, lvl) => {
        const p = toNumber(lvl.price);
        if (p === null) return best;
        if (best === null) return p;
        return Math.max(best, p);
      }, null)
    : null;

  const bestAsk = asks.length
    ? asks.reduce((best, lvl) => {
        const p = toNumber(lvl.price);
        if (p === null) return best;
        if (best === null) return p;
        return Math.min(best, p);
      }, null)
    : null;
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;

  const bidLiquidity = bids.slice(0, depthLevels).reduce((acc, x) => acc + (toNumber(x.size) ?? 0), 0);
  const askLiquidity = asks.slice(0, depthLevels).reduce((acc, x) => acc + (toNumber(x.size) ?? 0), 0);

  return {
    bestBid,
    bestAsk,
    spread,
    bidLiquidity,
    askLiquidity
  };
}
