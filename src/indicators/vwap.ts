/**
 * VWAP (Volume Weighted Average Price) indicator calculation.
 */

export interface VwapCandle {
    high: number;
    low: number;
    close: number;
    volume: number;
}

// ─── Session VWAP ────────────────────────────────────────────────────

/**
 * Compute VWAP for a session (cumulative).
 * @param candles - Array of candles with volume
 * @returns VWAP value or null if no volume
 */
export function computeSessionVwap(candles: VwapCandle[]): number | null {
    if (!Array.isArray(candles) || candles.length === 0) return null;

    let pv = 0;
    let v = 0;

    for (const c of candles) {
        const tp = (c.high + c.low + c.close) / 3;
        pv += tp * c.volume;
        v += c.volume;
    }

    if (v === 0) return null;
    return pv / v;
}

// ─── VWAP Series ─────────────────────────────────────────────────────

/**
 * Compute VWAP series (cumulative at each point).
 * @param candles - Array of candles with volume
 * @returns Array of VWAP values (null if no volume at that point)
 */
export function computeVwapSeries(candles: VwapCandle[]): (number | null)[] {
    const series: (number | null)[] = [];
    for (let i = 0; i < candles.length; i += 1) {
        const sub = candles.slice(0, i + 1);
        series.push(computeSessionVwap(sub));
    }
    return series;
}
