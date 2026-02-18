/**
 * Market Probability Proxy
 *
 * Provides market UP/DOWN probabilities at replay time T.
 *
 * TWO MODES:
 *   1. "historical_market" — real historical prices from an external source.
 *      Probabilities are NOT generated from the strategy's own model.
 *   2. "approx_proxy"      — fallback when historical prices are unavailable.
 *      Uses an INDEPENDENT simple CDF model to avoid circular scoring bias.
 *      This module does NOT import anything from the strategy scoring engine.
 *
 * The approx_proxy deliberately uses a simplified Black-Scholes-style
 * normal-CDF estimate that is completely separate from the strategy's
 * own scoring logic. This means the strategy can discover genuine
 * model-vs-market disagreement even in backtest, rather than always
 * finding marketUp ≈ fairUp + noise.
 *
 * Metadata on every snapshot:
 *   probabilitySource: "historical" | "proxy"
 *   orderbookSource:   "historical" | "proxy"
 *   quality:           "exact" | "hybrid" | "approx"
 */

// ─── Interfaces ──────────────────────────────────────────────────────

export type ProbMode = "historical_market" | "approx_proxy";
export type Quality = "exact" | "hybrid" | "approx";

export interface ProxyConfig {
    seed?: number;
    mode?: ProbMode;
    historicalPrices?: Map<number, any> | null;
}

export interface SnapshotInput {
    currentPrice: number;
    strikePrice: number;
    minutesLeft: number;
    candles1m: any[]; // Kept loose to avoid cyclic dep on strategy types if not needed
    tickTimeMs?: number;
    noiseScale?: number;
}

export interface OrderBookSide {
    bestBid: number;
    bestAsk: number;
    spread: number;
    bidLiquidity: number;
    askLiquidity: number;
}

export interface OrderBook {
    up: OrderBookSide;
    down: OrderBookSide;
}

export interface ProxySnapshot {
    marketUp: number;
    marketDown: number;
    orderbook: OrderBook;
    prevOrderbook: OrderBook;
    polyBookState: {
        prevMidPrice: number;
        currentMidPrice: number;
    };
    _meta: {
        probabilitySource: "historical" | "proxy";
        orderbookSource: "historical" | "proxy";
        quality: Quality;
        mode: ProbMode;
    };
}

export interface ProbabilityProxy {
    getSnapshot(input: SnapshotInput): ProxySnapshot;
    mode: ProbMode;
}

// ─── Seeded PRNG (Mulberry32) ──────────────────────────────────────────

function mulberry32(seed: number): () => number {
    let s = seed | 0;
    return function () {
        s = (s + 0x6D2B79F5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ─── Independent Probability Model ─────────────────────────────────────

/**
 * Abramowitz & Stegun normal CDF approximation.
 * @param x - Input value
 * @returns Φ(x)
 */
export function normalCDF(x: number): number {
    if (x < -8)
        return 0;
    if (x > 8)
        return 1;

    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
    const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;

    const sign = x < 0 ? -1 : 1;
    x = Math.abs(x);
    const t = 1 / (1 + p * x);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x / 2);

    return 0.5 * (1 + sign * y);
}

/**
 * Simple realized volatility from candle returns (independent of adaptiveVolatility).
 * @param candles1m - 1-minute candles
 * @returns Volatility info
 */
export function simpleRealizedVol(candles1m: any[]): { sigma: number; regime: "SPIKE" | "STABLE" } {
    if (!candles1m || candles1m.length < 5) {
        return { sigma: 0.0005, regime: "STABLE" };
    }

    const recent = candles1m.slice(-30);
    const returns: number[] = [];

    for (let i = 1; i < recent.length; i++) {
        const prev = recent[i - 1].close;
        const curr = recent[i].close;
        if (prev > 0 && curr > 0) {
            returns.push(Math.log(curr / prev));
        }
    }

    if (returns.length < 3) {
        return { sigma: 0.0005, regime: "STABLE" };
    }

    const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
    const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
    const sigma = Math.sqrt(variance);

    const regime = sigma > 0.002 ? "SPIKE" : "STABLE";
    return { sigma: Math.max(0.0001, sigma), regime };
}

/**
 * Independent probability estimate using normal CDF.
 * @param currentPrice - Current BTC price
 * @param strikePrice - Strike price
 * @param sigma - Per-minute realized vol
 * @param minutesLeft - Minutes to settlement
 * @returns Probability of UP
 */
export function independentProbUp(currentPrice: number, strikePrice: number, sigma: number, minutesLeft: number): number {
    if (minutesLeft <= 0) {
        return currentPrice >= strikePrice ? 0.99 : 0.01;
    }

    const moneyness = Math.log(currentPrice / strikePrice);
    const sigmaT = sigma * Math.sqrt(minutesLeft);

    if (sigmaT < 1e-10) {
        return currentPrice >= strikePrice ? 0.99 : 0.01;
    }

    const z = moneyness / sigmaT;
    return Math.max(0.01, Math.min(0.99, normalCDF(z)));
}

// ─── Internal Helpers ──────────────────────────────────────────────────

function computeProxyProbability(currentPrice: number, strikePrice: number, minutesLeft: number, candles1m: any[], rng: () => number, noiseScale: number): number {
    const vol = simpleRealizedVol(candles1m);
    const baseProb = independentProbUp(currentPrice, strikePrice, vol.sigma, minutesLeft);
    const noise = (rng() - 0.5) * noiseScale * 2;
    return Math.max(0.01, Math.min(0.99, baseProb + noise));
}

function findClosestHistorical(pricesMap: Map<number, any>, tickTimeMs: number, toleranceMs: number): any | null {
    if (pricesMap.has(tickTimeMs))
        return pricesMap.get(tickTimeMs);

    let best = null;
    let bestDist = Infinity;

    for (const [ts, data] of pricesMap) {
        const dist = Math.abs(ts - tickTimeMs);
        if (dist <= toleranceMs && dist < bestDist) {
            bestDist = dist;
            best = data;
        }
    }
    return best;
}

// ─── Public API ────────────────────────────────────────────────────────

/**
 * Create a probability proxy generator.
 *
 * @param opts - Configuration options
 * @returns Proxy controller
 */
export function createProbabilityProxy({ seed = 42, mode = "approx_proxy", historicalPrices = null }: ProxyConfig = {}): ProbabilityProxy {
    const rng = mulberry32(seed);
    const isHistorical = mode === "historical_market" && historicalPrices && historicalPrices.size > 0;

    function getSnapshot({ currentPrice, strikePrice, minutesLeft, candles1m, tickTimeMs, noiseScale = 0.04 }: SnapshotInput): ProxySnapshot {
        let marketUp: number;
        let probabilitySource: "historical" | "proxy";

        if (isHistorical && tickTimeMs) {
            const hist = findClosestHistorical(historicalPrices!, tickTimeMs, 120_000);
            if (hist) {
                marketUp = Math.max(0.01, Math.min(0.99, hist.marketUp));
                probabilitySource = "historical";
            }
            else {
                const fallback = computeProxyProbability(currentPrice, strikePrice, minutesLeft, candles1m, rng, noiseScale);
                marketUp = fallback;
                probabilitySource = "proxy";
            }
        }
        else {
            marketUp = computeProxyProbability(currentPrice, strikePrice, minutesLeft, candles1m, rng, noiseScale);
            probabilitySource = "proxy";
        }

        const marketDown = Math.max(0.01, Math.min(0.99, 1 - marketUp));
        const spreadHalf = 0.01 + rng() * 0.02;
        const baseLiquidity = 200 + rng() * 300;

        const orderbook: OrderBook = {
            up: {
                bestBid: Math.max(0.01, marketUp - spreadHalf),
                bestAsk: Math.min(0.99, marketUp + spreadHalf),
                spread: spreadHalf * 2,
                bidLiquidity: baseLiquidity * (0.8 + rng() * 0.4),
                askLiquidity: baseLiquidity * (0.8 + rng() * 0.4)
            },
            down: {
                bestBid: Math.max(0.01, marketDown - spreadHalf),
                bestAsk: Math.min(0.99, marketDown + spreadHalf),
                spread: spreadHalf * 2,
                bidLiquidity: baseLiquidity * (0.8 + rng() * 0.4),
                askLiquidity: baseLiquidity * (0.8 + rng() * 0.4)
            }
        };

        const prevNoise = (rng() - 0.5) * 0.005;
        const prevUp = Math.max(0.01, Math.min(0.99, marketUp + prevNoise));

        const prevOrderbook: OrderBook = {
            up: {
                bestBid: Math.max(0.01, prevUp - spreadHalf),
                bestAsk: Math.min(0.99, prevUp + spreadHalf),
                spread: spreadHalf * 2,
                bidLiquidity: orderbook.up.bidLiquidity * (0.95 + rng() * 0.1),
                askLiquidity: orderbook.up.askLiquidity * (0.95 + rng() * 0.1)
            },
            down: {
                bestBid: Math.max(0.01, (1 - prevUp) - spreadHalf),
                bestAsk: Math.min(0.99, (1 - prevUp) + spreadHalf),
                spread: spreadHalf * 2,
                bidLiquidity: orderbook.down.bidLiquidity * (0.95 + rng() * 0.1),
                askLiquidity: orderbook.down.askLiquidity * (0.95 + rng() * 0.1)
            }
        };

        const polyBookState = {
            prevMidPrice: prevUp,
            currentMidPrice: marketUp
        };

        const quality: Quality = probabilitySource === "historical" ? "hybrid" : "approx";

        return {
            marketUp,
            marketDown,
            orderbook,
            prevOrderbook,
            polyBookState,
            _meta: {
                probabilitySource,
                orderbookSource: "proxy",
                quality,
                mode: isHistorical ? "historical_market" : "approx_proxy"
            }
        };
    }

    return { getSnapshot, mode: isHistorical ? "historical_market" : "approx_proxy" };
}
