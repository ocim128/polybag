#!/usr/bin/env node

/**
 * Unit tests for Walk-Forward testing system (Correctness Audit Patch)
 */

import { discoverStrategies } from "../src/engines/strategy_loader.js";
import { generateFolds, filterMarketsForFold, updateFoldStates } from "../src/backtest/walk_forward_utils.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Strategy } from "../src/engines/strategy_interface.js";
import { BacktestMarket } from "../src/data/historical_loader.js";
import { FoldDef, FoldState, MarketState } from "../src/backtest/walk_forward_utils.js";

import { execSync } from "node:child_process";

async function testFoldGenerationBoundaries() {
    console.log("▶ Testing Fold Generation Boundaries...");
    const args = { from: "2025-01-01", to: "2025-01-31", trainDays: 14, testDays: 7, stepDays: 7, maxFolds: undefined };
    const folds = generateFolds(args);
    if (folds.length !== 2) throw new Error(`Expected 2 folds, got ${folds.length}`);
    if (folds[0].testEndMs !== folds[1].testStartMs) throw new Error("Boundary mismatch");
    console.log("   ✓ Fold generation milestones verified.");
}

async function testBoundaryLeakagePrevention() {
    console.log("▶ Testing Boundary Leakage Prevention (Production Helper)...");
    const fold = { index: 0, trainStart: "", trainEnd: "", testStart: "", testEnd: "", testStartMs: 1000, testEndMs: 2000 } as FoldDef;
    const markets = [
        { slug: "inclusive", endTimeMs: 1000 },
        { slug: "exclusive", endTimeMs: 2000 },
        { slug: "mid", endTimeMs: 1500 }
    ] as unknown as BacktestMarket[];
    const filtered = filterMarketsForFold(markets, fold, 50);
    const slugs = filtered.map((m) => m.slug);
    if (!slugs.includes("inclusive")) throw new Error("Should include start boundary");
    if (slugs.includes("exclusive")) throw new Error("Should exclude end boundary");
    console.log("   ✓ Production filter helper verified.");
}

async function testCarryBankrollRegression() {
    console.log("▶ Testing Carry Bankroll (Production Helper)...");
    const strategies = [{ id: "strat1" }] as unknown as Strategy[];
    const foldStates = new Map<string, FoldState>([[
        "strat1",
        {
            bankroll: 1000,
            peakBankroll: 1000,
            settledTrades: [],
            stats: {
                totalTrades: 0,
                wins: 0,
                losses: 0,
                totalPnl: 0,
                totalFriction: 0,
                regimeBreakdown: {
                    SPIKE: { trades: 0, wins: 0, losses: 0, pnl: 0 },
                    STABLE: { trades: 0, wins: 0, losses: 0, pnl: 0 }
                },
                timeLeftBreakdown: {
                    EARLY: { trades: 0, wins: 0, losses: 0, pnl: 0 },
                    MID: { trades: 0, wins: 0, losses: 0, pnl: 0 },
                    LATE: { trades: 0, wins: 0, losses: 0, pnl: 0 }
                }
            }
        }
    ]]);
    const results = new Map<string, MarketState>([[
        "strat1",
        {
            bankroll: 1100,
            stats: {
                totalTrades: 1,
                wins: 1,
                losses: 0,
                totalPnl: 100,
                totalFriction: 5,
                regimeBreakdown: {
                    SPIKE: { trades: 1, wins: 1, losses: 0, pnl: 100 },
                    STABLE: { trades: 0, wins: 0, losses: 0, pnl: 0 }
                },
                timeLeftBreakdown: {
                    EARLY: { trades: 1, wins: 1, losses: 0, pnl: 100 },
                    MID: { trades: 0, wins: 0, losses: 0, pnl: 0 },
                    LATE: { trades: 0, wins: 0, losses: 0, pnl: 0 }
                }
            },
            settledTrades: [{ netPnl: 100 } as any]
        }
    ]]);

    updateFoldStates(foldStates, strategies, results);
    const state = foldStates.get("strat1");
    if (!state) throw new Error("Missing fold state for strat1");
    if (state.bankroll !== 1100) throw new Error("Bankroll update failed");
    if (state.stats.totalPnl !== 100) throw new Error("PnL update failed");
    console.log("   ✓ Production state update helper verified.");
}

async function testDiscoveryDeduplication() {
    console.log("▶ Testing Strategy Discovery Deduplication...");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "strat-test-"));
    try {
        const content = `export class S1 { constructor() { this.id = 'dup'; this.evaluate = () => {}; } }; export class S2 { constructor() { this.id = 'dup'; this.evaluate = () => {}; } };`;
        fs.writeFileSync(path.join(tmpDir, "dup.js"), content);
        const discovered = await discoverStrategies({ customDir: tmpDir });
        if (discovered.length !== 1) throw new Error(`Expected 1 strategy, got ${discovered.length}`);
        if (discovered[0].id !== "dup") throw new Error("Wrong ID found");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log("   ✓ Strategy deduplication verified.");
}

async function testArtifactPersistence() {
    console.log("▶ Testing Artifact Persistence for 0-fold run...");

    // Command that produces 0 folds
    const cmd = "node scripts/walk_forward_multistrat.js --from 2026-02-15 --to 2026-02-16 --trainDays 10 --testDays 10 --stepDays 7";

    try {
        execSync(cmd, { stdio: "pipe" });
    } catch {
        // Runner handles 0 folds gracefully now
    }

    const baseDir = "./logs/walkforward";
    const dirs = fs.readdirSync(baseDir)
        .filter((d) => d.startsWith("wf_"))
        .map((d) => ({ name: d, time: fs.statSync(path.join(baseDir, d)).mtime.getTime() }))
        .sort((a, b) => b.time - a.time);

    if (dirs.length === 0) throw new Error("No walk-forward logs found");

    const newestDir = path.join(baseDir, dirs[0].name);
    const artifacts = ["run_config.json", "folds.csv", "overall_strategy_summary.csv", "overall_strategy_summary.json", "champion_path.csv"];

    for (const art of artifacts) {
        if (!fs.existsSync(path.join(newestDir, art))) {
            throw new Error(`Missing artifact: ${art} in ${newestDir}`);
        }
    }

    const foldsContent = fs.readFileSync(path.join(newestDir, "folds.csv"), "utf8");
    const lines = foldsContent.trim().split("\n");
    if (lines.length > 1) {
        throw new Error(`Expected 0 folds in CSV, got ${lines.length - 1} rows.`);
    }

    console.log(`   ✓ All 5 artifacts produced in ${dirs[0].name} despite 0 folds.`);
}

async function runAll() {
    process.env.NODE_ENV = "test";
    console.log("╔═══════════════════════════════════════════════════════════════╗");
    console.log("║   WALK-FORWARD FINAL CLEANUP TESTS                          ║");
    console.log("╚═══════════════════════════════════════════════════════════════╝");
    console.log();
    let passed = 0;
    const tests = [testFoldGenerationBoundaries, testBoundaryLeakagePrevention, testCarryBankrollRegression, testDiscoveryDeduplication, testArtifactPersistence];
    for (const test of tests) {
        try {
            await test();
            passed++;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`❌ Test Failed: ${test.name}\n${message}`);
        }
    }
    console.log(`\nTests: ${passed}/${tests.length} passed.`);
    if (passed < tests.length) process.exit(1);
}
runAll().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
});

