import { clamp } from "../utils.js";

// ─── RSI Calculation ─────────────────────────────────────────────────

/**
 * Compute RSI (Relative Strength Index) for a series of closing prices.
 * @param closes - Array of closing prices
 * @param period - RSI period (typically 14)
 * @returns RSI value (0-100) or null if insufficient data
 */
export function computeRsi(closes: number[], period: number): number | null {
    if (!Array.isArray(closes) || closes.length < period + 1)
        return null;

    let gains = 0;
    let losses = 0;

    for (let i = closes.length - period; i < closes.length; i += 1) {
        const prev = closes[i - 1];
        const cur = closes[i];
        const diff = cur - prev;

        if (diff > 0)
            gains += diff;
        else
            losses += -diff;
    }

    const avgGain = gains / period;
    const avgLoss = losses / period;

    if (avgLoss === 0)
        return 100;

    const rs = avgGain / avgLoss;
    const rsi = 100 - 100 / (1 + rs);

    return clamp(rsi, 0, 100);
}

// ─── Simple Moving Average ───────────────────────────────────────────

/**
 * Calculate Simple Moving Average (SMA) of values.
 * @param values - Array of numeric values
 * @param period - SMA period
 * @returns SMA value or null if insufficient data
 */
export function sma(values: number[], period: number): number | null {
    if (!Array.isArray(values) || values.length < period)
        return null;

    const slice = values.slice(values.length - period);
    const sum = slice.reduce((a, b) => a + b, 0);
    return sum / period;
}

// ─── Slope Calculation ───────────────────────────────────────────────

/**
 * Calculate slope of last N points using linear regression.
 * @param values - Array of numeric values
 * @param points - Number of points to use for slope
 * @returns Slope value or null if insufficient data
 */
export function slopeLast(values: number[], points: number): number | null {
    if (!Array.isArray(values) || values.length < points)
        return null;

    const slice = values.slice(values.length - points);
    const first = slice[0];
    const last = slice[slice.length - 1];

    return (last - first) / (points - 1);
}
