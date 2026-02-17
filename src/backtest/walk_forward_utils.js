/**
 * Walk-Forward Utilities
 */

/**
 * Generate fold windows [trainStart, trainEnd, testStart, testEnd]
 * 
 * @param {object} args
 * @param {string} args.from - Start date (YYYY-MM-DD)
 * @param {string} args.to - End date (YYYY-MM-DD)
 * @param {number} args.trainDays
 * @param {number} args.testDays
 * @param {number} args.stepDays
 * @param {number} [args.maxFolds]
 * @returns {Array} folds
 */
export function generateFolds(args) {
    const folds = [];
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
 * @param {Array} markets 
 * @param {object} fold 
 * @param {number} maxMarkets 
 * @returns {Array}
 */
export function filterMarketsForFold(markets, fold, maxMarkets) {
    return markets
        .filter(m => m.endTimeMs >= fold.testStartMs && m.endTimeMs < fold.testEndMs)
        .slice(0, maxMarkets);
}

/**
 * Update fold state from market results.
 * @param {Map} foldStates - current fold aggregates
 * @param {Array} strategies - list of active strategy instances
 * @param {Map} results - results from replayMarket
 */
export function updateFoldStates(foldStates, strategies, results) {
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
            fState.stats.regimeBreakdown[r].trades += mState.stats.regimeBreakdown[r].trades;
            fState.stats.regimeBreakdown[r].pnl += mState.stats.regimeBreakdown[r].pnl;
        }
        for (const p of ["EARLY", "MID", "LATE"]) {
            fState.stats.timeLeftBreakdown[p].trades += mState.stats.timeLeftBreakdown[p].trades;
            fState.stats.timeLeftBreakdown[p].pnl += mState.stats.timeLeftBreakdown[p].pnl;
        }
    }
}
