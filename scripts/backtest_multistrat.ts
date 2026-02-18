#!/usr/bin/env node

/**
 * Historical Multi-Strategy Backtest Runner
 *
 * Usage:
 *   node scripts/backtest_multistrat.js [options]
 *
 * Options:
 *   --from YYYY-MM-DD       Start date (default: 14 days ago)
 *   --to YYYY-MM-DD         End date (default: today)
 *   --maxMarkets N          Max markets to replay (default: 50)
 *   --seriesId ID           Polymarket series ID (default: 10192)
 *   --include strat1,strat2 Comma-separated strategy IDs (default: all 4)
 *   --bankroll N            Initial bankroll per strategy (default: 1000)
 *   --seed N                RNG seed for reproducibility (default: 42)
 *   --maxBetPct N           Max bet as % of bankroll (default: disabled)
 *   --refreshCache          Skip cache reads, fetch fresh data from APIs
 *
 * Example:
 *   node scripts/backtest_multistrat.js --from 2025-09-01 --to 2025-09-15 --maxMarkets 20 --seed 42
 */

import { fetchClosedMarkets, fetchTokenPriceHistory, BacktestMarket } from "../src/data/historical_loader.js";
import { fetchKlinesRange } from "../src/data/binance.js";
import { replayMarket } from "../src/backtest/replay_engine.js";
import { StrategyContext } from "../src/engines/strategy_runner.js";
import { generateReport, printLeaderboard, MarketSummary, AggregatedState } from "../src/backtest/report_generator.js";
import { setRefreshCache } from "../src/backtest/cache_manager.js";
import { V1BaselineStrategy } from "../src/engines/strategies/v1_baseline.js";
import { V2AggressiveStrategy } from "../src/engines/strategies/v2_aggressive.js";
import { V3MomentumConfirmedStrategy } from "../src/engines/strategies/v3_momentum_confirmed.js";
import { V4ContrarianReversionStrategy } from "../src/engines/strategies/v4_contrarian_reversion.js";
import { MetaController } from "../src/engines/meta_controller.js";
import { Strategy } from "../src/engines/strategy_interface.js";
import { StrategyTrade, RegimeBreakdown } from "../src/engines/strategy_report.js";

interface Args {
    from: string | null;
    to: string | null;
    maxMarkets: number;
    seriesId: string;
    include: string;
    bankroll: number;
    seed: number;
    maxBetPct: number | null;
    refreshCache: boolean;
    metaEnable: boolean;
    metaMaxEntries: number;
    _explicitFrom?: boolean;
}

// ─── Parse CLI Args ────────────────────────────────────────────────────

function parseArgs(argv: string[]): Args {
    const args: Args = {
        from: null,
        to: null,
        maxMarkets: 50,
        seriesId: "10192",
        include: "v1_baseline,v2_aggressive,v3_momentum_confirmed,v4_contrarian_reversion",
        bankroll: 1000,
        seed: 42,
        maxBetPct: null,    // disabled by default — honor strategy sizing
        refreshCache: false,
        metaEnable: false,
        metaMaxEntries: 1
    };

    for (let i = 2; i < argv.length; i++) {
        const key = argv[i];
        const val = argv[i + 1];
        switch (key) {
            case "--from": args.from = val; i++; break;
            case "--to": args.to = val; i++; break;
            case "--maxMarkets": args.maxMarkets = Number(val) || 50; i++; break;
            case "--seriesId": args.seriesId = val; i++; break;
            case "--include": args.include = val; i++; break;
            case "--bankroll": args.bankroll = Number(val) || 1000; i++; break;
            case "--seed": args.seed = Number(val) || 42; i++; break;
            case "--maxBetPct": args.maxBetPct = Number(val); i++; break;
            case "--refreshCache": args.refreshCache = true; break; // no value arg
            case "--metaEnable": args.metaEnable = true; break;
            case "--metaMaxEntries": args.metaMaxEntries = Number(val); i++; break;
        }
    }

    // Default date range: rolling last 14 days (computed at runtime)
    // Track if user explicitly provided --from (for 0-market fallback logic)
    args._explicitFrom = !!args.from;
    if (!args.from) {
        const d = new Date();
        d.setDate(d.getDate() - 14);
        args.from = d.toISOString().slice(0, 10);
    }
    if (!args.to) {
        args.to = new Date().toISOString().slice(0, 10);
    }

    return args;
}

// ─── Strategy Factory ──────────────────────────────────────────────────

const STRATEGY_MAP: Record<string, () => Strategy> = {
    v1_baseline: () => new V1BaselineStrategy(),
    v2_aggressive: () => new V2AggressiveStrategy(),
    v3_momentum_confirmed: () => new V3MomentumConfirmedStrategy(),
    v4_contrarian_reversion: () => new V4ContrarianReversionStrategy()
};


const STRATEGY_ALIASES: Record<string, string> = {
    v1: "v1_baseline",
    v2: "v2_aggressive",
    v3: "v3_momentum_confirmed",
    v4: "v4_contrarian_reversion"
};

function instantiateStrategies(includeStr: string | null): Strategy[] {
    const raw = String(includeStr || "").trim();
    const useAll = !raw || raw.toLowerCase() === "all" || raw === "*";
    const ids = useAll
        ? Object.keys(STRATEGY_MAP)
        : raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((id) => STRATEGY_ALIASES[id.toLowerCase()] || id);
    const uniqueIds = [...new Set(ids)];
    const strategies: Strategy[] = [];

    for (const id of uniqueIds) {
        const factory = STRATEGY_MAP[id];
        if (!factory) {
            console.warn(`[BACKTEST] Unknown strategy "${id}" - skipping.`);
            continue;
        }
        strategies.push(factory());
    }

    if (strategies.length === 0) {
        throw new Error("[BACKTEST] No valid strategies specified. Aborting.");
    }

    return strategies;
}

// ─── Main ──────────────────────────────────────────────────────────────

async function main() {
    const args = parseArgs(process.argv);

    // Set global refreshCache flag BEFORE any data fetching
    if (args.refreshCache) {
        setRefreshCache(true);
        console.log("[CACHE] --refreshCache: bypassing all cache reads\n");
    }

    console.log("╔═══════════════════════════════════════════════════════════════╗");
    console.log("║   HISTORICAL MULTI-STRATEGY BACKTEST                        ║");
    console.log("╚═══════════════════════════════════════════════════════════════╝");
    console.log();
    console.log(`  Date range:    ${args.from} → ${args.to}`);
    console.log(`  Max markets:   ${args.maxMarkets}`);
    console.log(`  Series ID:     ${args.seriesId}`);
    console.log(`  Strategies:    ${args.include}`);
    console.log(`  Bankroll:      $${args.bankroll}`);
    console.log(`  Seed:          ${args.seed}`);
    console.log(`  Max bet %:     ${args.maxBetPct != null ? args.maxBetPct + "%" : "disabled (honor strategy sizing)"}`);
    console.log(`  Refresh cache: ${args.refreshCache}`);
    console.log(`  Meta-Ctrl:     ${args.metaEnable ? "ENABLED" : "disabled"}`);
    console.log();

    // 1. Fetch closed markets
    console.log("─── Step 1: Fetching closed markets ───────────────────────────");
    let markets: BacktestMarket[] = await fetchClosedMarkets({
        seriesId: args.seriesId,
        from: args.from!,
        to: args.to!,
        maxMarkets: args.maxMarkets
    });

    let effectiveFrom = args.from;

    // Fallback: if rolling default returned 0 markets, try a wider 90-day window
    if (markets.length === 0 && !args._explicitFrom) {
        console.log("   No markets in last 14 days, retrying with 90-day window...");
        const fallback = new Date();
        fallback.setDate(fallback.getDate() - 90);
        const widerFrom = fallback.toISOString().slice(0, 10);
        effectiveFrom = widerFrom;
        markets = await fetchClosedMarkets({
            seriesId: args.seriesId,
            from: widerFrom,
            to: args.to!,
            maxMarkets: args.maxMarkets
        });
        if (markets.length > 0) {
            console.log(`   Fallback found ${markets.length} markets (from ${widerFrom}).`);
        }
    }

    if (markets.length === 0) {
        console.error("\n❌ No closed markets found for the given parameters. Aborting.");
        console.error("   Check your date range and seriesId.");
        console.error("   Tip: Use --refreshCache to bypass cached empty results.");
        process.exit(1);
    }

    console.log(`   Found ${markets.length} markets to replay.\n`);

    // 2. Instantiate strategies
    const strategies = instantiateStrategies(args.include || null);
    console.log(`   Running ${strategies.length} strategies: ${strategies.map((s) => s.id).join(", ")}\n`);

    // 3. Initialize aggregated state per strategy
    const aggregatedStates = new Map<string, AggregatedState>();
    for (const strat of strategies) {
        aggregatedStates.set(strat.id, {
            initialBankroll: args.bankroll,
            bankroll: args.bankroll,
            settledTrades: [],
            stats: {
                totalPnl: 0,
                totalFriction: 0,
                regimeBreakdown: {
                    SPIKE: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                    STABLE: { trades: 0, pnl: 0, wins: 0, losses: 0 }
                },
                timeLeftBreakdown: {
                    EARLY: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                    MID: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                    LATE: { trades: 0, pnl: 0, wins: 0, losses: 0 }
                }
            }
        });
        // Extra properties tracking (cast to allow extra props if not in interface)
        const state: any = aggregatedStates.get(strat.id);
        state.peakBankroll = args.bankroll;
        state.stats.totalTrades = 0;
        state.stats.wins = 0;
        state.stats.losses = 0;
    }

    const marketSummaries: MarketSummary[] = [];

    // Initialize MetaController if enabled
    // Uses default config from file + CLI overrides via args if we passed them,
    // but MetaController constructor reads own config or takes override.
    // Let's pass simple override if args has it.
    const metaController = args.metaEnable
        ? new MetaController({
            enabled: true,
            maxNewEntriesPerMarket: args.metaMaxEntries
        })
        : null;

    // 4. Replay each market
    console.log("─── Step 2: Replaying markets ─────────────────────────────────");

    for (let i = 0; i < markets.length; i++) {
        const market = markets[i];
        const progress = `[${i + 1}/${markets.length}]`;

        try {
            // Fetch 1m candles with 60min warmup
            const warmupMs = 60 * 60_000;
            const candles = await fetchKlinesRange({
                startTime: market.startTimeMs - warmupMs,
                endTime: market.endTimeMs
            });

            if (!candles || candles.length === 0) {
                console.log(`   ${progress} ⚠ ${market.slug}: No candles available — skipping.`);
                continue;
            }

            // Resolve strike price from Binance candle at market start time
            // Strike = BTC price at the start of the 15m window
            if (!market.strikePrice) {
                const strikeCandle = candles.find((c) =>
                    c.openTime <= market.startTimeMs && c.closeTime >= market.startTimeMs
                ) || candles.find((c) =>
                    Math.abs(c.openTime - market.startTimeMs) < 120_000
                );

                if (strikeCandle) {
                    market.strikePrice = strikeCandle.close;
                } else {
                    // Use first candle within the market window
                    const windowCandles = candles.filter((c) => c.openTime >= market.startTimeMs);
                    if (windowCandles.length > 0) {
                        market.strikePrice = windowCandles[0].open;
                    } else {
                        console.log(`   ${progress} ⚠ ${market.slug}: Cannot resolve strike price — skipping.`);
                        continue;
                    }
                }
            }

            // Build bankrolls from current aggregated state
            const bankrolls: Record<string, number> = {};
            for (const strat of strategies) {
                const sState = aggregatedStates.get(strat.id);
                if (sState) bankrolls[strat.id] = sState.bankroll;
            }

            // Attempt to fetch historical CLOB prices for this market
            let proxyConfig = {};
            try {
                const historicalPrices = await fetchTokenPriceHistory(market);
                if (historicalPrices && historicalPrices.size > 0) {
                    proxyConfig = { mode: "historical_market", historicalPrices };
                }
            } catch {
                // Graceful fallback to proxy
            }

            // Replay
            const { results, marketSummary } = replayMarket({
                market,
                candles1m: candles,
                strategies,
                bankrolls,
                seed: args.seed + i, // vary seed per market but deterministically
                maxBetPct: args.maxBetPct,
                proxyConfig,
                metaController,
                marketIndex: i
            });

            marketSummaries.push(marketSummary as unknown as MarketSummary);

            // Merge results into aggregated state
            let tradesSummary: string[] = [];
            for (const strat of strategies) {
                const marketState = results.get(strat.id);
                const aggState = aggregatedStates.get(strat.id);
                if (!aggState || !marketState) continue;

                // Update bankroll (carry forward)
                aggState.bankroll = marketState.bankroll;
                // Peak bankroll tracking using 'any' cast as it is not in AggregatedState interface yet (report gen doesnt use it but local logic does)
                const aggStateAny = aggState as any;
                aggStateAny.peakBankroll = Math.max(aggStateAny.peakBankroll, marketState.bankroll);

                // Merge trades
                aggState.settledTrades.push(...marketState.settledTrades);

                // Merge stats
                const aggStatsAny = aggState.stats as any;
                aggStatsAny.totalTrades += marketState.stats.totalTrades;
                aggStatsAny.wins += marketState.stats.wins;
                aggStatsAny.losses += marketState.stats.losses;

                aggState.stats.totalPnl += marketState.stats.totalPnl;
                aggState.stats.totalFriction += marketState.stats.totalFriction;

                // Merge regime breakdown
                for (const regime of ["SPIKE", "STABLE"]) {
                    if (aggState.stats.regimeBreakdown[regime] && marketState.stats.regimeBreakdown[regime]) {
                        const agg = aggState.stats.regimeBreakdown[regime];
                        const m = marketState.stats.regimeBreakdown[regime];
                        agg.trades += m.trades;
                        agg.pnl += m.pnl;
                        agg.wins += m.wins;
                        agg.losses += m.losses;
                    }
                }
                for (const phase of ["EARLY", "MID", "LATE"]) {
                    if (aggState.stats.timeLeftBreakdown[phase] && marketState.stats.timeLeftBreakdown[phase]) {
                        const agg = aggState.stats.timeLeftBreakdown[phase];
                        const m = marketState.stats.timeLeftBreakdown[phase];
                        agg.trades += m.trades;
                        agg.pnl += m.pnl;
                        agg.wins += m.wins;
                        agg.losses += m.losses;
                    }
                }

                const mTrades = marketState.settledTrades.length;
                if (mTrades > 0) {
                    tradesSummary.push(`${strat.id}:${mTrades}`);
                }
            }

            const tradesStr = tradesSummary.length > 0 ? tradesSummary.join(", ") : "no trades";
            const qualityTag = marketSummary.dataQuality !== "approx" ? ` [${marketSummary.dataQuality}]` : "";
            console.log(`   ${progress} ✓ ${market.slug} (${market.outcome})${qualityTag} — ${tradesStr}`);
        } catch (err: any) {
            console.log(`   ${progress} ✗ ${market.slug}: ${err.message}`);
        }
    }

    // 5. Generate report
    console.log("\n─── Step 3: Generating report ──────────────────────────────────");

    const { runId, outputDir, files } = generateReport({
        config: { ...args, effectiveFrom, marketsReplayed: marketSummaries.length },
        aggregatedStates,
        marketSummaries
    });

    // Log market range for comparability
    if (marketSummaries.length > 0) {
        const first = marketSummaries[0];
        const last = marketSummaries[marketSummaries.length - 1];
        console.log(`\n   Market Range (for comparability):`);
        console.log(`     First: ${first.slug} (${new Date(first.startTimeMs!).toISOString()})`);
        console.log(`     Last:  ${last.slug} (${new Date(last.startTimeMs!).toISOString()})`);
        console.log(`     Total: ${marketSummaries.length} markets`);
    }

    console.log(`   Run ID: ${runId}`);
    console.log(`   Output: ${outputDir}`);
    console.log(`   Files:`);
    for (const f of files) {
        console.log(`     → ${f}`);
    }

    // 6. Print leaderboard
    printLeaderboard(aggregatedStates, marketSummaries);

    // 7. Exit
    const anyTrades = [...aggregatedStates.values()].some((s: any) => s.stats.totalTrades > 0);
    if (!anyTrades) {
        console.log("\n⚠ WARNING: No trades were placed by any strategy across all markets.");
        console.log("  This may indicate insufficient edge or overly strict filters.");
    }

    console.log("\n✓ Backtest complete.\n");
}

main().catch((err) => {
    console.error("\n❌ BACKTEST FAILED:", err.message);
    console.error(err.stack);
    process.exit(1);
});
