/**
 * Historical Market Loader
 *
 * Fetches closed/resolved BTC 15m markets from the Polymarket Gamma API
 * via the /events endpoint with series_id filtering, pagination, and date range.
 */
import { CONFIG } from "../config.js";
import { rateLimitedFetch } from "../backtest/rate_limiter.js";
import { getCached, setCached } from "../backtest/cache_manager.js";
import { GammaMarket, GammaEvent } from "./polymarket.js";

const PAGE_SIZE = 50;

export interface BacktestMarket {
    conditionId: string | null;
    slug: string;
    question: string;
    startTimeMs: number;
    endTimeMs: number;
    durationMs: number;
    strikePrice: number | null;
    outcome: "UP" | "DOWN" | null;
    tokens: { upTokenId: string | null; downTokenId: string | null };
    eventId: string | null;
    _raw: {
        marketId: string;
        closed: boolean | undefined;
        umaResolutionStatus: string | undefined;
        outcomePrices: string | number[] | undefined;
    };
}

export interface HistoricalOptions {
    seriesId?: string;
    from?: string;
    to?: string;
    maxMarkets?: number;
}

/**
 * Fetch closed events for a series_id with pagination.
 */
export async function fetchClosedMarkets({ seriesId, from, to, maxMarkets = 200 }: HistoricalOptions = {}): Promise<BacktestMarket[]> {
    const sid = seriesId || CONFIG.polymarket.seriesId || "10192";
    const cacheKey = `markets_${sid}_${from || "all"}_${to || "all"}_${maxMarkets}`;

    const cached = getCached<BacktestMarket[]>(cacheKey);
    if (cached) {
        console.log(`[HIST] Using cached markets (${cached.length} markets)`);
        return cached;
    }

    console.log(`[HIST] Fetching closed events for series_id=${sid} ...`);

    const fromMs = from ? new Date(from + "T00:00:00Z").getTime() : 0;
    const toMs = to ? new Date(to + "T23:59:59Z").getTime() : Date.now();

    const allMarkets: BacktestMarket[] = [];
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
        const events: GammaEvent[] = await res.json() as unknown as GammaEvent[];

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

                if (parsed.endTimeMs < fromMs || parsed.endTimeMs > toMs) continue;

                allMarkets.push(parsed);
            }
        }

        offset += PAGE_SIZE;
        if (events.length < PAGE_SIZE) hasMore = false;

        if (totalEventsScanned > 50_000) {
            console.log(`[HIST] Scanned ${totalEventsScanned} events, stopping pagination (safety limit).`);
            break;
        }
    }

    allMarkets.sort((a, b) => a.endTimeMs - b.endTimeMs);

    let selectedMarkets = allMarkets;
    if (allMarkets.length > maxMarkets) {
        selectedMarkets = allMarkets.slice(-maxMarkets);
        console.log(`[HIST] Selected most recent ${maxMarkets} markets from ${allMarkets.length} total`);
    }

    console.log(`[HIST] Loaded ${allMarkets.length} closed markets from ${totalEventsScanned} events scanned (${from || "start"} → ${to || "now"}), returning ${selectedMarkets.length}`);

    if (selectedMarkets.length > 0) {
        setCached(cacheKey, selectedMarkets);
    }

    return selectedMarkets;
}

/**
 * Parse a Gamma API market object into our backtest format.
 */
function parseMarket(m: GammaMarket, event: GammaEvent): BacktestMarket | null {
    try {
        const endDate = m.endDate || m.endDateIso;
        const eventStart = m.eventStartTime || event.startDate;

        if (!endDate) return null;

        const endTimeMs = new Date(endDate).getTime();
        if (!Number.isFinite(endTimeMs)) return null;

        const startTimeMs = eventStart
            ? new Date(eventStart).getTime()
            : endTimeMs - 15 * 60_000;

        if (!Number.isFinite(startTimeMs)) return null;

        const outcome = extractOutcome(m);
        if (!outcome) return null;

        const tokenIds = extractClobTokenIds(m);

        return {
            conditionId: m.conditionId || m.id || null,
            slug: m.slug || "",
            question: m.question || event.title || "",
            startTimeMs,
            endTimeMs,
            durationMs: endTimeMs - startTimeMs,
            strikePrice: null,
            outcome,
            tokens: tokenIds,
            eventId: event.id || null,
            _raw: {
                marketId: m.id,
                closed: m.closed,
                umaResolutionStatus: m.umaResolutionStatus,
                outcomePrices: m.outcomePrices
            }
        };
    }
    catch {
        return null;
    }
}

/**
 * Extract resolved outcome from outcomePrices.
 */
function extractOutcome(m: GammaMarket): "UP" | "DOWN" | null {
    try {
        const outcomePrices = typeof m.outcomePrices === "string"
            ? JSON.parse(m.outcomePrices)
            : m.outcomePrices;

        const outcomes = typeof m.outcomes === "string"
            ? JSON.parse(m.outcomes)
            : m.outcomes;

        if (!Array.isArray(outcomePrices) || outcomePrices.length < 2) return null;
        if (!Array.isArray(outcomes) || outcomes.length < 2) return null;

        for (let i = 0; i < outcomePrices.length; i++) {
            const price = Number(outcomePrices[i]);
            if (price > 0.9) {
                const label = (outcomes[i] || "").toLowerCase();
                if (label === "up" || label === "yes") return "UP";
                if (label === "down" || label === "no") return "DOWN";
            }
        }
    }
    catch {
        // JSON parse failed
    }

    if (m.umaResolutionStatus === "resolved") {
        if (m.resolution === "Yes" || m.resolution === "yes") return "UP";
        if (m.resolution === "No" || m.resolution === "no") return "DOWN";
    }

    return null;
}

/**
 * Extract CLOB token IDs from clobTokenIds field.
 */
function extractClobTokenIds(m: GammaMarket): { upTokenId: string | null; downTokenId: string | null } {
    const result: { upTokenId: string | null; downTokenId: string | null } = { upTokenId: null, downTokenId: null };
    try {
        const ids = typeof m.clobTokenIds === "string"
            ? JSON.parse(m.clobTokenIds)
            : m.clobTokenIds;

        if (Array.isArray(ids) && ids.length >= 2) {
            result.upTokenId = ids[0];
            result.downTokenId = ids[1];
        }
    }
    catch {
        // JSON parse failed
    }
    return result;
}

export type TokenPriceHistory = { t: number; up: number; down: number };

/**
 * Fetch historical token price snapshots from the CLOB /prices-history endpoint.
 */
export async function fetchTokenPriceHistory(market: BacktestMarket): Promise<Map<number, { marketUp: number; marketDown: number }> | null> {
    const tokenId = market.tokens?.upTokenId;
    if (!tokenId) {
        return null;
    }

    const cacheKey = `price_history_${tokenId}`;
    const cached = getCached<TokenPriceHistory[]>(cacheKey);
    if (cached) {
        const map = new Map<number, { marketUp: number; marketDown: number }>();
        for (const entry of cached) {
            map.set(entry.t, { marketUp: entry.up, marketDown: entry.down });
        }
        return map.size > 0 ? map : null;
    }

    try {
        const warmupSec = 60 * 60;
        const startTs = Math.floor(market.startTimeMs / 1000) - warmupSec;
        const endTs = Math.ceil(market.endTimeMs / 1000);

        const url = `${CONFIG.clobBaseUrl}/prices-history?market=${tokenId}&startTs=${startTs}&endTs=${endTs}&fidelity=1`;
        const res = await rateLimitedFetch(url);

        if (!res.ok) {
            console.log(`[HIST] Price history fetch failed for ${market.slug}: HTTP ${res.status}`);
            return null;
        }

        const data = await res.json() as any;
        const history: any[] = Array.isArray(data) ? data : (data?.history || []);

        if (!history || history.length === 0) {
            return null;
        }

        const priceMap = new Map<number, { marketUp: number; marketDown: number }>();
        const historyArray: TokenPriceHistory[] = [];

        for (const point of history) {
            const tMs = (point.t || 0) * 1000;
            const upPrice = Number(point.p) || 0.5;

            if (tMs > 0 && upPrice > 0 && upPrice < 1) {
                const entry = { marketUp: upPrice, marketDown: 1 - upPrice };
                priceMap.set(tMs, entry);
                historyArray.push({ t: tMs, up: upPrice, down: 1 - upPrice });
            }
        }

        if (historyArray.length > 0) {
            setCached(cacheKey, historyArray);
        }

        console.log(`[HIST] Fetched ${priceMap.size} price snapshots for ${market.slug}`);
        return priceMap.size > 0 ? priceMap : null;
    }
    catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`[HIST] Price history error for ${market.slug}: ${message}`);
        return null;
    }
}
