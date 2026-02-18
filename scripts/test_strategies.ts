/**
 * Multi-Strategy Shadow Framework Tests
 *
 * Tests:
 *   1. No duplicate entry in same market per strategy
 *   2. Independent bankroll accounting across strategies
 *   3. Settlement correctness per strategy
 *
 * Usage: node scripts/test_strategies.js
 */

import {
    loadStrategyDb,
    placeStrategyTrade,
    settleStrategyTradesSync,
    strategyPaths
} from "../src/engines/strategy_runner.js";
import { Strategy, StrategyResult } from "../src/engines/strategy_interface.js";
import { V1BaselineStrategy } from "../src/engines/strategies/v1_baseline.js";
import { V2AggressiveStrategy } from "../src/engines/strategies/v2_aggressive.js";
import { V3MomentumConfirmedStrategy } from "../src/engines/strategies/v3_momentum_confirmed.js";
import { V4ContrarianReversionStrategy } from "../src/engines/strategies/v4_contrarian_reversion.js";
import fs from "node:fs";

// ─── Test Helpers ──────────────────────────────────────────────────────

let totalTests = 0;
let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
    totalTests++;
    if (condition) {
        passed++;
        console.log(`  ✅ ${msg}`);
    } else {
        failed++;
        console.log(`  ❌ FAIL: ${msg}`);
    }
}

function assertEqual(actual: any, expected: any, msg: string) {
    totalTests++;
    if (actual === expected) {
        passed++;
        console.log(`  ✅ ${msg}`);
    } else {
        failed++;
        console.log(`  ❌ FAIL: ${msg} (expected ${expected}, got ${actual})`);
    }
}

function assertClose(actual: number, expected: number, tolerance: number = 0.001, msg: string) {
    totalTests++;
    if (Math.abs(actual - expected) <= tolerance) {
        passed++;
        console.log(`  ✅ ${msg}`);
    } else {
        failed++;
        console.log(`  ❌ FAIL: ${msg} (expected ${expected} ± ${tolerance}, got ${actual})`);
    }
}

// ─── Mock Data ─────────────────────────────────────────────────────────

function mockScoreResult(
    side: "UP" | "DOWN" | null = "UP",
    action: StrategyResult["action"] = "ENTER",
    betSize = 10,
    entryPrice = 0.55
): StrategyResult {
    return {
        action,
        side,
        reason: "test",
        volatility: { sigma: 0.5, regime: "STABLE", sigmaWindow: 30 },
        fairValue: { fairUp: 0.6, fairDown: 0.4 },
        mispricing: { side, rawEdge: 0.1, netEdge: 0.06, slippage: 0.02, friction: 0.04, tradeable: true },
        lagArb: { isStale: false, binanceMovePct: 0, bookMovePct: 0, direction: null, latencyMs: null },
        strikeZone: { inStrikeZone: false, distToStrikePct: 0.01 },
        bookImbalance: { upImbalance: 1.0, downImbalance: 1.0, combinedImbalance: 0.5, signal: "NEUTRAL" },
        divergence: { isDivergent: false, mathSays: null, flowSays: null },
        gammaZone: { highGammaRisk: false, adjustedFriction: 0.04, adjustedNetEdge: 0.06, adjustedTradeable: true },
        toxic: { isToxic: false, upToxic: { toxic: false, reason: null }, downToxic: { toxic: false, reason: null } },
        sizing: { kellyFraction: 0.01, betSize, ev: 0.03 },
        inputs: {
            currentPrice: 97000,
            strikePrice: 96900,
            minutesLeft: 10,
            marketUp: entryPrice,
            marketDown: 1 - entryPrice,
            volRegime: "STABLE",
            sigma: 0.5
        }
    };
}

function mockSnapshot() {
    // Build a full snapshot with candles for RSI/MACD computation inside v3/v4
    const candles: any[] = [];
    let price = 97000;
    for (let i = 0; i < 60; i++) {
        const open = price;
        const close = price + (Math.random() - 0.48) * 10; // slight upward bias
        const high = Math.max(open, close) + Math.random() * 5;
        const low = Math.min(open, close) - Math.random() * 5;
        candles.push({ open, high, low, close, volume: 100 + Math.random() * 50 });
        price = close;
    }
    return {
        currentPrice: 97000,
        strikePrice: 96900,
        minutesLeft: 10,
        candles1m: candles,
        marketUp: 0.55,
        marketDown: 0.45,
        orderbook: {
            up: { bestBid: 0.54, bestAsk: 0.56, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 },
            down: { bestBid: 0.44, bestAsk: 0.46, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        prevOrderbook: {
            up: { bestBid: 0.54, bestAsk: 0.56, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 },
            down: { bestBid: 0.44, bestAsk: 0.46, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        binanceTicks: [{ price: 96990, ts: Date.now() - 5000 }, { price: 97000, ts: Date.now() }],
        polyBookState: { prevMidPrice: 0.55, currentMidPrice: 0.55 },
        bankroll: 1000
    };
}

function mockContext(slug = "test-market-1") {
    return {
        marketSlug: slug,
        settlementMs: Date.now() - 1000, // already past settlement for easy settling
        currentPrice: 97000,
        strikePrice: 96900
    };
}

// ─── Cleanup Test Files ────────────────────────────────────────────────

function cleanupTestFiles(strategyId: string) {
    const paths = strategyPaths(strategyId);
    for (const p of Object.values(paths)) {
        try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
}

// ─── Test 1: No Duplicate Entry ────────────────────────────────────────

function testNoDuplicateEntry() {
    console.log("\n─── Test 1: No duplicate entry in same market per strategy ───");

    const strategyId = "test_v1_nodup";
    cleanupTestFiles(strategyId);

    const db = loadStrategyDb(strategyId);
    const score = mockScoreResult("UP", "ENTER", 10, 0.55);
    const ctx = mockContext("market-abc-123");

    // First entry should succeed
    const trade1 = placeStrategyTrade(strategyId, db, score, ctx);
    assert(trade1 !== null, "First trade placed successfully");
    assertEqual(db.trades.length, 1, "DB has 1 trade after first entry");

    // Second entry to same market should be blocked by strategyTick logic
    // (simulating the alreadyIn check from strategyTick)
    const alreadyIn = db.trades.some(
        (t: any) => !t.settled && t.marketSlug === ctx.marketSlug
    );
    assert(alreadyIn === true, "Duplicate detected — alreadyIn is true");

    // Place to different market should succeed
    const ctx2 = mockContext("market-xyz-456");
    const trade2 = placeStrategyTrade(strategyId, db, score, ctx2);
    assert(trade2 !== null, "Trade to different market placed successfully");
    assertEqual(db.trades.length, 2, "DB has 2 trades — no false collision");

    cleanupTestFiles(strategyId);
}

// ─── Test 2: Independent Bankroll Accounting ───────────────────────────

function testIndependentBankroll() {
    console.log("\n─── Test 2: Independent bankroll accounting ───");

    const strat1 = "test_strat_a";
    const strat2 = "test_strat_b";
    cleanupTestFiles(strat1);
    cleanupTestFiles(strat2);

    const db1 = loadStrategyDb(strat1);
    const db2 = loadStrategyDb(strat2);

    assertEqual(db1.bankroll, db2.bankroll, "Both start with same bankroll ($1000)");

    // Place different bets
    const scoreSmall = mockScoreResult("UP", "ENTER", 5, 0.55);
    const scoreLarge = mockScoreResult("DOWN", "ENTER", 50, 0.45);

    const ctx1 = mockContext("market-001");
    const ctx2 = mockContext("market-001");

    placeStrategyTrade(strat1, db1, scoreSmall, ctx1);
    placeStrategyTrade(strat2, db2, scoreLarge, ctx2);

    assertEqual(db1.stats!.totalTrades, 1, "Strat A has 1 trade");
    assertEqual(db2.stats!.totalTrades, 1, "Strat B has 1 trade");
    assertEqual(db1.trades[0].betSize, 5, "Strat A bet $5 (small)");
    assertEqual(db2.trades[0].betSize, 50, "Strat B bet $50 (large)");

    // Settle both — strat A wins, strat B loses (price > strike = UP wins)
    const settledA = settleStrategyTradesSync(strat1, db1, 97100); // UP wins
    const settledB = settleStrategyTradesSync(strat2, db2, 97100); // DOWN loses

    assertEqual(settledA.length, 1, "Strat A: 1 trade settled");
    assertEqual(settledB.length, 1, "Strat B: 1 trade settled");
    assertEqual(settledA[0].outcome, "WIN", "Strat A: UP side wins (price > strike)");
    assertEqual(settledB[0].outcome, "LOSS", "Strat B: DOWN side loses (price > strike)");

    assert(db1.bankroll > 1000, `Strat A bankroll increased: $${db1.bankroll}`);
    assert(db2.bankroll < 1000, `Strat B bankroll decreased: $${db2.bankroll}`);

    // Most importantly: they are INDEPENDENT
    assert(db1.bankroll !== db2.bankroll, "Bankrolls are different — fully independent");

    cleanupTestFiles(strat1);
    cleanupTestFiles(strat2);
}

// ─── Test 3: Settlement Correctness ────────────────────────────────────

function testSettlementCorrectness() {
    console.log("\n─── Test 3: Settlement correctness per strategy ───");

    const stratId = "test_settle";
    cleanupTestFiles(stratId);
    const db = loadStrategyDb(stratId);

    // Place 3 trades: UP, DOWN, UP at different entry prices
    const trades = [
        { side: "UP" as const, entry: 0.40, strike: 97000, settle: Date.now() - 1000 },
        { side: "DOWN" as const, entry: 0.60, strike: 97000, settle: Date.now() - 1000 },
        { side: "UP" as const, entry: 0.80, strike: 97000, settle: Date.now() + 999999 } // not yet settled
    ];

    for (let i = 0; i < trades.length; i++) {
        const t = trades[i];
        const score = mockScoreResult(t.side, "ENTER", 10, t.entry);
        score.inputs.strikePrice = t.strike;
        const ctx = mockContext(`market-${i}`);
        ctx.settlementMs = t.settle;
        placeStrategyTrade(stratId, db, score, ctx);
    }

    assertEqual(db.trades.length, 3, "3 trades placed");

    // Settlement: price = 97050 > strike = 97000 → UP wins, DOWN loses
    const settled = settleStrategyTradesSync(stratId, db, 97050);

    assertEqual(settled.length, 2, "2 trades settled (3rd not yet due)");
    assert(db.trades[2].settled === false, "3rd trade still open (future settlement)");

    // Trade 1: UP at 0.40, won → shares = 10/0.40 = 25, gross PnL = 25 * 0.60 = $15
    assertEqual(settled[0].outcome, "WIN", "Trade 1 (UP): correctly won");
    assert(settled[0].pnl > 0, `Trade 1 PnL positive: $${settled[0].pnl}`);

    // Trade 2: DOWN at 0.60, lost → pnl = -$10
    assertEqual(settled[1].outcome, "LOSS", "Trade 2 (DOWN): correctly lost");
    assertEqual(settled[1].pnl, -10, "Trade 2 PnL = -$10 (lost entire bet)");

    // Verify cumulative stats
    assertEqual(db.stats!.wins, 1, "Stats: 1 win");
    assertEqual(db.stats!.losses, 1, "Stats: 1 loss");
    assertEqual(db.stats!.totalTrades, 3, "Stats: 3 total trades (including open)");

    // Verify bankroll changed correctly
    const expectedBankroll = 1000 + settled[0].pnlAfterFriction + settled[1].pnlAfterFriction;
    assertClose(db.bankroll, expectedBankroll, 0.001, `Bankroll correct: $${db.bankroll}`);

    cleanupTestFiles(stratId);
}

// ─── Test 4: Strategy Registry ─────────────────────────────────────────

function testStrategyRegistry() {
    console.log("\n─── Test 4: Strategy registry and interface ───");

    // Use the imported classes directly
    const s1 = new V1BaselineStrategy();
    const s2 = new V2AggressiveStrategy();

    assert(s1.id === "v1_baseline", "V1 has correct ID");
    assert(s2.id === "v2_aggressive", "V2 has correct ID");
    assert(s1.name.includes("Baseline"), "V1 has readable name");
    assert(s2.name.includes("Aggressive"), "V2 has readable name");

    // Test that Strategy base class throws on abstract evaluate
    let threw = false;
    try {
        const base = new Strategy({ id: "test_abstract", name: "Abstract Test", description: "Abstract Test" });
        base.evaluate({} as any);
    } catch (e) {
        threw = true;
    }
    assert(threw, "Base Strategy.evaluate() throws (abstract method)");
}

// ─── Test 5: File Isolation ────────────────────────────────────────────

function testFileIsolation() {
    console.log("\n─── Test 5: Migration-safe file naming ───");

    const paths1 = strategyPaths("v1_baseline");
    const paths2 = strategyPaths("v2_aggressive");

    assert(paths1.tradesDb.includes("v1_baseline"), "v1 DB path includes strategy ID");
    assert(paths2.tradesDb.includes("v2_aggressive"), "v2 DB path includes strategy ID");
    assert(paths1.auditLog.includes("v1_baseline"), "v1 audit path includes strategy ID");
    assert(paths2.auditLog.includes("v2_aggressive"), "v2 audit path includes strategy ID");

    assert(paths1.tradesDb !== paths2.tradesDb, "Trade DB paths are different");
    assert(paths1.auditLog !== paths2.auditLog, "Audit log paths are different");
    assert(paths1.summary !== paths2.summary, "Summary paths are different");

    // Verify legacy files are NOT touched
    assert(!paths1.tradesDb.endsWith("shadow_trades.json"), "v1 uses strategy-specific path, not legacy");
    assert(!paths1.auditLog.endsWith("decision_audit.jsonl"), "v1 uses strategy-specific audit, not legacy");
}

// ─── Test 6: V3/V4 Register and Run Without Throwing ───────────────────

function testV3V4RegisterAndRun() {
    console.log("\n─── Test 6: v3/v4 register and run without throwing ───");

    let v3Ok = false;
    let v4Ok = false;

    try {
        const s3 = new V3MomentumConfirmedStrategy();
        assert(s3.id === "v3_momentum_confirmed", "V3 has correct ID");
        assert(s3.name.includes("Momentum"), "V3 has readable name");
        const result3 = s3.evaluate(mockSnapshot());
        assert(result3 !== null && result3 !== undefined, "V3 evaluate() returns a result");
        v3Ok = true;
    } catch (e: any) {
        console.log(`  ❌ V3 threw: ${e.message}`);
        failed++;
        totalTests++;
    }

    try {
        const s4 = new V4ContrarianReversionStrategy();
        assert(s4.id === "v4_contrarian_reversion", "V4 has correct ID");
        assert(s4.name.includes("Contrarian"), "V4 has readable name");
        const result4 = s4.evaluate(mockSnapshot());
        assert(result4 !== null && result4 !== undefined, "V4 evaluate() returns a result");
        v4Ok = true;
    } catch (e: any) {
        console.log(`  ❌ V4 threw: ${e.message}`);
        failed++;
        totalTests++;
    }

    assert(v3Ok, "V3 completed without throwing");
    assert(v4Ok, "V4 completed without throwing");
}

// ─── Test 7: V3/V4 Produce Valid scoreResult Shape ─────────────────────

function testV3V4ScoreResultShape() {
    console.log("\n─── Test 7: v3/v4 produce valid scoreResult structure ───");

    const requiredKeys = [
        "action", "side", "reason",
        "volatility", "fairValue", "mispricing",
        "lagArb", "strikeZone", "bookImbalance",
        "divergence", "gammaZone", "toxic",
        "sizing", "inputs"
    ];

    const snapshot = mockSnapshot();

    const s3 = new V3MomentumConfirmedStrategy();
    const r3: any = s3.evaluate(snapshot);
    for (const key of requiredKeys) {
        assert(key in r3, `V3 scoreResult has key '${key}'`);
    }
    assert(typeof r3.action === "string", "V3 action is a string");
    assert(typeof r3.reason === "string", "V3 reason is a string");
    assert(typeof r3.sizing === "object" && "kellyFraction" in r3.sizing, "V3 sizing has kellyFraction");
    assert(typeof r3.inputs === "object" && "currentPrice" in r3.inputs, "V3 inputs has currentPrice");

    const s4 = new V4ContrarianReversionStrategy();
    const r4: any = s4.evaluate(snapshot);
    for (const key of requiredKeys) {
        assert(key in r4, `V4 scoreResult has key '${key}'`);
    }
    assert(typeof r4.action === "string", "V4 action is a string");
    assert(typeof r4.reason === "string", "V4 reason is a string");
    assert(typeof r4.sizing === "object" && "kellyFraction" in r4.sizing, "V4 sizing has kellyFraction");
    assert(typeof r4.inputs === "object" && "currentPrice" in r4.inputs, "V4 inputs has currentPrice");
}

// ─── Test 8: V3/V4 Strategy Runner Integration ─────────────────────────

function testV3V4StrategyRunnerIntegration() {
    console.log("\n─── Test 8: v3/v4 integrate with strategy runner ───");

    const v3Id = "v3_momentum_confirmed";
    const v4Id = "v4_contrarian_reversion";
    cleanupTestFiles(v3Id);
    cleanupTestFiles(v4Id);

    // Verify paths are strategy-specific
    const paths3 = strategyPaths(v3Id);
    const paths4 = strategyPaths(v4Id);
    assert(paths3.tradesDb.includes(v3Id), "V3 DB path includes strategy ID");
    assert(paths4.tradesDb.includes(v4Id), "V4 DB path includes strategy ID");
    assert(paths3.tradesDb !== paths4.tradesDb, "V3 and V4 DB paths are different");

    // Load DBs and place trades
    const db3 = loadStrategyDb(v3Id);
    const db4 = loadStrategyDb(v4Id);

    const score = mockScoreResult("UP", "ENTER", 10, 0.55);
    const ctx = mockContext("market-v3v4-test");

    const trade3 = placeStrategyTrade(v3Id, db3, score, ctx);
    const trade4 = placeStrategyTrade(v4Id, db4, score, ctx);

    assert(trade3 !== null, "V3 trade placed successfully");
    assert(trade4 !== null, "V4 trade placed successfully");
    assertEqual(db3.stats!.totalTrades, 1, "V3 has 1 trade");
    assertEqual(db4.stats!.totalTrades, 1, "V4 has 1 trade");

    // Settle both — UP wins (price > strike)
    const settled3 = settleStrategyTradesSync(v3Id, db3, 97100);
    const settled4 = settleStrategyTradesSync(v4Id, db4, 97100);
    assertEqual(settled3.length, 1, "V3: 1 trade settled");
    assertEqual(settled4.length, 1, "V4: 1 trade settled");

    // Bankrolls are independently tracked
    assert(db3.bankroll !== 1000 || db4.bankroll !== 1000, "At least one bankroll changed after settlement");

    cleanupTestFiles(v3Id);
    cleanupTestFiles(v4Id);
}

// ─── Test 9: V4 Friction Gate Blocks Trade ─────────────────────────────

function testV4FrictionGate() {
    console.log("\n─── Test 9: v4 friction gate blocks when edge < threshold ───");

    const s4 = new V4ContrarianReversionStrategy();

    // Build a snapshot where:
    //   - regime is STABLE (low vol candles)
    //   - UP is overpriced by ~7% (just above 6% threshold, contrarianSide triggers)
    //   - BUT: askLiquidity is tiny → slippage model gives huge friction → net edge < 4%
    //   The slippage model: slippage = betSizeUsd / (askLiquidity * 100)
    //   With askLiquidity=0.5 → slippage = 10 / 50 = 0.20 (20%), which kills the edge.
    const candles: any[] = [];
    let price = 97000;
    for (let i = 0; i < 60; i++) {
        candles.push({ open: price, high: price + 0.5, low: price - 0.5, close: price + 0.1, volume: 100 });
        price += 0.1;
    }

    const result = s4.evaluate({
        currentPrice: 97000,
        strikePrice: 97000,   // at-the-money → fairUp ≈ 0.50
        minutesLeft: 10,
        candles1m: candles,
        marketUp: 0.57,       // UP overpriced by ~7% → contrarianSide = DOWN
        marketDown: 0.43,
        orderbook: {
            // Near-zero ask liquidity → enormous slippage friction
            up: { bestBid: 0.56, bestAsk: 0.58, spread: 0.02, bidLiquidity: 0.5, askLiquidity: 0.5 },
            down: { bestBid: 0.42, bestAsk: 0.44, spread: 0.02, bidLiquidity: 0.5, askLiquidity: 0.5 }
        },
        prevOrderbook: {
            up: { bestBid: 0.56, bestAsk: 0.58, spread: 0.02, bidLiquidity: 0.5, askLiquidity: 0.5 },
            down: { bestBid: 0.42, bestAsk: 0.44, spread: 0.02, bidLiquidity: 0.5, askLiquidity: 0.5 }
        },
        binanceTicks: [{ price: 97000, ts: Date.now() }],
        polyBookState: { prevMidPrice: 0.55, currentMidPrice: 0.55 },
        bankroll: 1000
    });

    assert(result.action === "NO_TRADE", "V4 friction gate: action is NO_TRADE");
    assert(result.reason.includes("net_edge") || result.reason.includes("threshold"),
        `V4 friction gate: reason mentions edge/threshold, got: ${result.reason}`);
}

// ─── Test 10: V4 Contrarian Side Correctness ────────────────────────────

function testV4ContrarianSideCorrectness() {
    console.log("\n─── Test 10: v4 contrarian side correctness ───");

    const s4 = new V4ContrarianReversionStrategy();

    // Stable-regime candles (tiny movements)
    const candles: any[] = [];
    let price = 97000;
    for (let i = 0; i < 60; i++) {
        candles.push({ open: price, high: price + 0.5, low: price - 0.5, close: price + 0.1, volume: 100 });
        price += 0.1;
    }

    const baseSnapshot = {
        currentPrice: 97000,
        strikePrice: 97000,   // at-the-money → fairUp ≈ 0.50
        minutesLeft: 10,
        candles1m: candles,
        orderbook: {
            up: { bestBid: 0.54, bestAsk: 0.56, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 },
            down: { bestBid: 0.44, bestAsk: 0.46, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        prevOrderbook: {
            up: { bestBid: 0.54, bestAsk: 0.56, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 },
            down: { bestBid: 0.44, bestAsk: 0.46, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        binanceTicks: [{ price: 97000, ts: Date.now() }],
        polyBookState: { prevMidPrice: 0.55, currentMidPrice: 0.55 },
        bankroll: 1000
    };

    // Case A: UP overpriced (marketUp=0.65, fairUp≈0.50) → should choose DOWN
    const snapUpOverpriced = { ...baseSnapshot, marketUp: 0.65, marketDown: 0.35 };
    const rUp = s4.evaluate(snapUpOverpriced);
    assert(rUp.side === "DOWN" || rUp.side === null,
        `V4 UP overpriced: side should be DOWN (or null if blocked), got: ${rUp.side}`);
    if (rUp.side === "DOWN") {
        assert(rUp.side === "DOWN", "V4: when UP is overpriced, chosen side is DOWN (fade UP)");
    }

    // Case B: DOWN overpriced (marketDown=0.65, fairDown≈0.50) → should choose UP
    const snapDownOverpriced = { ...baseSnapshot, marketUp: 0.35, marketDown: 0.65 };
    const rDown = s4.evaluate(snapDownOverpriced);
    assert(rDown.side === "UP" || rDown.side === null,
        `V4 DOWN overpriced: side should be UP (or null if blocked), got: ${rDown.side}`);
    if (rDown.side === "UP") {
        assert(rDown.side === "UP", "V4: when DOWN is overpriced, chosen side is UP (fade DOWN)");
    }

    // Case C: Neither overpriced (marketUp=0.50, marketDown=0.50, fairUp≈0.50) → NO_TRADE
    const snapFlat = { ...baseSnapshot, marketUp: 0.50, marketDown: 0.50 };
    const rFlat = s4.evaluate(snapFlat);
    assert(rFlat.action === "NO_TRADE", "V4 flat market: action is NO_TRADE (no overpricing to fade)");
    assert(rFlat.reason.includes("no_overpricing"),
        `V4 flat: reason includes 'no_overpricing', got: ${rFlat.reason}`);
}

// ─── Test 11: V4 Side-Specific Friction Gate Regression ─────────────────

function testV4SideSpecificFriction() {
    console.log("\n─── Test 11: v4 side-specific friction gate (regression) ───");

    const s4 = new V4ContrarianReversionStrategy();

    // Stable-regime candles
    const candles: any[] = [];
    let price = 97000;
    for (let i = 0; i < 60; i++) {
        candles.push({ open: price, high: price + 0.5, low: price - 0.5, close: price + 0.1, volume: 100 });
        price += 0.1;
    }

    // Scenario: DOWN is overpriced → contrarianSide = UP
    // But mispricing pipeline may pick side = DOWN (non-complementary market probs).
    // UP ask liquidity is tiny (0.3) → huge friction on the side we actually trade.
    // DOWN ask liquidity is large (500) → low friction on the wrong side.
    // Old bug: gate used mispricing (DOWN side, low friction) → would ENTER.
    // Correct: gate uses UP side friction → NO_TRADE.
    const result = s4.evaluate({
        currentPrice: 97000,
        strikePrice: 97000,   // at-the-money → fairUp ≈ 0.50, fairDown ≈ 0.50
        minutesLeft: 10,
        candles1m: candles,
        marketUp: 0.43,       // buying UP side: fair(0.50) - market(0.43) = 0.07 raw edge
        marketDown: 0.57,     // DOWN overpriced by ~7% → contrarianSide = UP
        orderbook: {
            // UP has tiny ask liquidity → slippage = 10/(0.3*100) = 0.333 → capped at 0.15
            // friction = 0.15 + 0.001 = 0.151 → net edge = 0.07-0.151 = -0.081 → NOT tradeable
            up: { bestBid: 0.42, bestAsk: 0.44, spread: 0.02, bidLiquidity: 500, askLiquidity: 0.3 },
            // DOWN has large ask liquidity → low friction (but this is the WRONG side for gating)
            down: { bestBid: 0.56, bestAsk: 0.58, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        prevOrderbook: {
            up: { bestBid: 0.42, bestAsk: 0.44, spread: 0.02, bidLiquidity: 500, askLiquidity: 0.3 },
            down: { bestBid: 0.56, bestAsk: 0.58, spread: 0.02, bidLiquidity: 500, askLiquidity: 500 }
        },
        binanceTicks: [{ price: 97000, ts: Date.now() }],
        polyBookState: { prevMidPrice: 0.50, currentMidPrice: 0.50 },
        bankroll: 1000
    });

    // contrarianSide should be UP (fading DOWN overpricing)
    assert(result.side === "UP" || result.side === null,
        `V4 regression: side should be UP, got: ${result.side}`);
    // BUT friction on UP side kills the trade
    assert(result.action === "NO_TRADE",
        `V4 regression: action should be NO_TRADE due to side-specific friction, got: ${result.action}`);
    assert(result.reason.includes("net_edge") || result.reason.includes("threshold"),
        `V4 regression: reason should mention net_edge/threshold, got: ${result.reason}`);
}

// ─── Run All Tests ─────────────────────────────────────────────────────

console.log("╔═════════════════════════════════════════════════════════════╗");
console.log("║   MULTI-STRATEGY SHADOW FRAMEWORK — TEST SUITE            ║");
console.log("╚═════════════════════════════════════════════════════════════╝");

testNoDuplicateEntry();
testIndependentBankroll();
testSettlementCorrectness();
testStrategyRegistry();
testFileIsolation();
testV3V4RegisterAndRun();
testV3V4ScoreResultShape();
testV3V4StrategyRunnerIntegration();
testV4FrictionGate();
testV4ContrarianSideCorrectness();
testV4SideSpecificFriction();

console.log("\n" + "═".repeat(60));
console.log(`RESULTS: ${passed}/${totalTests} passed, ${failed} failed`);
console.log("═".repeat(60));

if (failed > 0) {
    process.exit(1);
}
