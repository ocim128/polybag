/**
 * Historical Market Loader
 *
 * Fetches closed/resolved BTC 15m markets from the Polymarket Gamma API
 * via the /events endpoint with series_id filtering, pagination, and date range.
 *
 * Market structure from API:
 *   - question: "Bitcoin Up or Down - September 12, 8:45PM-9:00PM ET"
 *   - eventStartTime: start of the 15m window (this is the "strike time")
 *   - endDate: end of the 15m window
 *   - outcomePrices: '["1","0"]' → Up won, or '["0","1"]' → Down won
 *   - Strike price = BTC price at eventStartTime (resolved from Binance candles)
 *
 * Returns parsed market objects with time window and resolved outcome.
 * Strike prices are resolved later in the backtest runner from Binance candles.
 *
 * Cache behavior:
 *   - Empty results are NEVER cached (avoids sticky-empty failures).
 *   - --refreshCache flag bypasses cache reads for this run.
 */

import { CONFIG } from "../config.js";
import { rateLimitedFetch } from "../backtest/rate_limiter.js";
import { getCached, setCached } from "../backtest/cache_manager.js";

const PAGE_SIZE = 50;

/**
 * Fetch closed events for a series_id with pagination.
 *
 * @param {object} opts
 * @param {string} [opts.seriesId]   – series ID (default from CONFIG)
 * @param {string} [opts.from]       – "YYYY-MM-DD" start date
 * @param {string} [opts.to]         – "YYYY-MM-DD" end date
 * @param {number} [opts.maxMarkets] – cap on how many markets to return
 * @returns {Promise<Array<object>>} – parsed market objects
 */
export async function fetchClosedMarkets({ seriesId, from, to, maxMarkets = 200 } = {}) {
    const sid = seriesId || CONFIG.polymarket.seriesId || "10192";

    // Check cache first (getCached returns null if refreshCache flag is set, or if data is empty array)
    const cacheKey = `markets_${sid}_${from || "all"}_${to || "all"}_${maxMarkets}`;
    const cached = getCached(cacheKey);
    if (cached) {
        console.log(`[HIST] Using cached markets (${cached.length} markets)`);
        return cached;
    }

    console.log(`[HIST] Fetching closed events for series_id=${sid} ...`);

    const fromMs = from ? new Date(from + "T00:00:00Z").getTime() : 0;
    const toMs = to ? new Date(to + "T23:59:59Z").getTime() : Date.now();

    const allMarkets = [];
    let offset = 0;
    let hasMore = true;
    let totalEventsScanned = 0;

    while (hasMore) {
        const url = new URL("/events", CONFIG.gammaBaseUrl);
        url.searchParams.set("series_id", sid);
        url.searchParams.set("closed", "true");
        url.searchParams.set("limit", String(PAGE_SIZE));
        url.searchParams.set("offset", String(offset));

        const res = await rateLimitedFetch(url);
        const events = await res.json();

        if (!Array.isArray(events) || events.length === 0) {
            hasMore = false;
            break;
        }

        totalEventsScanned += events.length;

        for (const event of events) {
            const markets = Array.isArray(event.markets) ? event.markets : [];
            for (const m of markets) {
                const parsed = parseMarket(m, event);
                if (!parsed) continue;

                // Date filter
                if (parsed.endTimeMs < fromMs || parsed.endTimeMs > toMs) continue;

                allMarkets.push(parsed);
            }
        }

        offset += PAGE_SIZE;
        if (events.length < PAGE_SIZE) hasMore = false;

        // Safety: stop if we've scanned too many pages (avoid infinite loops)
        if (totalEventsScanned > 50_000) {
            console.log(`[HIST] Scanned ${totalEventsScanned} events, stopping pagination (safety limit).`);
            break;
        }
    }

    // Sort by endTime ascending (chronological order) for consistent processing
    allMarkets.sort((a, b) => a.endTimeMs - b.endTimeMs);

    // Select the most recent maxMarkets (latest N) instead of first N
    // This ensures backtest covers the most recent period matching live trading window
    let selectedMarkets = allMarkets;
    if (allMarkets.length > maxMarkets) {
        selectedMarkets = allMarkets.slice(-maxMarkets);
        console.log(`[HIST] Selected most recent ${maxMarkets} markets from ${allMarkets.length} total`);
    }

    console.log(`[HIST] Loaded ${allMarkets.length} closed markets from ${totalEventsScanned} events scanned (${from || "start"} → ${to || "now"}), returning ${selectedMarkets.length}`);

    // Cache ONLY the selected markets (cache key includes maxMarkets for correct invalidation)
    if (selectedMarkets.length > 0) {
        setCached(cacheKey, selectedMarkets);
    }

    return selectedMarkets;
}

/**
 * Parse a Gamma API market object into our backtest format.
 *
 * BTC 15m "Up or Down" markets:
 *   - eventStartTime = start of 15m window (strike reference time)
 *   - endDate = end of 15m window
 *   - Strike price = BTC price at eventStartTime (needs Binance data, set to null here)
 *   - Outcome = which outcomePrices element is "1"
 *
 * @param {object} m      – raw market from API
 * @param {object} event  – parent event
 * @returns {object|null} – parsed market or null if unparseable
 */
function parseMarket(m, event) {
    try {
        const endDate = m.endDate || m.endDateIso;
        // eventStartTime is the actual 15m window start
        const eventStart = m.eventStartTime || event.startDate;

        if (!endDate) return null;

        const endTimeMs = new Date(endDate).getTime();
        if (!Number.isFinite(endTimeMs)) return null;

        // The 15m window starts at eventStartTime
        const startTimeMs = eventStart
            ? new Date(eventStart).getTime()
            : endTimeMs - 15 * 60_000; // fallback: assume 15m before end

        if (!Number.isFinite(startTimeMs)) return null;

        // Extract resolved outcome from outcomePrices
        const outcome = extractOutcome(m);
        if (!outcome) return null;

        // Extract clob token IDs
        const tokenIds = extractClobTokenIds(m);

        // Strike price will be resolved from Binance candles at startTimeMs
        // We set it to null here and resolve it later in the backtest runner
        return {
            conditionId: m.conditionId || m.id || null,
            slug: m.slug || "",
            question: m.question || event.title || "",
            startTimeMs,
            endTimeMs,
            durationMs: endTimeMs - startTimeMs,
            strikePrice: null, // resolved later from Binance candle at startTimeMs
            outcome, // "UP" or "DOWN"
            tokens: tokenIds,
            eventId: event.id || null,
            _raw: {
                marketId: m.id,
                closed: m.closed,
                umaResolutionStatus: m.umaResolutionStatus,
                outcomePrices: m.outcomePrices
            }
        };
    } catch {
        return null;
    }
}

/**
 * Extract resolved outcome from outcomePrices.
 *
 * outcomePrices is a JSON string: '["1","0"]' means Up won, '["0","1"]' means Down won.
 * outcomes is a JSON string: '["Up","Down"]'
 *
 * @returns {"UP"|"DOWN"|null}
 */
function extractOutcome(m) {
    try {
        const outcomePrices = typeof m.outcomePrices === "string"
            ? JSON.parse(m.outcomePrices)
            : m.outcomePrices;

        const outcomes = typeof m.outcomes === "string"
            ? JSON.parse(m.outcomes)
            : m.outcomes;

        if (!Array.isArray(outcomePrices) || outcomePrices.length < 2) return null;
        if (!Array.isArray(outcomes) || outcomes.length < 2) return null;

        // Find which outcome has price = 1 (the winner)
        for (let i = 0; i < outcomePrices.length; i++) {
            const price = Number(outcomePrices[i]);
            if (price > 0.9) {
                const label = (outcomes[i] || "").toLowerCase();
                if (label === "up" || label === "yes") return "UP";
                if (label === "down" || label === "no") return "DOWN";
            }
        }
    } catch {
        // JSON parse failed
    }

    // Fallback: check umaResolutionStatus + manual resolution
    if (m.umaResolutionStatus === "resolved") {
        if (m.resolution === "Yes" || m.resolution === "yes") return "UP";
        if (m.resolution === "No" || m.resolution === "no") return "DOWN";
    }

    return null;
}

/**
 * Extract CLOB token IDs from clobTokenIds field.
 *
 * clobTokenIds is a JSON string: '["tokenId1", "tokenId2"]'
 * First = Up token, Second = Down token (matching outcomes order)
 */
function extractClobTokenIds(m) {
    const result = { upTokenId: null, downTokenId: null };

    try {
        const ids = typeof m.clobTokenIds === "string"
            ? JSON.parse(m.clobTokenIds)
            : m.clobTokenIds;

        if (Array.isArray(ids) && ids.length >= 2) {
            result.upTokenId = ids[0];
            result.downTokenId = ids[1];
        }
    } catch {
        // JSON parse failed
    }

    return result;
}

// ─── Historical Price History (CLOB) ───────────────────────────────────

/**
 * Fetch historical token price snapshots from the CLOB /prices-history endpoint.
 *
 * Returns a Map<number, { marketUp, marketDown }> keyed by timestamp (ms),
 * suitable for passing to createProbabilityProxy as historicalPrices.
 *
 * The CLOB endpoint: GET /prices-history?market=<conditionId>&interval=1m&fidelity=1
 *   Returns an array of { t: unixTimestampSec, p: price } for each token.
 *
 * If the API call fails or returns empty data, returns null (caller should
 * fall back to proxy mode).
 *
 * @param {object} market – parsed market with tokens.upTokenId and conditionId
 * @returns {Promise<Map|null>}
 */
export async function fetchTokenPriceHistory(market) {
    const tokenId = market.tokens?.upTokenId;
    if (!tokenId) {
        return null; // no token ID available, can't fetch
    }

    const cacheKey = `price_history_${tokenId}`;
    const cached = getCached(cacheKey);
    if (cached) {
        // Reconstruct Map from cached array
        const map = new Map();
        for (const entry of cached) {
            map.set(entry.t, { marketUp: entry.up, marketDown: entry.down });
        }
        return map.size > 0 ? map : null;
    }

    try {
        // CLOB prices-history uses tokenID as 'market', startTs/endTs in Unix seconds
        // Include 60min warmup so we have prices for early ticks
        const warmupSec = 60 * 60;
        const startTs = Math.floor(market.startTimeMs / 1000) - warmupSec;
        const endTs = Math.ceil(market.endTimeMs / 1000);
        const url = `${CONFIG.clobBaseUrl}/prices-history?market=${tokenId}&startTs=${startTs}&endTs=${endTs}&fidelity=1`;
        const res = await rateLimitedFetch(url);
        if (!res.ok) {
            console.log(`[HIST] Price history fetch failed for ${market.slug}: HTTP ${res.status}`);
            return null;
        }

        const data = await res.json();
        // Response format: { history: [ { t: unixSec, p: "0.65" }, ... ] }
        const history = data?.history || data;  // handle both { history: [...] } and raw [...]
        if (!history || !Array.isArray(history) || history.length === 0) {
            // Some CLOB markets don't have price history
            return null;
        }

        const priceMap = new Map();
        const historyArray = [];

        for (const point of history) {
            const tMs = (point.t || 0) * 1000; // API returns seconds → ms
            const upPrice = Number(point.p) || 0.5;
            if (tMs > 0 && upPrice > 0 && upPrice < 1) {
                const entry = { marketUp: upPrice, marketDown: 1 - upPrice };
                priceMap.set(tMs, entry);
                historyArray.push({ t: tMs, up: upPrice, down: 1 - upPrice });
            }
        }

        // Cache for re-use (only if non-empty)
        if (historyArray.length > 0) {
            setCached(cacheKey, historyArray);
        }

        console.log(`[HIST] Fetched ${priceMap.size} price snapshots for ${market.slug}`);
        return priceMap.size > 0 ? priceMap : null;
    } catch (err) {
        console.log(`[HIST] Price history error for ${market.slug}: ${err.message}`);
        return null;
    }
}
