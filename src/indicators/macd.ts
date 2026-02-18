/**
 * MACD (Moving Average Convergence Divergence) indicator calculation.
 */

interface MacdResult {
    macd: number;
    signal: number;
    hist: number;
    histDelta: number | null;
}

// ─── EMA Calculation ─────────────────────────────────────────────────

/**
 * Calculate Exponential Moving Average.
 * @param values - Array of values
 * @param period - EMA period
 * @returns EMA value or null if insufficient data
 */
function ema(values: number[], period: number): number | null {
    if (!Array.isArray(values) || values.length < period)
        return null;

    const k = 2 / (period + 1);
    let prev = values[0];
    for (let i = 1; i < values.length; i += 1) {
        prev = values[i] * k + prev * (1 - k);
    }
    return prev;
}

// ─── MACD Calculation ────────────────────────────────────────────────

/**
 * Compute MACD indicator values.
 * @param closes - Array of closing prices
 * @param fast - Fast EMA period
 * @param slow - Slow EMA period
 * @param signal - Signal line period
 * @returns MACD result or null if insufficient data
 */
export function computeMacd(closes: number[], fast: number, slow: number, signal: number): MacdResult | null {
    if (!Array.isArray(closes) || closes.length < slow + signal)
        return null;

    const fastEma = ema(closes, fast);
    const slowEma = ema(closes, slow);

    if (fastEma === null || slowEma === null)
        return null;

    const macdLine = fastEma - slowEma;
    const macdSeries: number[] = [];

    // Note: This inefficient loop is preserved for exact parity with original JS logic
    for (let i = 0; i < closes.length; i += 1) {
        const sub = closes.slice(0, i + 1);
        const f = ema(sub, fast);
        const s = ema(sub, slow);

        if (f === null || s === null)
            continue;

        macdSeries.push(f - s);
    }

    const signalLine = ema(macdSeries, signal);
    if (signalLine === null)
        return null;

    const hist = macdLine - signalLine;
    const lastHist = hist;
    const prevSignal = macdSeries.length >= signal + 1
        ? ema(macdSeries.slice(0, macdSeries.length - 1), signal)
        : null;
    const prevHist = prevSignal === null ? null : macdSeries[macdSeries.length - 2] - prevSignal;

    return {
        macd: macdLine,
        signal: signalLine,
        hist,
        histDelta: prevHist === null ? null : lastHist - prevHist
    };
}
