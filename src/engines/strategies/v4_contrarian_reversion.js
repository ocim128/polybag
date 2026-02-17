/**
 * v4_contrarian_reversion Strategy — Challenger
 *
 * Fades short-term overpricing/underpricing in calm (STABLE) regimes:
 *   1. Only active when volatility regime is STABLE
 *   2. Enters the OPPOSITE side when market price deviates from fair value
 *      by more than a configurable threshold
 *   3. Only enters when order book imbalance is weak/neutral (avoids
 *      strong one-way flow that could blow through the position)
 *   4. No lag-arb entries
 *   5. Smaller sizing: 1/8 Kelly, max 1% bankroll
 */

import { Strategy } from "../strategy_interface.js";
import {
    adaptiveVolatility,
    fairValueProbability,
    frictionAdjustedMispricing,
    detectStaleBook,
    detectToxicFlow,
    computeBookImbalance
} from "../stat_scorer.js";
import { clamp } from "../../utils.js";

// ─── Strategy Constants ────────────────────────────────────────────────
const REVERSION_EDGE_THRESHOLD = 0.06;  // 6% deviation required to enter
const FRICTION_THRESHOLD = 0.04;  // 4% friction threshold (same as v1)
const KELLY_MULTIPLIER = 0.125; // 1/8 Kelly — very conservative
const MAX_KELLY_FRACTION = 0.01;  // 1% max bankroll per trade
const GAMMA_ZONE_MINUTES = 3;     // standard gamma zone (same as v1)

// Imbalance must be neutral/weak to avoid fighting strong flow
const IMBALANCE_NEUTRAL_LOW = 0.35;  // combinedImbalance >= 0.35
const IMBALANCE_NEUTRAL_HIGH = 0.65;  // combinedImbalance <= 0.65

export class V4ContrarianReversionStrategy extends Strategy {
    constructor() {
        super({
            id: "v4_contrarian_reversion",
            name: "V4 Contrarian Reversion (Challenger)",
            description: "Fades overpricing in STABLE regime when book imbalance is neutral. 1/8 Kelly, 1% max, no lag-arb. Mean-reversion hypothesis."
        });
    }

    evaluate(snapshot) {
        const {
            currentPrice, strikePrice, minutesLeft,
            candles1m,
            marketUp, marketDown,
            orderbook, prevOrderbook,
            binanceTicks, polyBookState,
            bankroll = 1000
        } = snapshot;

        // --- Step 1: Adaptive volatility + regime check ---
        const vol = adaptiveVolatility(candles1m);
        const isStable = vol.regime === "STABLE";

        // --- Step 2: Fair-value probability ---
        const fair = fairValueProbability(currentPrice, strikePrice, vol.sigma, minutesLeft);

        // --- Step 3: Explicit contrarian overpricing detection ---
        // If marketUp - fairUp >= threshold → UP is OVERPRICED → buy DOWN
        // If marketDown - fairDown >= threshold → DOWN is OVERPRICED → buy UP
        // If neither holds, NO_TRADE (never fall back to mispricing.side)
        const fairDown = 1 - fair.fairUp;
        const mktUp = marketUp ?? 0.5;
        const mktDown = marketDown ?? 0.5;
        const upOverpricing = mktUp - fair.fairUp;      // positive = UP is overpriced
        const downOverpricing = mktDown - fairDown;      // positive = DOWN is overpriced

        let contrarianSide = null;
        let contrarianEdge = 0;

        if (upOverpricing >= REVERSION_EDGE_THRESHOLD && upOverpricing >= downOverpricing) {
            // UP is overpriced → fade it → buy DOWN
            contrarianSide = "DOWN";
            contrarianEdge = upOverpricing;
        } else if (downOverpricing >= REVERSION_EDGE_THRESHOLD) {
            // DOWN is overpriced → fade it → buy UP
            contrarianSide = "UP";
            contrarianEdge = downOverpricing;
        }
        // If neither side overpriced beyond threshold, contrarianSide stays null → NO_TRADE

        // Use the standard mispricing pipeline for friction calculation
        const mispricing = frictionAdjustedMispricing(fair.fairUp, marketUp, marketDown, orderbook);

        // --- Step 4: Lag-Arb (compute but NEVER act on it) ---
        const lagArb = detectStaleBook(binanceTicks, polyBookState);

        // --- Step 5: Toxic flow ---
        const upToxic = detectToxicFlow(orderbook?.up, prevOrderbook?.up);
        const downToxic = detectToxicFlow(orderbook?.down, prevOrderbook?.down);
        const isToxic = upToxic.toxic || downToxic.toxic;
        const toxicReason = upToxic.reason || downToxic.reason;

        // --- Step 6: Book imbalance + neutral check ---
        const bookImbalance = computeBookImbalance(orderbook?.up, orderbook?.down);
        const ci = bookImbalance.combinedImbalance;
        const isNeutralFlow = ci !== null
            ? (ci >= IMBALANCE_NEUTRAL_LOW && ci <= IMBALANCE_NEUTRAL_HIGH)
            : true; // if unknown, allow (defensive)

        // --- Step 7: Position sizing (1/8 Kelly, very conservative) ---
        // tradeSide is ONLY from contrarian signal — never fall back to mispricing.side
        const tradeSide = contrarianSide;
        const modelProb = tradeSide === "UP" ? fair.fairUp : tradeSide === "DOWN" ? fairDown : 0;
        const sidePrice = tradeSide === "UP" ? marketUp : tradeSide === "DOWN" ? marketDown : null;

        let sizing = { kellyFraction: 0, betSize: 0, ev: 0 };
        if (
            tradeSide !== null &&
            Number.isFinite(modelProb) && modelProb > 0 && modelProb < 1 &&
            Number.isFinite(sidePrice) && sidePrice > 0 && sidePrice < 1 &&
            Number.isFinite(bankroll) && bankroll > 0
        ) {
            const b = (1 - sidePrice) / sidePrice;
            const p = modelProb;
            const q = 1 - p;
            const rawKelly = (b * p - q) / b;

            if (rawKelly > 0) {
                const fractionalKelly = rawKelly * KELLY_MULTIPLIER;
                const kellyFraction = clamp(fractionalKelly, 0, MAX_KELLY_FRACTION);
                const betSize = Math.floor(bankroll * kellyFraction * 100) / 100;
                const ev = p * (1 - sidePrice) - q * sidePrice;
                sizing = { kellyFraction, betSize, ev };
            }
        }

        // --- Step 8: Divergence (same calc as v1) ---
        const DIVERGENCE_FAIR_THRESHOLD = 0.60;
        const DIVERGENCE_FLOW_THRESHOLD_LOW = 0.30;
        const DIVERGENCE_FLOW_THRESHOLD_HIGH = 0.70;
        let isDivergent = false;
        let divergenceMathSays = null;
        let divergenceFlowSays = null;

        if (fair.fairUp > DIVERGENCE_FAIR_THRESHOLD && ci !== null && ci < DIVERGENCE_FLOW_THRESHOLD_LOW) {
            isDivergent = true; divergenceMathSays = "UP"; divergenceFlowSays = "DOWN";
        } else if (fair.fairUp < (1 - DIVERGENCE_FAIR_THRESHOLD) && ci !== null && ci > DIVERGENCE_FLOW_THRESHOLD_HIGH) {
            isDivergent = true; divergenceMathSays = "DOWN"; divergenceFlowSays = "UP";
        }

        // --- Step 9: Side-specific friction gate for contrarianSide ---
        // mispricing object is kept for telemetry only; gating uses contrarian side's own friction.
        const highGammaRisk = minutesLeft <= GAMMA_ZONE_MINUTES && minutesLeft > 0.5;

        let rawEdgeSide = 0;
        let frictionSide = 0;
        let adjustedFriction = 0;
        let adjustedNetEdge = 0;
        let adjustedTradeable = false;

        if (tradeSide !== null) {
            // Raw edge on the contrarian side (fair - market for the side we're buying)
            rawEdgeSide = tradeSide === "UP"
                ? (fair.fairUp - (marketUp ?? 0.5))
                : (fairDown - (marketDown ?? 0.5));

            // Slippage: same model as frictionAdjustedMispricing — betSize / (askLiq * 100)
            const BET_SIZE_USD = 10;
            const GAS_COST_USD = 0.01;
            const sideBook = tradeSide === "UP" ? orderbook?.up : orderbook?.down;
            const askLiq = sideBook?.askLiquidity ?? 0;
            const slippage = askLiq > 0 ? clamp(BET_SIZE_USD / (askLiq * 100), 0, 0.15) : 0.05;
            const gasPct = BET_SIZE_USD > 0 ? GAS_COST_USD / BET_SIZE_USD : 0;
            frictionSide = slippage + gasPct;

            // Gamma adjustment doubles friction
            adjustedFriction = highGammaRisk ? frictionSide * 2 : frictionSide;
            adjustedNetEdge = rawEdgeSide - adjustedFriction;
            adjustedTradeable = adjustedNetEdge >= FRICTION_THRESHOLD;
        }

        // --- Step 10: Strike zone (same as v1) ---
        const STRIKE_ZONE_PCT = 0.0001;
        const STRIKE_ZONE_MINUTES = 5;
        const distToStrike = currentPrice > 0 && strikePrice > 0
            ? Math.abs(currentPrice - strikePrice) / strikePrice : Infinity;
        const inStrikeZone = distToStrike < STRIKE_ZONE_PCT && minutesLeft <= STRIKE_ZONE_MINUTES;

        // --- Step 11: Final verdict ---
        let action = "NO_TRADE";
        let reason = "";

        if (isToxic) {
            action = "PAUSE";
            reason = `toxic_flow:${toxicReason}`;
        } else if (minutesLeft < 0.5) {
            action = "NO_TRADE";
            reason = "too_close_to_settlement";
        } else if (inStrikeZone) {
            action = "NO_TRADE";
            reason = "strike_zone_coinflip";
        } else if (highGammaRisk) {
            action = "NO_TRADE";
            reason = "gamma_zone_no_reversion";
        } else if (!isStable) {
            action = "NO_TRADE";
            reason = `regime_not_stable:${vol.regime}`;
        } else if (contrarianSide === null) {
            // No overpricing detected beyond threshold — nothing to fade
            action = "NO_TRADE";
            reason = `no_overpricing:up_ovp_${(upOverpricing * 100).toFixed(1)}pct_down_ovp_${(downOverpricing * 100).toFixed(1)}pct_threshold_${(REVERSION_EDGE_THRESHOLD * 100).toFixed(0)}pct`;
        } else if (!adjustedTradeable) {
            // Friction gate: net edge too low after friction/gamma adjustment
            action = "NO_TRADE";
            reason = `net_edge_${(adjustedNetEdge * 100).toFixed(1)}pct_below_${(FRICTION_THRESHOLD * 100).toFixed(0)}pct_threshold`;
        } else if (!isNeutralFlow) {
            action = "NO_TRADE";
            reason = `strong_flow_imbalance_${ci !== null ? ci.toFixed(2) : "null"}`;
        } else if (sizing.betSize <= 0) {
            action = "NO_TRADE";
            reason = "kelly_says_no_edge";
        } else {
            action = "ENTER";
            reason = `contrarian_fade_${contrarianSide === "DOWN" ? "UP" : "DOWN"}_overpriced_${(contrarianEdge * 100).toFixed(1)}pct_edge`;
        }

        return {
            action,
            side: tradeSide,
            reason,
            volatility: vol,
            fairValue: fair,
            mispricing,
            lagArb,
            strikeZone: { inStrikeZone, distToStrikePct: distToStrike },
            bookImbalance,
            divergence: { isDivergent, mathSays: divergenceMathSays, flowSays: divergenceFlowSays },
            gammaZone: { highGammaRisk, adjustedFriction, adjustedNetEdge, adjustedTradeable },
            toxic: { isToxic, upToxic, downToxic },
            sizing,
            inputs: {
                currentPrice, strikePrice, minutesLeft,
                marketUp, marketDown,
                volRegime: vol.regime,
                sigma: vol.sigma
            }
        };
    }
}
