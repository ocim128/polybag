/**
 * Heikin-Ashi candle calculation and consecutive count utilities.
 */

interface Candle {
    open: number;
    high: number;
    low: number;
    close: number;
    [key: string]: any; // Allow extensibility
}

interface HeikinAshiCandle extends Candle {
    isGreen: boolean;
    body: number;
}

// ─── Heikin-Ashi Calculation ─────────────────────────────────────────

/**
 * Compute Heikin-Ashi candles from standard OHLC candles.
 * @param candles - Array of OHLC candles
 * @returns Array of Heikin-Ashi candles
 */
export function computeHeikenAshi(candles: Candle[]): HeikinAshiCandle[] {
    if (!Array.isArray(candles) || candles.length === 0)
        return [];

    const ha: HeikinAshiCandle[] = [];

    for (let i = 0; i < candles.length; i += 1) {
        const c = candles[i];
        const haClose = (c.open + c.high + c.low + c.close) / 4;

        const prev = ha[i - 1];
        // Fix: correctly handle first candle case where prev is undefined
        const haOpen = prev
            ? (prev.open + prev.close) / 2
            : (c.open + c.close) / 2;

        const haHigh = Math.max(c.high, haOpen, haClose);
        const haLow = Math.min(c.low, haOpen, haClose);

        ha.push({
            open: haOpen,
            high: haHigh,
            low: haLow,
            close: haClose,
            isGreen: haClose >= haOpen,
            body: Math.abs(haClose - haOpen)
        });
    }

    return ha;
}

// ─── Consecutive Count ───────────────────────────────────────────────

/**
 * Count consecutive candles of the same color at the end of series.
 * @param haCandles - Array of Heikin-Ashi candles
 * @returns Color and count of consecutive candles
 */
export function countConsecutive(haCandles: HeikinAshiCandle[]): { color: "green" | "red" | null; count: number } {
    if (!Array.isArray(haCandles) || haCandles.length === 0)
        return { color: null, count: 0 };

    const last = haCandles[haCandles.length - 1];
    const target = last.isGreen ? "green" : "red";
    let count = 0;

    for (let i = haCandles.length - 1; i >= 0; i -= 1) {
        const c = haCandles[i];
        const color = c.isGreen ? "green" : "red";
        if (color !== target)
            break;
        count += 1;
    }

    return { color: target, count };
}
