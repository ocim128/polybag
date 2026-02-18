#!/usr/bin/env node

/**
 * Session Parity Backtest
 *
 * Verifies that live shadow trading results match replayed calculations.
 * Reads shadow trade files and recomputes PnL using the exact same formulas
 * as the live system for parity audit.
 *
 * Usage:
 *   node scripts/backtest_session_parity.js [options]
 *
 * Options:
 *   --shadowDir DIR    Directory containing shadow trade files (default: ./logs)
 *   --strategies LIST  Comma-separated strategy IDs or "all" (default: all)
 *
 * Output:
 *   - logs/parity_report.json (detailed per-strategy comparison)
 *   - Console summary table
 *
 * Exit code:
 *   - 0 if all strategies pass parity
 *   - 1 if any strategy fails parity
 */

import fs from "node:fs";
import path from "node:path";

interface ShadowTrade {
    tradeId?: string;
    marketSlug?: string;
    side: "UP" | "DOWN";
    entryPrice: number;
    betSize: number;
    frictionLoss?: number;
    pnlAfterFriction?: number;
    settlementMs?: number;
    outcome?: "WIN" | "LOSS";
    resolvedOutcome?: "UP" | "DOWN";
}

interface ShadowDb {
    initialBankroll: number;
    bankroll: number;
    trades: ShadowTrade[];
    stats?: {
        wins?: number;
        losses?: number;
        totalPnl?: number;
    };
}

// ─── Configuration ─────────────────────────────────────────────────────

const DEFAULT_SHADOW_DIR = "./logs";
const PARITY_REPORT_PATH = "./logs/parity_report.json";
const PARITY_TOLERANCE_PNL = 0.01;      // $0.01 tolerance
const PARITY_TOLERANCE_ROI = 0.0001;    // 0.01% tolerance (as decimal)

// ─── Helpers ─────────────────────────────────────────────────────────────

function round2(x: number): number {
    return Math.round(x * 100) / 100;
}

function loadShadowTrades(shadowDir: string, strategyId: string): ShadowDb | null {
    const filePath = path.join(shadowDir, `shadow_trades_${strategyId}.json`);
    try {
        const raw = fs.readFileSync(filePath, "utf8");
        return JSON.parse(raw);
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[PARITY] Failed to load ${filePath}: ${message}`);
        return null;
    }
}

function getSettledTrades(db: ShadowDb | null): ShadowTrade[] {
    if (!db || !Array.isArray(db.trades)) return [];
    return db.trades.filter((t: ShadowTrade & { settled?: boolean }) => t.settled === true);
}

/**
 * Recompute PnL using exact same formulas as live system.
 * 
 * Settlement formula (from strategy_runner.js):
 *   shares = betSize / entryPrice
 *   grossPnl = won ? shares * (1 - entryPrice) : -betSize
 *   pnl = round2(grossPnl)
 *   pnlAfterFriction = round2(grossPnl - frictionLoss)
 * 
 * Bankroll progression:
 *   bankroll += pnlAfterFriction
 */
function recomputeParityPnL(trade: ShadowTrade, currentBankroll: number) {
    // Determine win/loss based on resolved outcome
    // If resolvedOutcome exists, use it; otherwise fallback to original outcome
    const resolvedOutcome = trade.resolvedOutcome || 
        (trade.outcome === "WIN" ? trade.side : trade.side === "UP" ? "DOWN" : "UP");
    
    const won = trade.side === resolvedOutcome;
    
    // Calculate shares and gross PnL
    const entryPrice = trade.entryPrice;
    const betSize = trade.betSize;
    const frictionLoss = trade.frictionLoss || 0;
    
    const shares = entryPrice > 0 ? betSize / entryPrice : 0;
    const grossPnl = won 
        ? shares * (1 - entryPrice) 
        : -betSize;
    
    // Apply same rounding as live system
    const pnl = round2(grossPnl);
    const pnlAfterFriction = round2(grossPnl - frictionLoss);
    
    // Compute new bankroll
    const newBankroll = round2(currentBankroll + pnlAfterFriction);
    
    return {
        won,
        pnl,
        pnlAfterFriction,
        newBankroll,
        shares,
        grossPnl
    };
}

/**
 * Run parity backtest for a single strategy.
 */
function runParityBacktest(shadowDir: string, strategyId: string) {
    const db = loadShadowTrades(shadowDir, strategyId);
    if (!db) {
        return { error: "Failed to load shadow trades" };
    }

    const settledTrades = getSettledTrades(db);
    
    if (settledTrades.length === 0) {
        return { 
            error: "No settled trades found",
            live: { settledTrades: 0, wins: 0, losses: 0, netPnl: 0, roi: 0 },
            parity: { settledTrades: 0, wins: 0, losses: 0, netPnl: 0, roi: 0 },
            diff: { settledTrades: 0, wins: 0, losses: 0, netPnl: 0, roi: 0 },
            bankrollCheck: {
                trackedLiveFinalBankroll: db?.initialBankroll || 1000,
                expectedLiveFinalBankroll: db?.bankroll ?? (db?.initialBankroll || 1000),
                delta: 0,
                warning: null
            },
            pass: true
        };
    }

    // Sort trades by settlement time for proper bankroll progression
    const sortedTrades = [...settledTrades].sort((a, b) => 
        (a.settlementMs || 0) - (b.settlementMs || 0)
    );

    // Live stats from shadow file
    const liveStats = {
        settledTrades: settledTrades.length,
        wins: db.stats?.wins || 0,
        losses: db.stats?.losses || 0,
        netPnl: db.stats?.totalPnl || 0,
        roi: db.initialBankroll > 0 
            ? (db.bankroll - db.initialBankroll) / db.initialBankroll 
            : 0,
        finalBankroll: db.bankroll,
        initialBankroll: db.initialBankroll
    };

    // Recompute parity stats
    let parityWins = 0;
    let parityLosses = 0;
    let parityNetPnl = 0;
    let currentBankroll = db.initialBankroll || 1000;
    const initialBankroll = currentBankroll;
    
    // Track live bankroll sequentially
    let liveBankroll = initialBankroll;
    
    const tradeDetails = [];

    for (const trade of sortedTrades) {
        const parity = recomputeParityPnL(trade, currentBankroll);
        
        if (parity.won) {
            parityWins++;
        } else {
            parityLosses++;
        }
        
        parityNetPnl = round2(parityNetPnl + parity.pnlAfterFriction);
        currentBankroll = parity.newBankroll;
        
        // Update live bankroll sequentially
        liveBankroll = round2(liveBankroll + (trade.pnlAfterFriction ?? 0));
        
        tradeDetails.push({
            tradeId: trade.tradeId,
            marketSlug: trade.marketSlug,
            side: trade.side,
            liveOutcome: trade.outcome,
            parityWon: parity.won,
            livePnl: trade.pnlAfterFriction,
            parityPnl: parity.pnlAfterFriction,
            pnlDelta: round2((trade.pnlAfterFriction ?? 0) - parity.pnlAfterFriction),
            liveBankrollAfter: liveBankroll,
            parityBankrollAfter: parity.newBankroll
        });
    }
    
    // Warn if tracked live bankroll doesn't match expected final
    const liveBankrollMismatch = round2(liveBankroll - liveStats.finalBankroll);
    let bankrollWarning = null;
    if (Math.abs(liveBankrollMismatch) > 0.01) {
        bankrollWarning = `[PARITY] Warning: ${strategyId} live bankroll drift ${liveBankrollMismatch} (tracked: ${liveBankroll}, expected: ${liveStats.finalBankroll})`;
        console.warn(bankrollWarning);
    }

    const parityStats = {
        settledTrades: sortedTrades.length,
        wins: parityWins,
        losses: parityLosses,
        netPnl: parityNetPnl,
        roi: initialBankroll > 0 
            ? (currentBankroll - initialBankroll) / initialBankroll 
            : 0,
        finalBankroll: currentBankroll,
        initialBankroll
    };

    // Calculate diffs
    const diff = {
        settledTrades: liveStats.settledTrades - parityStats.settledTrades,
        wins: liveStats.wins - parityStats.wins,
        losses: liveStats.losses - parityStats.losses,
        netPnl: round2(liveStats.netPnl - parityStats.netPnl),
        roi: round2((liveStats.roi - parityStats.roi) * 10000) / 10000 // Keep 4 decimal places
    };

    // Determine pass/fail
    const pass = 
        diff.settledTrades === 0 &&
        diff.wins === 0 &&
        diff.losses === 0 &&
        Math.abs(diff.netPnl) <= PARITY_TOLERANCE_PNL &&
        Math.abs(diff.roi) <= PARITY_TOLERANCE_ROI;

    return {
        live: liveStats,
        parity: parityStats,
        diff,
        bankrollCheck: {
            trackedLiveFinalBankroll: liveBankroll,
            expectedLiveFinalBankroll: liveStats.finalBankroll,
            delta: liveBankrollMismatch,
            warning: bankrollWarning
        },
        pass,
        tradeDetails: tradeDetails.slice(-10) // Last 10 for debugging
    };
}

// ─── Console Output ──────────────────────────────────────────────────────

function printSummaryTable(results: Map<string, any>): void {
    console.log("\n╔══════════════════════════════════════════════════════════════════════════════╗");
    console.log("║           SESSION PARITY BACKTEST RESULTS                                    ║");
    console.log("╠════════════════════╦════════════╦════════════╦═════════╦═════════╦═══════╦════════╣");
    console.log("║ Strategy           ║ LiveTrades ║ ParityTrad ║ LivePnL ║ ParityP ║ Delta ║ Status ║");
    console.log("╠════════════════════╬════════════╬════════════╬═════════╬═════════╬═══════╬════════╣");

    for (const [strategyId, result] of results) {
        if (result.error) {
            console.log(`║ ${strategyId.padEnd(18)} ║ ${"ERROR".padEnd(10)} ║ ${result.error.slice(0, 10).padEnd(10)} ║ ${"N/A".padEnd(7)} ║ ${"N/A".padEnd(7)} ║ ${"N/A".padEnd(5)} ║ ${"❌ FAIL".padEnd(6)} ║`);
            continue;
        }

        const liveTrades = String(result.live.settledTrades).padStart(10);
        const parityTrades = String(result.parity.settledTrades).padStart(10);
        const livePnl = `$${result.live.netPnl.toFixed(2)}`.padStart(7);
        const parityPnl = `$${result.parity.netPnl.toFixed(2)}`.padStart(7);
        const delta = `$${result.diff.netPnl.toFixed(2)}`.padStart(5);
        const status = result.pass ? "✅ PASS" : "❌ FAIL";

        console.log(`║ ${strategyId.padEnd(18)} ║ ${liveTrades} ║ ${parityTrades} ║ ${livePnl} ║ ${parityPnl} ║ ${delta} ║ ${status.padEnd(6)} ║`);
    }

    console.log("╚════════════════════╩════════════╩════════════╩═════════╩═════════╩═══════╩════════╝");

    // Print pass/fail summary
    const total = results.size;
    const passed = [...results.values()].filter((r: any) => r.pass).length;
    const failed = total - passed;

    console.log(`\nParity Summary: ${passed}/${total} strategies passed`);
    if (failed > 0) {
        console.log(`Failed strategies: ${[...results.entries()].filter(([_, r]) => !r.pass).map(([id, _]) => id).join(", ")}`);
    }
}

// ─── Main ────────────────────────────────────────────────────────────────

function parseArgs(argv: string[]) {
    const args = {
        shadowDir: DEFAULT_SHADOW_DIR,
        strategies: "all"
    };

    for (let i = 2; i < argv.length; i++) {
        const key = argv[i];
        const val = argv[i + 1];
        switch (key) {
            case "--shadowDir": args.shadowDir = val; i++; break;
            case "--strategies": args.strategies = val; i++; break;
        }
    }

    return args;
}

function getStrategyIds(args: { shadowDir: string; strategies: string }): string[] {
    if (args.strategies === "all") {
        // Auto-discover from shadow files
        try {
            const files = fs.readdirSync(args.shadowDir);
            const shadowFiles = files.filter((f: string) => f.startsWith("shadow_trades_") && f.endsWith(".json"));
            return shadowFiles.map((f: string) => f.replace("shadow_trades_", "").replace(".json", ""));
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[PARITY] Failed to read shadow directory: ${message}`);
            return [];
        }
    }
    return args.strategies.split(",").map((s: string) => s.trim()).filter(Boolean);
}

function main() {
    const args = parseArgs(process.argv);
    
    console.log("╔════════════════════════════════════════════════════════════════════╗");
    console.log("║   SESSION PARITY BACKTEST                                          ║");
    console.log("╚════════════════════════════════════════════════════════════════════╝");
    console.log(`\n  Shadow directory: ${args.shadowDir}`);
    console.log(`  Strategies: ${args.strategies}`);

    const strategyIds = getStrategyIds(args);
    
    if (strategyIds.length === 0) {
        console.error("[PARITY] No strategies found");
        process.exit(1);
    }

    console.log(`  Found ${strategyIds.length} strategy(s): ${strategyIds.join(", ")}\n`);

    const results = new Map<string, any>();

    for (const strategyId of strategyIds) {
        console.log(`[PARITY] Processing ${strategyId}...`);
        const result = runParityBacktest(args.shadowDir, strategyId);
        results.set(strategyId, result);
    }

    // Print summary table
    printSummaryTable(results);

    // Write detailed report
    const report = {
        generatedAt: new Date().toISOString(),
        shadowDir: args.shadowDir,
        strategies: args.strategies,
        tolerance: {
            pnl: PARITY_TOLERANCE_PNL,
            roi: PARITY_TOLERANCE_ROI
        },
        results: Object.fromEntries(results)
    };

    try {
        fs.mkdirSync(path.dirname(PARITY_REPORT_PATH), { recursive: true });
        fs.writeFileSync(PARITY_REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
        console.log(`\nDetailed report saved to: ${PARITY_REPORT_PATH}`);
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[PARITY] Failed to write report: ${message}`);
    }

    // Exit with error code if any strategy failed
    const anyFailed = [...results.values()].some((r: any) => !r.pass);
    process.exit(anyFailed ? 1 : 0);
}

main();

