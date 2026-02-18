/**
 * Walk-Forward Utilities
 */

import { Strategy } from "../engines/strategy_interface.js";
import { BacktestMarket } from "../data/historical_loader.js";
import { RegimeBreakdown, StrategyTrade } from "../engines/strategy_report.js";

export interface FoldDef {
    index: number;
    trainStart: string;
    trainEnd: string;
    testStart: string;
    testEnd: string;
    testStartMs: number;
    testEndMs: number;
}

export interface GenerateFoldsArgs {
    from: string;
    to: string;
    trainDays: number;
    testDays: number;
    stepDays: number;
    maxFolds?: number;
}

// Reuse from strategy_report.ts or define similar
export interface Breakdowns {
    regimeBreakdown: Record<string, RegimeBreakdown>;
    timeLeftBreakdown: Record<string, RegimeBreakdown>;
}

// Partial strategy state tracking for fold aggregation
export interface FoldState {
    bankroll: number;
    peakBankroll: number;
    settledTrades: StrategyTrade[]; // Kept generic or import StrategyTrade if available
    stats: {
        totalTrades: number;
        wins: number;
        losses: number;
        totalPnl: number;
        totalFriction: number;
        regimeBreakdown: Record<string, RegimeBreakdown>;
        timeLeftBreakdown: Record<string, RegimeBreakdown>;
    };
}

// The result object from replayMarket
export interface MarketState {
    bankroll: number;
    settledTrades: StrategyTrade[];
    stats: {
        totalTrades: number;
        wins: number;
        losses: number;
        totalPnl: number;
        totalFriction: number;
        regimeBreakdown: Record<string, RegimeBreakdown>;
        timeLeftBreakdown: Record<string, RegimeBreakdown>;
    };
}

/**
 * Generate fold windows [trainStart, trainEnd, testStart, testEnd]
 *
 * @param args - Fold generation parameters
 * @returns Array of fold definitions
 */
export function generateFolds(args: GenerateFoldsArgs): FoldDef[] {
    const folds: FoldDef[] = [];
    let currentStart = new Date(args.from);
    const endBound = new Date(args.to);

    let foldIdx = 0;
    while (true) {
        if (args.maxFolds && foldIdx >= args.maxFolds) break;

        const trainStart = new Date(currentStart);
        const trainEnd = new Date(trainStart);
        trainEnd.setDate(trainEnd.getDate() + args.trainDays);

        const testStart = new Date(trainEnd);
        const testEnd = new Date(testStart);
        testEnd.setDate(testEnd.getDate() + args.testDays);

        // Calculate test window bounds in MS for strict filtering later
        const testStartMs = testStart.getTime();
        const testEndMs = testEnd.getTime();

        if (testEnd > endBound) break;

        folds.push({
            index: foldIdx,
            trainStart: trainStart.toISOString().slice(0, 10),
            trainEnd: trainEnd.toISOString().slice(0, 10),
            testStart: testStart.toISOString().slice(0, 10),
            testEnd: testEnd.toISOString().slice(0, 10),
            testStartMs,
            testEndMs
        });

        foldIdx++;
        // Advance currentStart by stepDays
        currentStart.setDate(currentStart.getDate() + args.stepDays);
    }

    return folds;
}

/**
 * Filter markets strictly for a specific fold test window.
 *
 * @param markets - Array of market data
 * @param fold - Fold definition with test window bounds
 * @param maxMarkets - Maximum number of markets to return
 * @returns Filtered and sliced market array
 */
export function filterMarketsForFold(markets: BacktestMarket[], fold: FoldDef, maxMarkets: number): BacktestMarket[] {
    return markets
        .filter((m) => m.endTimeMs >= fold.testStartMs && m.endTimeMs < fold.testEndMs)
        .slice(0, maxMarkets);
}

/**
 * Update fold state from market results.
 *
 * @param foldStates - Current fold aggregates (Map of strategy id -> FoldState)
 * @param strategies - List of active strategy instances
 * @param results - Results from replayMarket (Map of strategy id -> MarketState)
 */
export function updateFoldStates(
    foldStates: Map<string, FoldState>,
    strategies: Strategy[],
    results: Map<string, MarketState>
): void {
    for (const s of strategies) {
        const mState = results.get(s.id);
        const fState = foldStates.get(s.id);

        if (!mState || !fState) continue;

        fState.bankroll = mState.bankroll;
        fState.peakBankroll = Math.max(fState.peakBankroll, mState.bankroll);
        fState.settledTrades.push(...mState.settledTrades);

        fState.stats.totalTrades += mState.stats.totalTrades;
        fState.stats.wins += mState.stats.wins;
        fState.stats.losses += mState.stats.losses;
        fState.stats.totalPnl += mState.stats.totalPnl;
        fState.stats.totalFriction += mState.stats.totalFriction;

        for (const r of ["SPIKE", "STABLE"]) {
            if (fState.stats.regimeBreakdown[r] && mState.stats.regimeBreakdown[r]) {
                fState.stats.regimeBreakdown[r].trades += mState.stats.regimeBreakdown[r].trades;
                fState.stats.regimeBreakdown[r].pnl += mState.stats.regimeBreakdown[r].pnl;
            }
        }

        for (const p of ["EARLY", "MID", "LATE"]) {
            if (fState.stats.timeLeftBreakdown[p] && mState.stats.timeLeftBreakdown[p]) {
                fState.stats.timeLeftBreakdown[p].trades += mState.stats.timeLeftBreakdown[p].trades;
                fState.stats.timeLeftBreakdown[p].pnl += mState.stats.timeLeftBreakdown[p].pnl;
            }
        }
    }
}
