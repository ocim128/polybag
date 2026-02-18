/**
 * Application configuration with strict TypeScript types.
 * All environment variable parsing is centralized here.
 */

// ─── Environment Parsing Utilities ───────────────────────────────────

/**
 * Parse a string environment variable with fallback.
 * Uses || to match original JS behavior: empty string triggers fallback.
 */
function parseString(value: string | undefined, fallback: string): string {
    return value || fallback;
}

/**
 * Parse a boolean environment variable (case-insensitive "true" check).
 */
function parseBoolean(value: string | undefined, fallback: boolean): boolean {
    if (value === undefined || value === "") {
        return fallback;
    }
    return value.toLowerCase() === "true";
}

/**
 * Parse a number environment variable with fallback.
 * Matches original: Number(env || fallback) - no finite guards unless specified.
 */
function parseNumber(value: string | undefined, fallback: number): number {
    return Number(value || fallback);
}

/**
 * Parse a non-negative number with finite validation.
 * Used only for reportEveryN which had explicit guards.
 */
function parseNonNegativeFinite(value: string | undefined, fallback: number): number {
    if (value === undefined || value === "") {
        return fallback;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
        return fallback;
    }
    return Math.floor(n);
}

// Removed parseNonNegativeInt - use parseNumber for exact parity with Number(env || fallback)

/**
 * Parse a comma-separated list into trimmed, non-empty strings.
 */
function parseStringList(value: string | undefined): string[] {
    if (value === undefined || value === "") {
        return [];
    }
    return value.split(",").map((s) => s.trim()).filter(Boolean);
}

// ─── Configuration Construction ──────────────────────────────────────

export const CONFIG = {
    // Static configuration values
    symbol: "BTCUSDT",
    binanceBaseUrl: "https://api.binance.com",
    gammaBaseUrl: "https://gamma-api.polymarket.com",
    clobBaseUrl: "https://clob.polymarket.com",
    pollIntervalMs: 1_000,
    candleWindowMinutes: 15,
    vwapSlopeLookbackMinutes: 5,
    rsiPeriod: 14,
    rsiMaPeriod: 14,
    macdFast: 12,
    macdSlow: 26,
    macdSignal: 9,

    // Polymarket configuration
    polymarket: {
        marketSlug: parseString(process.env.POLYMARKET_SLUG, ""),
        seriesId: parseString(process.env.POLYMARKET_SERIES_ID, "10192"),
        seriesSlug: parseString(process.env.POLYMARKET_SERIES_SLUG, "btc-up-or-down-15m"),
        autoSelectLatest: parseBoolean(process.env.POLYMARKET_AUTO_SELECT_LATEST, true),
        liveDataWsUrl: parseString(process.env.POLYMARKET_LIVE_WS_URL, "wss://ws-live-data.polymarket.com"),
        upOutcomeLabel: parseString(process.env.POLYMARKET_UP_LABEL, "Up"),
        downOutcomeLabel: parseString(process.env.POLYMARKET_DOWN_LABEL, "Down")
    },

    // Chainlink configuration
    chainlink: {
        polygonRpcUrls: parseStringList(process.env.POLYGON_RPC_URLS),
        polygonRpcUrl: parseString(process.env.POLYGON_RPC_URL, "https://polygon-rpc.com"),
        polygonWssUrls: parseStringList(process.env.POLYGON_WSS_URLS),
        polygonWssUrl: parseString(process.env.POLYGON_WSS_URL, ""),
        btcUsdAggregator: parseString(process.env.CHAINLINK_BTC_USD_AGGREGATOR, "0xc907E116054Ad103354f2D350FD2514433D57F6f")
    },

    // Multi-Strategy Champion-Challenger Config
    strategies: {
        enabled: (() => {
            const parsed = parseStringList(process.env.STRATEGY_ENABLED);
            return parsed.length > 0
                ? parsed
                : ["v1_baseline", "v2_aggressive", "v3_momentum_confirmed", "v4_contrarian_reversion"];
        })(),
        active: parseString(process.env.STRATEGY_ACTIVE, "v1_baseline"),
        reportEveryN: parseNonNegativeFinite(process.env.STRATEGY_REPORT_INTERVAL, 5)
    },

    // Portfolio Meta-Controller
    meta: {
        enabled: parseBoolean(process.env.META_ENABLE, false),
        maxNewEntriesPerMarket: parseNumber(process.env.META_MAX_NEW_ENTRIES, 1),
        globalBetPctCap: parseNumber(process.env.META_GLOBAL_BET_PCT_CAP, 0.03),
        heartbeatMaxMs: parseNumber(process.env.META_HEARTBEAT_MAX_MS, 250),
        disagreementBlock: parseBoolean(process.env.META_DISAGREEMENT_BLOCK, true),
        consensusThreshold: parseNumber(process.env.META_CONSENSUS_THRESHOLD, 0.6),
        drawdownCooldown: {
            threshold: parseNumber(process.env.META_DD_THRESHOLD, 0.15),
            marketsToSkip: parseNumber(process.env.META_DD_COOLDOWN, 5) // Exact parity: Number(env || 5), allows floats
        }
    }
};
