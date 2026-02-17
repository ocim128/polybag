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

// ─── Seeded PRNG (Mulberry32) ──────────────────────────────────────────

function mulberry32(seed) {
    let s = seed | 0;
    return function () {
        s = (s + 0x6D2B79F5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ─── Independent Probability Model ─────────────────────────────────────
// Independent model. Uses simple realized-vol + normal CDF.

/**
 * Abramowitz & Stegun normal CDF approximation.
 * @param {number} x
 * @returns {number} Φ(x)
 */
function normalCDF(x) {
    if (x < -8) return 0;
    if (x > 8) return 1;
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
 * @param {Array} candles1m
 * @returns {{ sigma: number, regime: string }}
 */
function simpleRealizedVol(candles1m) {
    if (!candles1m || candles1m.length < 5) {
        return { sigma: 0.0005, regime: "STABLE" };
    }

    // Use last 30 candles for vol estimate
    const recent = candles1m.slice(-30);
    const returns = [];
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

    // Regime: SPIKE if per-minute σ > 0.002 (≈0.2% per minute)
    const regime = sigma > 0.002 ? "SPIKE" : "STABLE";

    return { sigma: Math.max(0.0001, sigma), regime };
}

/**
 * Independent probability estimate using normal CDF.
 * Completely separate from the strategy's own scoring model.
 *
 * P(Up) = Φ(moneyness / (σ * √minutesLeft))
 *   where moneyness = ln(currentPrice / strikePrice)
 *
 * @param {number} currentPrice
 * @param {number} strikePrice
 * @param {number} sigma – per-minute realized vol
 * @param {number} minutesLeft
 * @returns {number} – probability of UP
 */
function independentProbUp(currentPrice, strikePrice, sigma, minutesLeft) {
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

// ─── Public API ────────────────────────────────────────────────────────

/**
 * Create a probability proxy generator.
 *
 * @param {object} [opts]
 * @param {number} [opts.seed]      – RNG seed for reproducibility
 * @param {string} [opts.mode]      – "historical_market" or "approx_proxy"
 * @param {Map}    [opts.historicalPrices] – Map<timestampMs, { marketUp, marketDown }>
 * @returns {{ getSnapshot: function }}
 */
export function createProbabilityProxy({ seed = 42, mode = "approx_proxy", historicalPrices = null } = {}) {
    const rng = mulberry32(seed);
    const isHistorical = mode === "historical_market" && historicalPrices && historicalPrices.size > 0;

    /**
     * Generate a market probability snapshot at replay time T.
     *
     * @param {object} params
     * @param {number} params.currentPrice
     * @param {number} params.strikePrice
     * @param {number} params.minutesLeft
     * @param {Array}  params.candles1m
     * @param {number} [params.tickTimeMs]   – exact tick timestamp (for historical lookup)
     * @param {number} [params.noiseScale]   – noise magnitude (default 0.04 = 4%)
     * @returns {{ marketUp, marketDown, orderbook, prevOrderbook, polyBookState, _meta }}
     */
    function getSnapshot({ currentPrice, strikePrice, minutesLeft, candles1m, tickTimeMs, noiseScale = 0.04 }) {
        let marketUp, probabilitySource;

        if (isHistorical && tickTimeMs) {
            // ── Mode 1: Historical market prices ──
            const hist = findClosestHistorical(historicalPrices, tickTimeMs, 120_000);
            if (hist) {
                marketUp = Math.max(0.01, Math.min(0.99, hist.marketUp));
                probabilitySource = "historical";
            } else {
                // Fallback to proxy for this tick
                const fallback = computeProxyProbability(currentPrice, strikePrice, minutesLeft, candles1m, rng, noiseScale);
                marketUp = fallback;
                probabilitySource = "proxy";
            }
        } else {
            // ── Mode 2: Independent proxy model ──
            marketUp = computeProxyProbability(currentPrice, strikePrice, minutesLeft, candles1m, rng, noiseScale);
            probabilitySource = "proxy";
        }

        const marketDown = Math.max(0.01, Math.min(0.99, 1 - marketUp));

        // Synthesize orderbook (always proxy for now)
        const spreadHalf = 0.01 + rng() * 0.02;
        const baseLiquidity = 200 + rng() * 300;

        const orderbook = {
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
        const prevOrderbook = {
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

        const orderbookSource = "proxy"; // orderbook is always synthesized for now
        const quality = probabilitySource === "historical"
            ? (orderbookSource === "historical" ? "exact" : "hybrid")
            : "approx";

        return {
            marketUp,
            marketDown,
            orderbook,
            prevOrderbook,
            polyBookState,
            _meta: {
                probabilitySource,
                orderbookSource,
                quality,
                mode: isHistorical ? "historical_market" : "approx_proxy"
            }
        };
    }

    return { getSnapshot, mode: isHistorical ? "historical_market" : "approx_proxy" };
}

// ─── Internal Helpers ──────────────────────────────────────────────────

function computeProxyProbability(currentPrice, strikePrice, minutesLeft, candles1m, rng, noiseScale) {
    const vol = simpleRealizedVol(candles1m);
    const baseProb = independentProbUp(currentPrice, strikePrice, vol.sigma, minutesLeft);

    // Add noise to simulate market/model divergence
    const noise = (rng() - 0.5) * noiseScale * 2;
    return Math.max(0.01, Math.min(0.99, baseProb + noise));
}

function findClosestHistorical(pricesMap, tickTimeMs, toleranceMs) {
    // Exact match first
    if (pricesMap.has(tickTimeMs)) return pricesMap.get(tickTimeMs);

    // Search within tolerance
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

// ─── Exports for testing ───────────────────────────────────────────────

export { independentProbUp, simpleRealizedVol, normalCDF };
