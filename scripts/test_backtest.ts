/**
 * Backtest-Specific Tests
 *
 * Tests:
 *   1. No-lookahead invariant
 *   2. Independent bankroll per strategy
 *   3. Deterministic result with fixed seed
 *   4. Settlement correctness against resolved outcome
 *   5. Max drawdown computation
 *   6. No circular dependency in probability source
 *   7. Executed friction uses entered-side orderbook (regression for v4)
 *   8. --maxBetPct: off by default, applied when set
 *   9. Empty-cache refresh path
 *
 * Usage: node scripts/test_backtest.js
 */

import { replayMarket, MarketSummary, StrategyState } from "../src/backtest/replay_engine.js";
import { BacktestMarket } from "../src/data/historical_loader.js";
import { computeMaxDrawdown } from "../src/utils.js";
import { createProbabilityProxy, independentProbUp, simpleRealizedVol } from "../src/data/market_probability_proxy.js";
import { getCached, setCached, setRefreshCache, deleteKey } from "../src/backtest/cache_manager.js";
import { computeDataQuality } from "../src/backtest/report_generator.js";
import { Strategy, StrategyResult } from "../src/engines/strategy_interface.js";
import fs from "node:fs";

// ─── Test Helpers ──────────────────────────────────────────────────────

let totalTests = 0;
let passed = 0;
let failed = 0;

function assert(condition: any, msg: string): void {
    totalTests++;
    if (condition) {
        passed++;
        console.log(`  ✅ ${msg}`);
    } else {
        failed++;
        console.log(`  ❌ FAIL: ${msg}`);
    }
}

function assertEqual(actual: any, expected: any, msg: string): void {
    totalTests++;
    if (actual === expected) {
        passed++;
        console.log(`  ✅ ${msg}`);
    } else {
        failed++;
        console.log(`  ❌ FAIL: ${msg} (expected ${expected}, got ${actual})`);
    }
}

// ─── Mock Data Generators ──────────────────────────────────────────────

function generateMockCandles(startMs: number, count: number, basePrice = 97000): any[] {
    const candles = [];
    let price = basePrice;
    for (let i = 0; i < count; i++) {
        const openTime = startMs + i * 60_000;
        const closeTime = openTime + 59_999;
        const open = price;
        const close = price + (Math.sin(i * 0.1) * 5); // deterministic wave
        const high = Math.max(open, close) + 3;
        const low = Math.min(open, close) - 3;
        candles.push({ openTime, open, high, low, close, volume: 100, closeTime });
        price = close;
    }
    return candles;
}

function createMockMarket(outcome: "UP" | "DOWN" = "UP"): any {
    const startMs = Date.now() - 90 * 60_000; // 90 min ago
    const endMs = startMs + 15 * 60_000;       // 15 min duration
    return {
        conditionId: "test-market-001",
        slug: "test-btc-up-down-15m",
        question: "Test BTC market",
        startTimeMs: startMs,
        endTimeMs: endMs,
        durationMs: endMs - startMs,
        strikePrice: 97000,
        outcome, // resolved outcome
        tokens: { upTokenId: null, downTokenId: null },
        eventId: "test-event-001",
        _raw: {}
    };
}

// ─── Spy Strategy (records what data it sees) ──────────────────────────

class SpyStrategy extends Strategy {
    public snapshots: any[] = [];
    public forceAction: "ENTER" | "NO_TRADE" | "PAUSE" | "LAG_ARB_ENTRY";
    public forceSide: "UP" | "DOWN";
    public forceBetSize: number;

    constructor(id: string, options: any = {}) {
        super({ id, name: `Spy ${id}`, description: "Test spy" });
        this.forceAction = options.forceAction || "NO_TRADE";
        this.forceSide = options.forceSide || "UP";
        this.forceBetSize = options.forceBetSize || 10;
    }

    override evaluate(snapshot: any): StrategyResult {
        // Record what we see
        this.snapshots.push({
            currentPrice: snapshot.currentPrice,
            minutesLeft: snapshot.minutesLeft,
            candleCount: snapshot.candles1m.length,
            latestCandleCloseTime: snapshot.candles1m.length > 0
                ? snapshot.candles1m[snapshot.candles1m.length - 1].closeTime
                : null,
            bankroll: snapshot.bankroll,
            marketUp: snapshot.marketUp,
            marketDown: snapshot.marketDown,
            orderbook: snapshot.orderbook
        });

        return {
            action: this.forceAction,
            side: this.forceSide,
            reason: "spy_test",
            volatility: { sigma: 0.5, regime: "STABLE", sigmaWindow: 30 },
            fairValue: { fairUp: 0.5, fairDown: 0.5 },
            mispricing: { side: this.forceSide, rawEdge: 0.1, netEdge: 0.06, slippage: 0.02, friction: 0.02, tradeable: true },
            lagArb: { isStale: false },
            strikeZone: { inStrikeZone: false, distToStrikePct: 0.01 },
            bookImbalance: { upImbalance: 1.0, downImbalance: 1.0, combinedImbalance: 0.5, signal: "NEUTRAL" },
            divergence: { isDivergent: false },
            gammaZone: { highGammaRisk: false, adjustedTradeable: true },
            toxic: { isToxic: false, upToxic: { toxic: false, reason: null }, downToxic: { toxic: false, reason: null } },
            sizing: { kellyFraction: 0.01, betSize: this.forceBetSize, ev: 0.03 },
            inputs: {
                currentPrice: snapshot.currentPrice,
                strikePrice: snapshot.strikePrice || 97000,
                minutesLeft: snapshot.minutesLeft,
                marketUp: snapshot.marketUp,
                marketDown: snapshot.marketDown,
                volRegime: "STABLE",
                sigma: 0.5
            }
        };
    }
}

// ─── Test 1: No-Lookahead Invariant ────────────────────────────────────

function testNoLookahead() {
    console.log("\n─── Test 1: No-lookahead invariant ───");

    const market = createMockMarket("UP");
    // Generate candles covering warmup (60m) + market window (15m) = 75 candles
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    const spy = new SpyStrategy("spy_lookahead");

    const { results } = replayMarket({
        market: market as BacktestMarket,
        candles1m: candles,
        strategies: [spy],
        bankrolls: { spy_lookahead: 1000 },
        seed: 42
    });

    assert(spy.snapshots.length > 0, `Spy recorded ${spy.snapshots.length} snapshots`);

    // Check that at each snapshot, no candle has closeTime > the implied tick time
    let lookaheadViolations = 0;
    for (let i = 0; i < spy.snapshots.length; i++) {
        const snap = spy.snapshots[i];
        const latestCloseTime = snap.latestCandleCloseTime;

        // The tick time is approximately market.startTimeMs + minuteIdx * 60000
        // minutesLeft tells us: tickTime = market.endTimeMs - minutesLeft * 60000
        const tickTime = market.endTimeMs - snap.minutesLeft * 60_000;

        if (latestCloseTime > tickTime) {
            lookaheadViolations++;
        }
    }

    assertEqual(lookaheadViolations, 0,
        `No lookahead violations (checked ${spy.snapshots.length} ticks)`);

    // Verify candle counts grow over time (not full dataset from start)
    if (spy.snapshots.length >= 3) {
        const first = spy.snapshots[0].candleCount;
        const last = spy.snapshots[spy.snapshots.length - 1].candleCount;
        assert(last >= first, `Candle count grows: ${first} → ${last}`);
    }
}

// ─── Test 2: Independent Bankroll Per Strategy ─────────────────────────

function testIndependentBankroll() {
    console.log("\n─── Test 2: Independent bankroll per strategy ───");

    const market = createMockMarket("UP");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    // Strategy A: enters UP side (will win)
    const stratA = new SpyStrategy("strat_a", { forceAction: "ENTER", forceSide: "UP" });
    // Strategy B: enters DOWN side (will lose)
    const stratB = new SpyStrategy("strat_b", { forceAction: "ENTER", forceSide: "DOWN" });

    const { results } = replayMarket({
        market: market as BacktestMarket,
        candles1m: candles,
        strategies: [stratA, stratB],
        bankrolls: { strat_a: 1000, strat_b: 1000 },
        seed: 42
    });

    const stateA = results.get("strat_a")!;
    const stateB = results.get("strat_b")!;

    assert(stateA.settledTrades.length > 0, `Strat A has settled trades: ${stateA.settledTrades.length}`);
    assert(stateB.settledTrades.length > 0, `Strat B has settled trades: ${stateB.settledTrades.length}`);

    // A won (UP in UP-resolved market), B lost
    if (stateA.settledTrades.length > 0 && stateB.settledTrades.length > 0) {
        assertEqual(stateA.settledTrades[0].outcome, "WIN", "Strat A: UP in UP market → WIN");
        assertEqual(stateB.settledTrades[0].outcome, "LOSS", "Strat B: DOWN in UP market → LOSS");

        // Bankrolls are different
        assert(stateA.bankroll !== stateB.bankroll,
            `Bankrolls differ: A=$${stateA.bankroll.toFixed(2)} B=$${stateB.bankroll.toFixed(2)}`);

        assert(stateA.bankroll > 1000, `Strat A bankroll increased: $${stateA.bankroll.toFixed(2)}`);
        assert(stateB.bankroll < 1000, `Strat B bankroll decreased: $${stateB.bankroll.toFixed(2)}`);
    }
}

// ─── Test 3: Deterministic With Fixed Seed ─────────────────────────────

function testDeterministicSeed() {
    console.log("\n─── Test 3: Deterministic result with fixed seed ───");

    const market = createMockMarket("UP");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    const strat1a = new SpyStrategy("det_strat", { forceAction: "ENTER", forceSide: "UP" });
    const strat1b = new SpyStrategy("det_strat", { forceAction: "ENTER", forceSide: "UP" });

    // Run 1
    const run1 = replayMarket({
        market,
        candles1m: candles,
        strategies: [strat1a],
        bankrolls: { det_strat: 1000 },
        seed: 42
    });

    // Run 2 (same seed)
    const run2 = replayMarket({
        market,
        candles1m: candles,
        strategies: [strat1b],
        bankrolls: { det_strat: 1000 },
        seed: 42
    });

    const state1 = run1.results.get("det_strat")!;
    const state2 = run2.results.get("det_strat")!;

    assertEqual(state1.bankroll, state2.bankroll,
        `Same final bankroll: $${state1.bankroll.toFixed(2)}`);
    assertEqual(state1.settledTrades.length, state2.settledTrades.length,
        `Same trade count: ${state1.settledTrades.length}`);

    if (state1.settledTrades.length > 0 && state2.settledTrades.length > 0) {
        assertEqual(state1.settledTrades[0].netPnl, state2.settledTrades[0].netPnl,
            `Same first trade PnL: $${state1.settledTrades[0].netPnl}`);
    }

    assertEqual(strat1a.snapshots.length, strat1b.snapshots.length,
        `Same number of snapshots: ${strat1a.snapshots.length}`);
}

// ─── Test 4: Settlement Correctness ────────────────────────────────────

function testSettlementCorrectness() {
    console.log("\n─── Test 4: Settlement correctness against resolved outcome ───");

    // Market resolved DOWN
    const market = createMockMarket("DOWN");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    // Strategy enters UP in a DOWN market → should LOSE
    const stratUp = new SpyStrategy("settle_up", { forceAction: "ENTER", forceSide: "UP" });
    // Strategy enters DOWN in a DOWN market → should WIN
    const stratDown = new SpyStrategy("settle_down", { forceAction: "ENTER", forceSide: "DOWN" });

    const { results } = replayMarket({
        market,
        candles1m: candles,
        strategies: [stratUp, stratDown],
        bankrolls: { settle_up: 1000, settle_down: 1000 },
        seed: 42
    });

    const stateUp = results.get("settle_up")!;
    const stateDown = results.get("settle_down")!;

    if (stateUp.settledTrades.length > 0) {
        assertEqual(stateUp.settledTrades[0].outcome, "LOSS",
            "UP trade in DOWN-resolved market → LOSS");
        assertEqual(stateUp.settledTrades[0].resolvedOutcome, "DOWN",
            "Resolved outcome correctly recorded as DOWN");
    }

    if (stateDown.settledTrades.length > 0) {
        assertEqual(stateDown.settledTrades[0].outcome, "WIN",
            "DOWN trade in DOWN-resolved market → WIN");
        assert(stateDown.settledTrades[0].grossPnl > 0,
            `Winner has positive gross PnL: $${stateDown.settledTrades[0].grossPnl}`);
    }

    // Verify settlement uses outcome, not price comparison
    assert(stateUp.settledTrades.length > 0 || stateDown.settledTrades.length > 0,
        "At least one strategy produced trades for settlement test");
}

// ─── Test 5: Max Drawdown Computation ──────────────────────────────────

function testMaxDrawdown() {
    console.log("\n─── Test 5: Max drawdown computation ───");

    // Simple case: 1000 → 1200 → 900 → 950
    const series1 = [1000, 1200, 900, 950];
    const dd1 = computeMaxDrawdown(series1);
    // Peak = 1200, trough = 900, DD = 300/1200 = 0.25
    assertEqual(Math.round(dd1 * 100), 25, "Max DD of [1000,1200,900,950] = 25%");

    // Flat series
    const series2 = [1000, 1000, 1000];
    assertEqual(computeMaxDrawdown(series2), 0, "Flat series has 0% drawdown");

    // Always increasing
    const series3 = [1000, 1100, 1200, 1300];
    assertEqual(computeMaxDrawdown(series3), 0, "Always-increasing series has 0% drawdown");

    // Empty / single
    assertEqual(computeMaxDrawdown([1000]), 0, "Single-element series has 0% drawdown");
    assertEqual(computeMaxDrawdown([]), 0, "Empty series has 0% drawdown");
}

// ─── Test 6: No Circular Dependency in Probability Source ──────────────

function testNoCicularProbability() {
    console.log("\n─── Test 6: No circular dependency in probability source ───");

    // The probability proxy module must NOT import from stat_scorer.js
    // We verify this by checking that independentProbUp and simpleRealizedVol
    // are self-contained functions that don't rely on the strategy's own model.

    // 1. Verify independentProbUp produces sensible results
    const probAtMoney = independentProbUp(97000, 97000, 0.001, 10);
    assert(probAtMoney > 0.40 && probAtMoney < 0.60,
        `At-the-money prob ≈ 50%: ${(probAtMoney * 100).toFixed(1)}%`);

    const probDeepITM = independentProbUp(98000, 97000, 0.001, 10);
    assert(probDeepITM > 0.80,
        `Deep ITM (price >> strike) prob > 80%: ${(probDeepITM * 100).toFixed(1)}%`);

    const probDeepOTM = independentProbUp(96000, 97000, 0.001, 10);
    assert(probDeepOTM < 0.20,
        `Deep OTM (price << strike) prob < 20%: ${(probDeepOTM * 100).toFixed(1)}%`);

    // 2. Verify simpleRealizedVol doesn't crash on edge cases
    const volEmpty = simpleRealizedVol([]);
    assert(volEmpty.sigma > 0, `Vol from empty candles has fallback sigma: ${volEmpty.sigma}`);

    const candles = generateMockCandles(Date.now(), 30, 97000);
    const volReal = simpleRealizedVol(candles);
    assert(volReal.sigma > 0, `Vol from 30 candles: sigma=${volReal.sigma.toFixed(6)}`);
    assert(volReal.regime === "SPIKE" || volReal.regime === "STABLE",
        `Vol regime is valid: ${volReal.regime}`);

    // 3. Verify createProbabilityProxy metadata reports source correctly
    const proxy = createProbabilityProxy({ seed: 42 });
    const snap = proxy.getSnapshot({
        currentPrice: 97000,
        strikePrice: 97000,
        minutesLeft: 10,
        candles1m: candles
    });
    assertEqual(snap._meta.probabilitySource, "proxy",
        "Default proxy mode reports 'proxy' source");
    assertEqual(snap._meta.quality, "approx",
        "Default proxy mode reports 'approx' quality");

    // 4. Verify historical mode works when prices are provided
    const histPrices = new Map();
    histPrices.set(Date.now(), { marketUp: 0.65, marketDown: 0.35 });
    const histProxy = createProbabilityProxy({
        seed: 42,
        mode: "historical_market",
        historicalPrices: histPrices
    });
    const histSnap = histProxy.getSnapshot({
        currentPrice: 97000,
        strikePrice: 97000,
        minutesLeft: 10,
        candles1m: candles,
        tickTimeMs: Date.now()
    });
    assertEqual(histSnap._meta.probabilitySource, "historical",
        "Historical mode with matching data reports 'historical' source");
    assert(Math.abs(histSnap.marketUp - 0.65) < 0.01,
        `Historical prob passthrough: marketUp=${histSnap.marketUp}`);

    // 5. Verify proxy does NOT import fairValueProbability
    // (structural check: read the file source and verify no import of stat_scorer)
    const proxySource = fs.readFileSync("src/data/market_probability_proxy.js", "utf8");
    assert(!proxySource.includes("stat_scorer"),
        "market_probability_proxy.js does NOT import from stat_scorer.js");
    assert(!proxySource.includes("fairValueProbability"),
        "market_probability_proxy.js does NOT reference fairValueProbability");
}

// ─── Test 7: Executed Friction Uses Entered-Side Orderbook ─────────────

function testExecutedFriction() {
    console.log("\n─── Test 7: Entry/settlement friction uses executed-side orderbook ───");

    const market = createMockMarket("UP");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    // Strategy enters UP side
    const stratUp = new SpyStrategy("fric_up", { forceAction: "ENTER", forceSide: "UP" });
    // Strategy enters DOWN side
    const stratDown = new SpyStrategy("fric_down", { forceAction: "ENTER", forceSide: "DOWN" });

    const { results } = replayMarket({
        market,
        candles1m: candles,
        strategies: [stratUp, stratDown],
        bankrolls: { fric_up: 1000, fric_down: 1000 },
        seed: 42
    });

    const stateUp = results.get("fric_up")!;
    const stateDown = results.get("fric_down")!;

    if (stateUp.settledTrades.length > 0) {
        const trade = stateUp.settledTrades[0];
        // Verify friction fields exist and are populated
        assert(trade.executedFrictionPct !== undefined && trade.executedFrictionPct > 0,
            `UP trade has executedFrictionPct: ${trade.executedFrictionPct}`);
        assert(trade.frictionDetail !== undefined,
            `UP trade has frictionDetail: ${trade.frictionDetail}`);
        assert(trade.frictionPaid > 0,
            `UP trade paid friction: $${trade.frictionPaid}`);

        // Verify the friction is computed from orderbook, not from the hard-coded 0.02
        // (it should vary based on the synthesized spread)
        assert(trade.executedFrictionPct !== 0.02 || trade.frictionDetail.includes("spread"),
            "Friction is computed from orderbook spread, not hardcoded");
    }

    if (stateDown.settledTrades.length > 0) {
        const trade = stateDown.settledTrades[0];
        assert(trade.executedFrictionPct !== undefined && trade.executedFrictionPct > 0,
            `DOWN trade has executedFrictionPct: ${trade.executedFrictionPct}`);

        // Friction should be different between UP and DOWN sides
        // (since the synthetic orderbook has different spreads per side)
        if (stateUp.settledTrades.length > 0) {
            const upFric = stateUp.settledTrades[0].executedFrictionPct;
            const dnFric = trade.executedFrictionPct;
            // They CAN be equal if the RNG produces similar spreads, but the
            // important thing is both are derived from orderbook, not from
            // result.mispricing.friction
            assert(upFric > 0 && dnFric > 0,
                `Both sides compute positive friction: UP=${upFric}, DN=${dnFric}`);
        }
    }

    assert(stateUp.settledTrades.length > 0 || stateDown.settledTrades.length > 0,
        "At least one trade produced for friction test");
}

// ─── Test 8: maxBetPct Behavior ────────────────────────────────────────

function testMaxBetPct() {
    console.log("\n─── Test 8: --maxBetPct off by default, applied when set ───");

    const market = createMockMarket("UP");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    // Big bet strategy: tries to bet $500
    const bigBetNoCapStrat = new SpyStrategy("big_nocap", {
        forceAction: "ENTER", forceSide: "UP", forceBetSize: 500
    });
    const bigBetCapStrat = new SpyStrategy("big_cap", {
        forceAction: "ENTER", forceSide: "UP", forceBetSize: 500
    });

    // Run WITHOUT maxBetPct (null = disabled)
    const runNoCap = replayMarket({
        market,
        candles1m: candles,
        strategies: [bigBetNoCapStrat],
        bankrolls: { big_nocap: 1000 },
        seed: 42,
        maxBetPct: null // disabled
    });

    // Run WITH maxBetPct = 5%
    const runWithCap = replayMarket({
        market,
        candles1m: candles,
        strategies: [bigBetCapStrat],
        bankrolls: { big_cap: 1000 },
        seed: 42,
        maxBetPct: 5 // 5% of $1000 = $50 max
    });

    const stateNoCap = runNoCap.results.get("big_nocap")!;
    const stateCap = runWithCap.results.get("big_cap")!;

    if (stateNoCap.settledTrades.length > 0) {
        const tradeNoCap = stateNoCap.settledTrades[0];
        assert(tradeNoCap.betSize === 500,
            `Without cap: strategy bet $500 as requested (got $${tradeNoCap.betSize})`);
    }

    if (stateCap.settledTrades.length > 0) {
        const tradeCap = stateCap.settledTrades[0];
        assert(tradeCap.betSize <= 50,
            `With 5% cap: bet capped at ≤$50 (got $${tradeCap.betSize})`);
        assert(tradeCap.betSize > 0,
            `With cap: bet is positive: $${tradeCap.betSize}`);
    }

    assert(stateNoCap.settledTrades.length > 0 && stateCap.settledTrades.length > 0,
        "Both runs produced trades for maxBetPct test");
}

// ─── Test 9: Empty-Cache Refresh Path ──────────────────────────────────

function testEmptyCacheRefresh() {
    console.log("\n─── Test 9: Empty-cache refresh path ───");

    const testKey = "_test_empty_cache_" + Date.now();

    // 1. Verify empty array is NOT stored
    setCached(testKey, []);
    const afterEmpty = getCached(testKey);
    assertEqual(afterEmpty, null,
        "Empty array is not cached (returns null)");

    // 2. Verify non-empty data IS stored
    setCached(testKey, [{ id: 1 }]);
    const afterData = getCached<any[]>(testKey);
    assert(afterData !== null && afterData.length === 1,
        "Non-empty data IS cached and returned");

    // 3. Verify refreshCache flag bypasses cache
    setRefreshCache(true);
    const withRefresh = getCached(testKey);
    assertEqual(withRefresh, null,
        "With refreshCache=true, getCached returns null (bypass)");

    // Reset flag
    setRefreshCache(false);

    // 4. Verify data still exists after refresh flag reset
    const afterReset = getCached<any[]>(testKey);
    assert(afterReset !== null && afterReset.length === 1,
        "After resetting refreshCache, cached data is accessible again");

    // 5. Clean up test key
    deleteKey(testKey);
    const afterDelete = getCached(testKey);
    assertEqual(afterDelete, null,
        "deleteKey removes cached data");
}

// ─── Test 10: Hybrid Quality Classification ─────────────────────────────
// (Historical Probability + Synthetic Orderbook => Hybrid)

function testHybridQuality() {
    console.log("\n─── Test 10: Hybrid Quality Classification ───");

    const market = createMockMarket("UP");
    const warmupMs = 60 * 60_000;
    const candles = generateMockCandles(market.startTimeMs - warmupMs, 76);

    // Mock historical prices for all ticks
    const histPrices = new Map();
    // Populate hist prices for every tick in the 15m window
    for (let i = 0; i <= 15; i++) {
        const t = market.startTimeMs + i * 60_000;
        histPrices.set(t, { marketUp: 0.75, marketDown: 0.25 });
    }

    // Run replay with historical prices provided
    const { marketSummary } = replayMarket({
        market,
        candles1m: candles,
        strategies: [new SpyStrategy("hybrid_spy")],
        bankrolls: { hybrid_spy: 1000 },
        seed: 42,
        proxyConfig: { mode: "historical_market", historicalPrices: histPrices }
    });

    // 1. Verify quality is hybrid (not exact, because orderbook is proxy)
    assertEqual(marketSummary.dataQuality, "hybrid",
        "Data quality is 'hybrid' when using historical prob + synthetic book");

    // 2. Verify granular sources
    assertEqual(marketSummary.probabilitySource, "historical",
        "Probability source is 'historical'");
    assertEqual(marketSummary.orderbookSource, "proxy",
        "Orderbook source is 'proxy'");

    // 3. Verify counts
    assert(marketSummary.historicalProbabilityTickCount > 0,
        `Historical prob ticks: ${marketSummary.historicalProbabilityTickCount}`);
    assert(marketSummary.proxyOrderbookTickCount > 0,
        `Proxy orderbook ticks: ${marketSummary.proxyOrderbookTickCount}`);
    assertEqual(marketSummary.proxyProbabilityTickCount, 0,
        "Zero proxy probability ticks");

    // 4. Verify fractions
    assertEqual(marketSummary.probabilityProxyTickFraction, 0,
        "Probability proxy fraction is 0");
    assertEqual(marketSummary.orderbookProxyTickFraction, 1,
        "Orderbook proxy fraction is 1");
}

// ─── Test 11: Data Quality Aggregation ──────────────────────────────────

function testDataQualityAggregation() {
    console.log("\n─── Test 11: Data Quality Aggregation (Report) ───");

    // Case 1: All Approximate
    const approxRun: Partial<MarketSummary>[] = [
        { dataQuality: "approx", totalTicks: 10, proxyProbabilityTickCount: 10, proxyOrderbookTickCount: 10 },
        { dataQuality: "approx", totalTicks: 10, proxyProbabilityTickCount: 10, proxyOrderbookTickCount: 10 }
    ];
    const qApprox = computeDataQuality(approxRun as MarketSummary[]);
    assertEqual(qApprox.overallQuality, "approx", "All approx => Overall approx");
    assert(qApprox.warning?.includes("ALL market probabilities"), "Warning mentions all approx");

    // Case 2: All Hybrid (Historical Prob, Synthetic Book)
    const hybridRun: Partial<MarketSummary>[] = [
        {
            dataQuality: "hybrid",
            totalTicks: 10,
            historicalProbabilityTickCount: 10,
            proxyOrderbookTickCount: 10,
            probabilityProxyTickFraction: 0,
            orderbookProxyTickFraction: 1
        }
    ];
    const qHybrid = computeDataQuality(hybridRun as MarketSummary[]);
    assertEqual(qHybrid.overallQuality, "hybrid", "All hybrid => Overall hybrid");
    assert(qHybrid.warning?.includes("Orderbooks are synthetic"), "Warning mentions synthetic orderbooks");

    // Case 3: Mixed (One approx, one hybrid)
    const mixedRun: Partial<MarketSummary>[] = [
        { dataQuality: "approx", totalTicks: 10, proxyProbabilityTickCount: 10 },
        { dataQuality: "hybrid", totalTicks: 10, historicalProbabilityTickCount: 10 }
    ];
    const qMixed = computeDataQuality(mixedRun as MarketSummary[]);
    assertEqual(qMixed.overallQuality, "hybrid", "Mixed => Overall hybrid");
    assert(qMixed.warning?.includes("Mixed data sources"), "Warning mentions mixed sources");

    // Case 4: Perfect Exact (Theoretical)
    const exactRun: Partial<MarketSummary>[] = [
        { dataQuality: "exact", totalTicks: 10, historicalProbabilityTickCount: 10, historicalOrderbookTickCount: 10 }
    ];
    const qExact = computeDataQuality(exactRun as MarketSummary[]);
    assertEqual(qExact.overallQuality, "exact", "All exact => Overall exact");
    assertEqual(qExact.warning, null, "Exact => No warning");
}

// ─── Run All Tests ─────────────────────────────────────────────────────

console.log("╔═════════════════════════════════════════════════════════════╗");
console.log("║   BACKTEST ENGINE — TEST SUITE                            ║");
console.log("╚═════════════════════════════════════════════════════════════╝");

testNoLookahead();
testIndependentBankroll();
testDeterministicSeed();
testSettlementCorrectness();
testMaxDrawdown();
testNoCicularProbability();
testExecutedFriction();
testMaxBetPct();
testEmptyCacheRefresh();
testHybridQuality();
testDataQualityAggregation();

console.log("\n" + "═".repeat(60));
console.log(`RESULTS: ${passed}/${totalTests} passed, ${failed} failed`);
console.log("═".repeat(60));

if (failed > 0) {
    process.exit(1);
}

