/**
 * Polymarket Gamma API Client
 */
import { CONFIG } from "../config.js";

function toNumber(x: any): number | null {
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
}

// ─── Interfaces ──────────────────────────────────────────────────────

export interface GammaMarket {
    id: string;
    slug: string;
    question: string;
    conditionId?: string;
    active?: boolean;
    closed?: boolean;
    endDate?: string;
    endDateIso?: string;
    startDate?: string;
    startTime?: string;
    eventStartTime?: string;
    outcomePrices?: string | number[];
    outcomes?: string | string[];
    clobTokenIds?: string | string[];
    umaResolutionStatus?: string;
    resolution?: string;
    seriesSlug?: string;
    events?: any[]; // Recursive structure potentially
    [key: string]: any;
}

export interface GammaEvent {
    id: string;
    title: string;
    startDate?: string;
    markets?: GammaMarket[];
    series?: Array<{ slug: string }>;
    seriesSlug?: string;
    [key: string]: any;
}

export interface OfficialOutcomeResult {
    outcome: "UP" | "DOWN" | null;
    resolved: boolean;
    source?: string;
    outcomePrices?: number[];
}

export interface ClobOrderBook {
    bids: Array<{ price: string; size: string }>;
    asks: Array<{ price: string; size: string }>;
    [key: string]: any;
}

export interface OrderBookSummary {
    bestBid: number | null;
    bestAsk: number | null;
    spread: number | null;
    bidLiquidity: number;
    askLiquidity: number;
}

// ─── API Functions ───────────────────────────────────────────────────

/** Fetch market by slug */
export async function fetchMarketBySlug(slug: string): Promise<GammaMarket | null> {
    const url = new URL("/markets", CONFIG.gammaBaseUrl);
    url.searchParams.set("slug", slug);

    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Gamma markets error: ${res.status} ${await res.text()}`);
    }

    const data = await res.json();
    const market = Array.isArray(data) ? data[0] : data;

    if (!market) return null;
    return market as GammaMarket;
}

/**
 * Extract official resolved outcome from Gamma market data.
 * @param market - Gamma API market object
 * @returns Outcome info
 */
function extractOfficialOutcome(market: GammaMarket | null): OfficialOutcomeResult {
    if (!market) return { outcome: null, resolved: false };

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

        for (let i = 0; i < outcomePrices.length; i++) {
            const price = Number(outcomePrices[i]);
            if (price > 0.9) {
                const label = (outcomes?.[i] || "").toLowerCase();

                if (label === "up" || label === "yes")
                    return { outcome: "UP", resolved: true, outcomePrices };

                if (label === "down" || label === "no")
                    return { outcome: "DOWN", resolved: true, outcomePrices };
            }
        }
    }
    catch {
        // JSON parse failed
    }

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

const _outcomeCache = new Map<string, { result: OfficialOutcomeResult; cachedAt: number }>();
const OUTCOME_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Fetch official resolved outcome for a market by slug.
 * @param slug - Market slug
 * @param opts - Options
 * @returns Outcome info with source
 */
export async function fetchOfficialOutcome(slug: string, { forceRefresh = false } = {}): Promise<OfficialOutcomeResult> {
    if (!slug) return { outcome: null, resolved: false, source: "no_slug" };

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
        _outcomeCache.set(slug, { result, cachedAt: Date.now() });
        return { ...result, source: "api" };
    }
    catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`[OUTCOME] Failed to fetch official outcome for ${slug}: ${message}`);
        return { outcome: null, resolved: false, source: "error" };
    }
}

/** Clear outcome cache (useful for testing) */
export function clearOutcomeCache(): void {
    _outcomeCache.clear();
}

/** Fetch markets by series slug */
export async function fetchMarketsBySeriesSlug({ seriesSlug, limit = 50 }: { seriesSlug: string; limit?: number }): Promise<GammaMarket[]> {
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

/** Fetch live events by series ID */
export async function fetchLiveEventsBySeriesId({ seriesId, limit = 20 }: { seriesId: string; limit?: number }): Promise<GammaEvent[]> {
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

/** Flatten events to markets array */
export function flattenEventMarkets(events: GammaEvent[]): GammaMarket[] {
    const out: GammaMarket[] = [];
    for (const e of Array.isArray(events) ? events : []) {
        const markets = Array.isArray(e.markets) ? e.markets : [];
        for (const m of markets) {
            out.push(m);
        }
    }
    return out;
}

/** Fetch active markets */
export async function fetchActiveMarkets({ limit = 200, offset = 0 } = {}): Promise<GammaMarket[]> {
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

function safeTimeMs(x: any): number | null {
    if (!x) return null;
    const t = new Date(x).getTime();
    return Number.isFinite(t) ? t : null;
}

/** Pick the latest live market from list */
export function pickLatestLiveMarket(markets: GammaMarket[], nowMs: number = Date.now()): GammaMarket | null {
    if (!Array.isArray(markets) || markets.length === 0) return null;

    const enriched = markets
        .map((m) => {
            const endMs = safeTimeMs(m.endDate);
            const startMs = safeTimeMs(m.eventStartTime ?? m.startTime ?? m.startDate);
            return { m, endMs, startMs };
        })
        .filter((x): x is { m: GammaMarket; endMs: number; startMs: number | null } => x.endMs !== null);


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

function marketHasSeriesSlug(market: GammaMarket, seriesSlug: string): boolean {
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

/** Filter BTC up/down 15m markets */
export function filterBtcUpDown15mMarkets(markets: GammaMarket[], { seriesSlug, slugPrefix }: { seriesSlug?: string; slugPrefix?: string } = {}): GammaMarket[] {
    const prefix = (slugPrefix ?? "").toLowerCase();
    const wantedSeries = (seriesSlug ?? "").toLowerCase();

    return (Array.isArray(markets) ? markets : []).filter((m) => {
        const slug = String(m.slug ?? "").toLowerCase();
        const matchesPrefix = prefix ? slug.startsWith(prefix) : false;
        const matchesSeries = wantedSeries ? marketHasSeriesSlug(m, wantedSeries) : false;
        return matchesPrefix || matchesSeries;
    });
}

/** Fetch CLOB price */
export async function fetchClobPrice({ tokenId, side }: { tokenId: string; side: string }): Promise<number | null> {
    const url = new URL("/price", CONFIG.clobBaseUrl);
    url.searchParams.set("token_id", tokenId);
    url.searchParams.set("side", side);

    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`CLOB price error: ${res.status} ${await res.text()}`);
    }

    const data = await res.json() as any;
    return toNumber(data.price);
}

/** Fetch order book from CLOB */
export async function fetchOrderBook({ tokenId }: { tokenId: string }): Promise<ClobOrderBook> {
    const url = new URL("/book", CONFIG.clobBaseUrl);
    url.searchParams.set("token_id", tokenId);

    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`CLOB book error: ${res.status} ${await res.text()}`);
    }

    return await res.json() as unknown as ClobOrderBook;
}

/** Summarize order book */
export function summarizeOrderBook(book: ClobOrderBook, depthLevels: number = 5): OrderBookSummary {
    const bids = Array.isArray(book?.bids) ? book.bids : [];
    const asks = Array.isArray(book?.asks) ? book.asks : [];

    const bestBid = bids.length
        ? bids.reduce((best: number | null, lvl) => {
            const p = toNumber(lvl.price);
            if (p === null) return best;
            if (best === null) return p;
            return Math.max(best, p);
        }, null)
        : null;

    const bestAsk = asks.length
        ? asks.reduce((best: number | null, lvl) => {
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
