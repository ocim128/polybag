/**
 * Market regime detection based on price, VWAP, and volume.
 */

export interface RegimeParams {
    price: number | null;
    vwap: number | null;
    vwapSlope: number | null;
    vwapCrossCount?: number | null;
    volumeRecent?: number | null;
    volumeAvg?: number | null;
}

export type MarketRegime = "CHOP" | "TREND_UP" | "TREND_DOWN" | "RANGE";

export interface RegimeResult {
    regime: MarketRegime;
    reason: string;
}

// ─── Regime Detection ────────────────────────────────────────────────

/**
 * Detect market regime based on technical indicators.
 * @param params - Regime detection inputs
 * @returns Regime classification
 */
export function detectRegime({ price, vwap, vwapSlope, vwapCrossCount = null, volumeRecent = null, volumeAvg = null }: RegimeParams): RegimeResult {
    if (price === null || vwap === null || vwapSlope === null)
        return { regime: "CHOP", reason: "missing_inputs" };

    const above = price > vwap;

    // Explicit null checks to match original logic "if (lowVolume ...)"
    const lowVolume = volumeRecent !== null && volumeAvg !== null
        ? volumeRecent < 0.6 * volumeAvg
        : false;

    if (lowVolume && Math.abs((price - vwap) / vwap) < 0.001) {
        return { regime: "CHOP", reason: "low_volume_flat" };
    }

    if (above && vwapSlope > 0) {
        return { regime: "TREND_UP", reason: "price_above_vwap_slope_up" };
    }

    if (!above && vwapSlope < 0) {
        return { regime: "TREND_DOWN", reason: "price_below_vwap_slope_down" };
    }

    if (vwapCrossCount !== null && vwapCrossCount >= 3) {
        return { regime: "RANGE", reason: "frequent_vwap_cross" };
    }

    return { regime: "RANGE", reason: "default" };
}
