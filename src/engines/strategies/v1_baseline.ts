/**
 * v1_baseline Strategy — Champion
 *
 * Wraps the existing executionAwareScore() pipeline with ZERO logic changes.
 * This is the baseline champion that all challenger strategies are compared against.
 */

import { Strategy, StrategyResult } from "../strategy_interface.js";
import { executionAwareScore, ScorerInputs } from "../stat_scorer.js";

export class V1BaselineStrategy extends Strategy {
    constructor() {
        super({
            id: "v1_baseline",
            name: "V1 Baseline (Champion)",
            description: "Original executionAwareScore pipeline — log-normal fair value, adaptive vol, friction-adjusted mispricing, Kelly sizing, lag-arb, toxic flow filter."
        });
    }

    /**
     * Evaluate a market snapshot using the original executionAwareScore pipeline.
     * No modifications — exact same inputs/outputs as before.
     *
     * @param snapshot - Market data snapshot
     * @returns Score result from executionAwareScore
     */
    evaluate(snapshot: any): StrategyResult {
        const input: ScorerInputs = {
            currentPrice: snapshot.currentPrice,
            strikePrice: snapshot.strikePrice,
            minutesLeft: snapshot.minutesLeft,
            candles1m: snapshot.candles1m,
            marketUp: snapshot.marketUp,
            marketDown: snapshot.marketDown,
            orderbook: snapshot.orderbook,
            prevOrderbook: snapshot.prevOrderbook,
            binanceTicks: snapshot.binanceTicks,
            polyBookState: snapshot.polyBookState,
            bankroll: snapshot.bankroll
        };

        return executionAwareScore(input);
    }
}
