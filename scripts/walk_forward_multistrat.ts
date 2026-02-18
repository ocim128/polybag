#!/usr/bin/env node

/**
 * Walk-Forward Multi-Strategy Backtest Runner
 * 
 * Behavior:
 * - Builds rolling folds chronologically.
 * - No overlap leakage between train and test inside each fold.
 * - Deterministic seeds: seed + foldIndex.
 * - Reuses existing backtest engine components.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fetchClosedMarkets, fetchTokenPriceHistory, BacktestMarket } from "../src/data/historical_loader.js";
import { fetchKlinesRange } from "../src/data/binance.js";
import { replayMarket } from "../src/backtest/replay_engine.js";
import { computeMetrics, computeDataQuality, printLeaderboard, MarketSummary, AggregatedState } from "../src/backtest/report_generator.js";
import { setRefreshCache } from "../src/backtest/cache_manager.js";
import { discoverStrategies } from "../src/engines/strategy_loader.js";
import { generateFolds, filterMarketsForFold, updateFoldStates, FoldDef, FoldState } from "../src/backtest/walk_forward_utils.js";
import { MetaController } from "../src/engines/meta_controller.js";
import { Strategy } from "../src/engines/strategy_interface.js";
import { StrategyTrade } from "../src/engines/strategy_report.js";

const LOGS_BASE = "./logs/walkforward";

interface Args {
    from: string | null;
    to: string | null;
    trainDays: number;
    testDays: number;
    stepDays: number;
    maxFolds: number | null;
    seriesId: string;
    include: string | null;
    exclude: string | null;
    bankroll: number;
    maxBetPct: number | null;
    seed: number;
    maxMarketsPerFold: number;
    refreshCache: boolean;
    carryBankroll: boolean;
    metaEnable: boolean;
    metaMaxEntries: number;
}


// ─── Parse CLI Args ────────────────────────────────────────────────────

function parseArgs(argv: string[]): Args {
    const args: Args = {
        from: null,
        to: null,
        trainDays: 14,
        testDays: 7,
        stepDays: 7,
        maxFolds: null,
        seriesId: "10192",
        include: null,
        exclude: null,
        bankroll: 1000,
        maxBetPct: null,
        seed: 42,
        maxMarketsPerFold: 50,
        refreshCache: false,
        carryBankroll: false,
        metaEnable: false,
        metaMaxEntries: 1
    };

    for (let i = 2; i < argv.length; i++) {
        const key = argv[i];
        const val = argv[i + 1];
        switch (key) {
            case "--from": args.from = val; i++; break;
            case "--to": args.to = val; i++; break;
            case "--trainDays": args.trainDays = Number(val) || 14; i++; break;
            case "--testDays": args.testDays = Number(val) || 7; i++; break;
            case "--stepDays": args.stepDays = Number(val) || 7; i++; break;
            case "--maxFolds": args.maxFolds = Number(val); i++; break;
            case "--seriesId": args.seriesId = val; i++; break;
            case "--include": args.include = val; i++; break;
            case "--exclude": args.exclude = val; i++; break;
            case "--bankroll": args.bankroll = Number(val) || 1000; i++; break;
            case "--maxBetPct": args.maxBetPct = Number(val); i++; break;
            case "--seed": args.seed = Number(val) || 42; i++; break;
            case "--maxMarketsPerFold": args.maxMarketsPerFold = Number(val) || 50; i++; break;
            case "--refreshCache": args.refreshCache = true; break;
            case "--carryBankroll": args.carryBankroll = true; break;
            case "--metaEnable": args.metaEnable = true; break;
            case "--metaMaxEntries": args.metaMaxEntries = Number(val); i++; break;
        }
    }

    if (!args.from) {
        const d = new Date();
        d.setDate(d.getDate() - 30); // Default to 30 days back to allow at least one fold
        args.from = d.toISOString().slice(0, 10);
    }
    if (!args.to) {
        args.to = new Date().toISOString().slice(0, 10);
    }

    return args;
}


// ─── Main ──────────────────────────────────────────────────────────────

async function main() {
    const args = parseArgs(process.argv);

    if (args.refreshCache) {
        setRefreshCache(true);
    }

    const runId = `wf_${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}_${Math.random().toString(36).slice(2, 6)}`;
    const outputDir = path.join(LOGS_BASE, runId);
    fs.mkdirSync(outputDir, { recursive: true });

    console.log("╔═══════════════════════════════════════════════════════════════╗");
    console.log("║   WALK-FORWARD MULTI-STRATEGY BACKTEST                      ║");
    console.log("╚═══════════════════════════════════════════════════════════════╝");
    console.log();
    console.log(`  Run ID:        ${runId}`);
    console.log(`  Date range:    ${args.from} → ${args.to}`);
    console.log(`  Train/Test:    ${args.trainDays}d / ${args.testDays}d (Step: ${args.stepDays}d)`);
    console.log(`  Bankroll:      $${args.bankroll} (${args.carryBankroll ? "carried" : "reset per fold"})`);
    console.log(`  Seed:          ${args.seed}`);
    console.log(`  Meta-Ctrl:     ${args.metaEnable ? "ENABLED" : "disabled"}`);
    console.log();

    // 1. Discover strategies
    console.log("─── Step 1: Discovering strategies ────────────────────────────");
    const strategies = await discoverStrategies({
        ...(args.include ? { include: args.include } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {})
    });
    console.log(`   Found ${strategies.length} strategies: ${strategies.map((s: Strategy) => s.id).join(", ")}\n`);

    // 2. Generate folds
    const folds = generateFolds(
        // Cast to GenerateFoldsArgs type to match interface exactly if strictness issues
        {
            from: args.from!,
            to: args.to!,
            trainDays: args.trainDays,
            testDays: args.testDays,
            stepDays: args.stepDays,
            maxFolds: args.maxFolds || undefined
        }
    );
    console.log(`   Generated ${folds.length} folds.\n`);

    if (folds.length === 0) {
        console.warn("⚠ WARNING: No folds generated for the given parameters. Running artifact-only mode.");
    }

    // 3. Execution state
    const overallStates = new Map<string, any>();
    for (const s of strategies) {
        overallStates.set(s.id, {
            id: s.id,
            foldsParticipated: 0,
            totalTrades: 0,
            totalPnl: 0,
            foldRois: [] as number[],
            foldResults: [] as any[], // { foldIdx, roi, pnl, trades, winRate, maxDrawdown }
            settledTrades: [] as StrategyTrade[],
            totalFriction: 0
        });
    }

    // Tracking for carryBankroll
    const currentBankrolls = new Map<string, number>();
    for (const s of strategies) {
        currentBankrolls.set(s.id, args.bankroll);
    }

    const foldSummaries: any[] = [];
    const championPath: any[] = [];

    // 4. Replay Loop
    console.log("─── Step 2: Replaying folds ───────────────────────────────────");

    for (const fold of folds) {
        console.log(`\n▶ Fold ${fold.index}: [Train ${fold.trainStart}..${fold.trainEnd}] [Test ${fold.testStart}..${fold.testEnd}]`);

        // Fetch markets for the test window
        // Problem fix: strictly disjoint markets per fold using exclusive upper bound on endTimeMs.
        let testMarketsRaw = await fetchClosedMarkets({
            seriesId: args.seriesId,
            from: fold.testStart,
            to: fold.testEnd,
            maxMarkets: args.maxMarketsPerFold * 2 // Fetch extra to allow filtering
        });

        // Strict Filter using helper
        const testMarkets = filterMarketsForFold(testMarketsRaw, fold, args.maxMarketsPerFold);

        if (testMarkets.length === 0) {
            console.log(`   ⚠ Skip Fold ${fold.index}: 0 test markets found (after strict filter).`);
            foldSummaries.push({ ...fold, testMarkets: 0, status: "SKIPPED", reason: "No test markets" });
            continue;
        }

        // Boundary Leakage Guard: Check for overlap with previous fold
        if (foldSummaries.length > 0) {
            const prevFold = foldSummaries[foldSummaries.length - 1];
            if (prevFold.marketSlugs) {
                const currentSlugs = new Set(testMarkets.map(m => m.slug));
                const overlap = prevFold.marketSlugs.filter((slug: string) => currentSlugs.has(slug));
                if (overlap.length > 0) {
                    const msg = `[CRITICAL] Fold boundary leakage! Markets ${overlap.join(", ")} found in both Fold ${prevFold.index} and ${fold.index}`;
                    if (process.env.NODE_ENV === 'test') throw new Error(msg);
                    console.error(`\n❌ ${msg}\n`);
                }
            }
        }

        console.log(`   Replaying ${testMarkets.length} test markets...`);

        // Initialize MetaController for this fold (resetting state)
        const metaController = args.metaEnable
            ? new MetaController({
                enabled: true,
                maxNewEntriesPerMarket: args.metaMaxEntries
            })
            : null;

        // Initialize fold state
        const foldStates = new Map<string, FoldState>();
        for (const s of strategies) {
            const startBankroll = args.carryBankroll && currentBankrolls.has(s.id) ? currentBankrolls.get(s.id)! : args.bankroll;
            foldStates.set(s.id, {
                bankroll: startBankroll,
                peakBankroll: startBankroll,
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
            });
        }

        const marketSummaries: MarketSummary[] = [];

        // Replay each market in the test window
        for (let i = 0; i < testMarkets.length; i++) {
            const market = testMarkets[i];
            try {
                const warmupMs = 60 * 60_000;
                const candles = await fetchKlinesRange({
                    startTime: market.startTimeMs - warmupMs,
                    endTime: market.endTimeMs
                });

                if (!candles || candles.length === 0) continue;

                // Resolve strike price
                if (!market.strikePrice) {
                    const strikeCandle = candles.find(c => c.openTime >= market.startTimeMs);
                    market.strikePrice = strikeCandle ? strikeCandle.open : null;
                    if (!market.strikePrice) continue;
                }

                const bankrolls: Record<string, number> = {};
                for (const s of strategies) {
                    bankrolls[s.id] = foldStates.get(s.id)!.bankroll;
                }

                let proxyConfig = {};
                try {
                    const historicalPrices = await fetchTokenPriceHistory(market);
                    if (historicalPrices && historicalPrices.size > 0) {
                        proxyConfig = { mode: "historical_market", historicalPrices };
                    }
                } catch { }

                const { results, marketSummary } = replayMarket({
                    market,
                    candles1m: candles,
                    strategies,
                    bankrolls,
                    seed: args.seed + fold.index * 1000 + i,
                    maxBetPct: args.maxBetPct,
                    proxyConfig,
                    metaController,
                    marketIndex: i
                });

                marketSummaries.push(marketSummary);

                // Merge results using helper
                updateFoldStates(foldStates, strategies, results);
            } catch (err: any) {
                console.warn(`      ⚠ ${market.slug} failed: ${err.message}`);
            }
        }

        // Fold metrics
        const leaderboard: any[] = [];
        for (const s of strategies) {
            const fState = foldStates.get(s.id)!;
            // Need to cast to AggregatedState because computeMetrics expects AggregatedState which has 'initialBankroll' 
            // but FoldState does not explicitly declare it (though logic is similar). 
            // Actually FoldState DOES NOT have initialBankroll in my definition in walk_forward_utils.
            // Let's create a compatible object or adjust types. 
            // computeMetrics expects AggregatedState which has initialBankroll.
            // I'll augment the object passed to computeMetrics.
            const compatState: AggregatedState = {
                initialBankroll: args.carryBankroll ? (currentBankrolls.get(s.id) || args.bankroll) : args.bankroll, // Logic approximation
                ...fState
            };

            // Adjust logic: fState has bankroll at start of fold? No, bankroll property tracks CURRENT bankroll.
            // Wait, fState tracks current state. computeMetrics calculates metrics over the *trades* usually?
            // computeMetrics uses state.initialBankroll to calc ROI.
            // If I carry bankroll, the initial bankroll for *this fold* is whatever it started with.
            // So logic above `initialBankroll: ...` seems correct for fold-specific statistics.

            const metrics = computeMetrics(compatState, fState.settledTrades);
            leaderboard.push({ strategy: s.id, ...metrics });

            // Update overall state
            const oState = overallStates.get(s.id);
            oState.foldsParticipated++;
            oState.totalTrades += metrics.tradeCount;
            oState.totalPnl += metrics.totalPnl;
            oState.foldRois.push(metrics.roi);
            oState.foldResults.push({
                foldIdx: fold.index,
                ...metrics
            });
            oState.settledTrades.push(...fState.settledTrades);
            oState.totalFriction += metrics.frictionPaid;

            if (args.carryBankroll) {
                currentBankrolls.set(s.id, fState.bankroll);
            }
        }

        leaderboard.sort((a, b) => b.roi - a.roi);
        const best = leaderboard[0];
        championPath.push({ foldIdx: fold.index, strategy: best.strategy, roi: best.roi, pnl: best.totalPnl });

        // Record quality for aggregation
        const foldQuality = computeDataQuality(marketSummaries);
        foldSummaries.push({ ...fold, testMarkets: testMarkets.length, status: "OK", marketSlugs: testMarkets.map(m => m.slug), quality: foldQuality });

        // Save fold report
        const foldReportPath = path.join(outputDir, `fold_${fold.index}_report.json`);
        fs.writeFileSync(foldReportPath, JSON.stringify({ fold, marketSummaries, leaderboard }, null, 2));

        // Save fold leaderboard
        const foldLBPath = path.join(outputDir, `fold_${fold.index}_leaderboard.csv`);
        const lbHeader = "strategy,totalPnl,roi,winRate,tradeCount,maxDrawdown";
        const lbRows = leaderboard.map(r => `${r.strategy},${r.totalPnl},${r.roi},${r.winRate},${r.tradeCount},${r.maxDrawdown}`);
        fs.writeFileSync(foldLBPath, [lbHeader, ...lbRows].join("\n"));

        console.log(`   Fold Complete. Best: ${best.strategy} (${best.roi}% ROI)`);
    }

    // 5. Final Aggregation
    console.log("\n─── Step 3: Generating overall summary ────────────────────────");

    const strategySummaryRows: any[] = [];
    for (const [id, oState] of overallStates) {
        const rois = oState.foldRois;
        const meanRoi = rois.length > 0 ? rois.reduce((a: number, b: number) => a + b, 0) / rois.length : 0;
        const sortedRois = [...rois].sort((a: number, b: number) => a - b);
        const medianRoi = sortedRois.length > 0 ? sortedRois[Math.floor(sortedRois.length / 2)] : 0;
        const positiveFolds = rois.filter((r: number) => r > 0).length;
        const consistency = rois.length > 0 ? positiveFolds / rois.length : 0;

        // Sharpe-like mean of fold ROIs
        const variance = rois.length > 1 ? rois.reduce((s: number, r: number) => s + (r - meanRoi) ** 2, 0) / (rois.length - 1) : 0;
        const stdRoi = Math.sqrt(variance);
        const sharpeRatio = stdRoi > 0 ? meanRoi / stdRoi : 0;

        const worstFold = Math.min(0, ...rois);

        const row = {
            strategy: id,
            foldsParticipated: oState.foldsParticipated,
            totalTrades: oState.totalTrades,
            totalPnl: round2(oState.totalPnl),
            meanFoldRoi: round2(meanRoi),
            medianFoldRoi: round2(medianRoi),
            consistencyScore: round4(consistency),
            worstFoldRoi: round2(worstFold),
            maxDrawdownWorstFold: round2(worstFold), // Deprecated alias
            sharpeRatio: round4(sharpeRatio),
            totalWinRate: oState.totalTrades > 0 ? round2(oState.settledTrades.filter((t: StrategyTrade) => t.outcome === "WIN").length / oState.totalTrades * 100) : 0
        };
        strategySummaryRows.push(row);
    }

    strategySummaryRows.sort((a, b) => b.meanFoldRoi - a.meanFoldRoi);

    // 6. Aggregate Data Quality
    const aggregateQuality: any = {
        foldQualityCounts: { exact: 0, hybrid: 0, approx: 0 },
        historicalProbabilityTickCount: 0,
        proxyProbabilityTickCount: 0,
        historicalOrderbookTickCount: 0,
        proxyOrderbookTickCount: 0,
        totalTicks: 0
    };

    for (const f of foldSummaries) {
        if (f.quality) {
            const q = f.quality;
            aggregateQuality.foldQualityCounts[q.overallQuality]++;
            aggregateQuality.historicalProbabilityTickCount += q.historicalProbabilityTickCount || 0;
            aggregateQuality.proxyProbabilityTickCount += q.proxyProbabilityTickCount || 0;
            aggregateQuality.historicalOrderbookTickCount += q.historicalOrderbookTickCount || 0;
            aggregateQuality.proxyOrderbookTickCount += q.proxyOrderbookTickCount || 0;
            aggregateQuality.totalTicks += q.totalTicks || 0;
        }
    }

    aggregateQuality.probabilityProxyTickFraction = aggregateQuality.totalTicks > 0 ? round4(aggregateQuality.proxyProbabilityTickCount / aggregateQuality.totalTicks) : 1;
    aggregateQuality.orderbookProxyTickFraction = aggregateQuality.totalTicks > 0 ? round4(aggregateQuality.proxyOrderbookTickCount / aggregateQuality.totalTicks) : 1;

    // Save Overall Summary CSV
    const summaryCsvPath = path.join(outputDir, "overall_strategy_summary.csv");
    const summaryHeader = "strategy,folds,totalTrades,totalPnl,meanFoldRoi,medianFoldRoi,winRate,worstFoldRoi,sharpeRatio,consistency";
    const summaryCsvRows = strategySummaryRows.map(r =>
        `${r.strategy},${r.foldsParticipated},${r.totalTrades},${r.totalPnl},${r.meanFoldRoi},${r.medianFoldRoi},${r.totalWinRate},${r.worstFoldRoi},${r.sharpeRatio},${r.consistencyScore}`
    );
    fs.writeFileSync(summaryCsvPath, [summaryHeader, ...summaryCsvRows].join("\n"));

    // Save Overall Summary JSON
    fs.writeFileSync(path.join(outputDir, "overall_strategy_summary.json"), JSON.stringify({
        metadata: {
            runId,
            generatedAt: new Date().toISOString(),
            config: args,
            aggregation: aggregateQuality
        },
        strategies: strategySummaryRows
    }, null, 2));

    // Save Folds CSV
    const foldsCsvPath = path.join(outputDir, "folds.csv");
    const foldsHeader = "fold,trainStart,trainEnd,testStart,testEnd,markets,status,reason";
    const foldsRows = foldSummaries.map(f => `${f.index},${f.trainStart},${f.trainEnd},${f.testStart},${f.testEnd},${f.testMarkets},${f.status},${f.reason || ""}`);
    fs.writeFileSync(foldsCsvPath, [foldsHeader, ...foldsRows].join("\n"));

    // Save Champion Path CSV
    const championPathPath = path.join(outputDir, "champion_path.csv");
    const champHeader = "fold,strategy,roi,pnl";
    const champRows = championPath.map(c => `${c.foldIdx},${c.strategy},${c.roi},${c.pnl}`);
    fs.writeFileSync(championPathPath, [champHeader, ...champRows].join("\n"));

    // Save Run Config
    fs.writeFileSync(path.join(outputDir, "run_config.json"), JSON.stringify({ runId, generatedAt: new Date().toISOString(), ...args }, null, 2));

    console.log(`\n   Run ID: ${runId}`);
    console.log(`   Output: ${outputDir}`);
    console.log(`   Folds:  ${folds.length}`);
    console.log();

    // Print mini leaderboard of overall consistency
    console.log("─── Overall Summary (Sorted by Mean Fold ROI) ──────────────────");
    console.log(pad("Strategy", 25) + pad("Folds", 8) + pad("Trades", 8) + pad("Mean ROI", 12) + pad("Success", 10) + pad("Sharpe", 10));
    for (const r of strategySummaryRows) {
        console.log(pad(r.strategy, 25) + pad(r.foldsParticipated, 8) + pad(r.totalTrades, 8) + pad(r.meanFoldRoi + "%", 12) + pad((r.consistencyScore * 100).toFixed(0) + "%", 10) + pad(r.sharpeRatio.toFixed(2), 10));
    }
    console.log();
    console.log("✓ Walk-forward complete.");
}

function pad(s: string | number, n: number): string { return String(s).padEnd(n); }
function round2(x: number): number { return Math.round(x * 100) / 100; }
function round4(x: number): number { return Math.round(x * 10000) / 10000; }

main().catch(err => {
    console.error("\n❌ WALK-FORWARD FAILED:", err.message);
    console.error(err.stack);
    process.exit(1);
});
