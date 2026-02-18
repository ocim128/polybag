/**
 * Backtest Mock — Feed historical data through executionAwareScore
 *
 * Usage:
 *   node scripts/test_engine.js [csv_path]
 *
 * CSV format (header required):
 *   timestamp, btc_price, strike_price, market_up, market_down, minutes_left,
 *   bid_liq_up, ask_liq_up, spread_up, bid_liq_down, ask_liq_down, spread_down
 *
 * If no CSV is provided, it generates synthetic "flash crash" test data.
 *
 * Output:
 *   - Console summary table
 *   - ./logs/backtest_results.json with full trade history
 */

import fs from "node:fs";
import path from "node:path";
import { executionAwareScore } from "../src/engines/stat_scorer.js";

// ─── Interfaces ────────────────────────────────────────────────────────

interface CsvRow {
    timestamp: string;
    btc_price: number;
    strike_price: number;
    market_up: number;
    market_down: number;
    minutes_left: number;
    bid_liq_up: number;
    ask_liq_up: number;
    spread_up: number;
    bid_liq_down: number;
    ask_liq_down: number;
    spread_down: number;
    [key: string]: string | number | null; // Allow index access for parsing
}

interface Candle {
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

interface TradeLog {
    minute: number;
    action: string;
    side: string | null;
    btcPrice: number;
    strike: number;
    fairUp: number;
    marketUp: number;
    rawEdge: number;
    netEdge: number;
    volRegime: string;
    betSize: number;
    frictionLoss: number;
    outcome: "WIN" | "LOSS";
    grossPnl: number;
    netPnl: number;
    bankrollAfter: number;
}

interface OrderBookSide {
    bestBid: number;
    bestAsk: number;
    spread: number;
    bidLiquidity: number;
    askLiquidity: number;
}

interface OrderBook {
    up: OrderBookSide;
    down: OrderBookSide;
}

// ─── CSV Parser (minimal, no deps) ─────────────────────────────────────

function parseCsv(text: string): CsvRow[] {
    const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) throw new Error("CSV must have header + at least 1 data row");

    const header = lines[0].split(",").map((h) => h.trim());
    const rows: CsvRow[] = [];

    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",").map((c) => c.trim());
        const row: any = {};
        for (let j = 0; j < header.length; j++) {
            const v = cols[j] ?? "";
            row[header[j]] = v === "" ? null : (isNaN(Number(v)) ? v : Number(v));
        }
        rows.push(row as CsvRow);
    }

    return rows;
}

// ─── Synthetic Test Data: $1,000 Flash Crash ────────────────────────────

function generateFlashCrash(): CsvRow[] {
    const rows: CsvRow[] = [];
    const basePrice = 97500;
    const strike = 97450;
    const totalMinutes = 15;

    for (let min = 0; min <= totalMinutes; min++) {
        let btcPrice;
        if (min <= 5) {
            // Normal range
            btcPrice = basePrice + (Math.random() - 0.5) * 50;
        } else if (min <= 8) {
            // Flash crash: -$1000 over 3 minutes
            const crashProgress = (min - 5) / 3;
            btcPrice = basePrice - crashProgress * 1000 + (Math.random() - 0.5) * 30;
        } else if (min <= 12) {
            // Recovery bounce
            const recoveryProgress = (min - 8) / 4;
            btcPrice = (basePrice - 1000) + recoveryProgress * 600 + (Math.random() - 0.5) * 40;
        } else {
            // Settling
            btcPrice = basePrice - 400 + (Math.random() - 0.5) * 20;
        }

        // Polymarket odds (deliberately lagging the crash)
        const fairUp = btcPrice > strike ? 0.5 + Math.min((btcPrice - strike) / 500, 0.45) : 0.5 - Math.min((strike - btcPrice) / 500, 0.45);
        // Simulate market lag: odds adjust slower
        const laggedUp = min <= 6 ? 0.55 : min <= 8 ? 0.45 : min <= 10 ? 0.30 : 0.35;

        rows.push({
            timestamp: new Date(Date.now() - (totalMinutes - min) * 60_000).toISOString(),
            btc_price: Math.round(btcPrice * 100) / 100,
            strike_price: strike,
            market_up: Math.round(laggedUp * 100) / 100,
            market_down: Math.round((1 - laggedUp) * 100) / 100,
            minutes_left: totalMinutes - min,
            bid_liq_up: 300 + Math.floor(Math.random() * 200),
            ask_liq_up: 250 + Math.floor(Math.random() * 150),
            spread_up: 0.02 + Math.random() * 0.03,
            bid_liq_down: 280 + Math.floor(Math.random() * 200),
            ask_liq_down: 230 + Math.floor(Math.random() * 150),
            spread_down: 0.02 + Math.random() * 0.03
        });
    }

    return rows;
}

// ─── Build candle history from price series ─────────────────────────────

function buildCandlesFromPrices(prices: number[]): Candle[] {
    // Create fake 1m candles from a price series
    // Each entry becomes a candle with small randomized OHLC
    return prices.map((p) => {
        const jitter = p * 0.0002; // 0.02% noise
        return {
            open: p - jitter / 2,
            high: p + jitter,
            low: p - jitter,
            close: p + (Math.random() - 0.5) * jitter,
            volume: 50 + Math.random() * 100
        };
    });
}

// ─── Main Backtest Loop ─────────────────────────────────────────────────

function runBacktest(rows: CsvRow[]) {
    console.log(`\n${"═".repeat(70)}`);
    console.log(`  BACKTEST ENGINE — ${rows.length} data points`);
    console.log(`${"═".repeat(70)}\n`);

    const bankroll = 1000;
    const trades: TradeLog[] = [];
    let currentBankroll = bankroll;

    // Build price history for candle construction
    const allPrices = rows.map((r) => r.btc_price);

    // Build binance tick history for lag detection
    const binanceTicks = rows.map((r, i) => ({
        price: r.btc_price,
        ts: Date.now() - (rows.length - i) * 60_000
    }));

    let prevOrderbook: OrderBook | null = null;

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];

        // Build candles from all prices up to this point (min 35 for adaptive vol)
        const pricesSoFar = allPrices.slice(0, Math.min(i + 1, allPrices.length));
        while (pricesSoFar.length < 35) pricesSoFar.unshift(pricesSoFar[0]); // pad
        const candles = buildCandlesFromPrices(pricesSoFar);

        const orderbook: OrderBook = {
            up: {
                bestBid: (row.market_up || 0.5) - 0.01,
                bestAsk: (row.market_up || 0.5) + 0.01,
                spread: row.spread_up || 0.02,
                bidLiquidity: row.bid_liq_up || 300,
                askLiquidity: row.ask_liq_up || 250
            },
            down: {
                bestBid: (row.market_down || 0.5) - 0.01,
                bestAsk: (row.market_down || 0.5) + 0.01,
                spread: row.spread_down || 0.02,
                bidLiquidity: row.bid_liq_down || 280,
                askLiquidity: row.ask_liq_down || 230
            }
        };

        // Poly book state for lag detection
        const polyBookState = {
            prevMidPrice: prevOrderbook ? (prevOrderbook.up.bestBid + prevOrderbook.up.bestAsk) / 2 : undefined,
            currentMidPrice: (orderbook.up.bestBid + orderbook.up.bestAsk) / 2
        };

        // Slice recent ticks for lag detection
        const recentTicks = binanceTicks.slice(Math.max(0, i - 30), i + 1);

        const result = executionAwareScore({
            currentPrice: row.btc_price,
            strikePrice: row.strike_price,
            minutesLeft: row.minutes_left,
            candles1m: candles,
            marketUp: row.market_up,
            marketDown: row.market_down,
            orderbook,
            prevOrderbook: prevOrderbook || orderbook,
            binanceTicks: recentTicks,
            polyBookState,
            bankroll: currentBankroll
        });

        // Determine if this would be a winning trade at settlement
        const finalPrice = allPrices[allPrices.length - 1];
        const upWins = finalPrice > row.strike_price;
        const wouldWin = result.side === "UP" ? upWins : !upWins;

        // Simulate trade if action is ENTER or LAG_ARB
        if (result.action === "ENTER" || result.action === "LAG_ARB_ENTRY") {
            const entryPrice = result.side === "UP" ? row.market_up : row.market_down;
            const betSize = result.sizing.betSize;
            const shares = entryPrice > 0 ? betSize / entryPrice : 0;
            const frictionLoss = result.mispricing.friction * betSize;

            const grossPnl = wouldWin
                ? shares * (1 - entryPrice)
                : -betSize;
            const netPnl = grossPnl - frictionLoss;

            currentBankroll += netPnl;

            trades.push({
                minute: row.minutes_left,
                action: result.action,
                side: result.side,
                btcPrice: row.btc_price,
                strike: row.strike_price,
                fairUp: result.fairValue.fairUp,
                marketUp: row.market_up,
                rawEdge: result.mispricing.rawEdge,
                netEdge: result.mispricing.netEdge,
                volRegime: result.volatility.regime,
                betSize,
                frictionLoss: Math.round(frictionLoss * 100) / 100,
                outcome: wouldWin ? "WIN" : "LOSS",
                grossPnl: Math.round(grossPnl * 100) / 100,
                netPnl: Math.round(netPnl * 100) / 100,
                bankrollAfter: Math.round(currentBankroll * 100) / 100
            });
        }

        // Print row
        const actionColor = result.action === "ENTER" || result.action === "LAG_ARB_ENTRY"
            ? "\x1b[32m" : result.action === "PAUSE" ? "\x1b[31m" : "\x1b[90m";

        const outcomeStr = (result.action === "ENTER" || result.action === "LAG_ARB_ENTRY")
            ? (wouldWin ? "\x1b[32mWIN\x1b[0m" : "\x1b[31mLOSS\x1b[0m")
            : "\x1b[90m---\x1b[0m";

        console.log(
            `[${String(row.minutes_left).padStart(2)}m left]` +
            ` BTC: $${row.btc_price.toFixed(0).padStart(6)}` +
            ` | Fair↑: ${(result.fairValue.fairUp * 100).toFixed(0)}%` +
            ` Mkt↑: ${(row.market_up * 100).toFixed(0)}%` +
            ` | Edge: ${(result.mispricing.netEdge * 100).toFixed(1)}%` +
            ` | Vol: ${result.volatility.regime.padEnd(6)}` +
            ` | ${actionColor}${result.action.padEnd(14)}\x1b[0m` +
            ` | ${outcomeStr}`
        );

        prevOrderbook = orderbook;
    }

    // ─── Summary ──────────────────────────────────────────────────────────

    const wins = trades.filter((t) => t.outcome === "WIN").length;
    const losses = trades.filter((t) => t.outcome === "LOSS").length;
    const totalPnl = trades.reduce((s, t) => s + t.netPnl, 0);
    const totalFriction = trades.reduce((s, t) => s + t.frictionLoss, 0);
    const lagArbTrades = trades.filter((t) => t.action === "LAG_ARB_ENTRY").length;

    console.log(`\n${"═".repeat(70)}`);
    console.log(`  BACKTEST RESULTS`);
    console.log(`${"─".repeat(70)}`);
    console.log(`  Initial Bankroll:  $${bankroll.toFixed(2)}`);
    console.log(`  Final Bankroll:    $${currentBankroll.toFixed(2)}`);
    console.log(`  Total PnL:         $${totalPnl.toFixed(2)} (${((currentBankroll - bankroll) / bankroll * 100).toFixed(2)}% ROI)`);
    console.log(`  Total Friction:    $${totalFriction.toFixed(2)}`);
    console.log(`  Trades:            ${trades.length} (${wins}W / ${losses}L)`);
    console.log(`  Win Rate:          ${trades.length > 0 ? (wins / trades.length * 100).toFixed(1) : 0}%`);
    console.log(`  Lag-Arb Trades:    ${lagArbTrades}`);
    console.log(`${"═".repeat(70)}\n`);

    // Save results
    const resultsPath = "./logs/backtest_results.json";
    try {
        fs.mkdirSync("./logs", { recursive: true });
        fs.writeFileSync(resultsPath, JSON.stringify({
            generatedAt: new Date().toISOString(),
            scenario: csvPath ? path.basename(csvPath) : "synthetic_flash_crash",
            initialBankroll: bankroll,
            finalBankroll: Math.round(currentBankroll * 100) / 100,
            totalPnl: Math.round(totalPnl * 100) / 100,
            totalFriction: Math.round(totalFriction * 100) / 100,
            trades: trades.length,
            wins,
            losses,
            winRate: trades.length > 0 ? Math.round(wins / trades.length * 1000) / 10 : 0,
            lagArbTrades,
            tradeLog: trades
        }, null, 2), "utf8");
        console.log(`  Results saved to: ${resultsPath}\n`);
    } catch (err: any) {
        console.log(`  Failed to save results: ${err.message}\n`);
    }
}

// ─── Entry Point ────────────────────────────────────────────────────────

const csvPath = process.argv[2] || null;

let rows: CsvRow[];
if (csvPath) {
    console.log(`Loading CSV: ${csvPath}`);
    const raw = fs.readFileSync(csvPath, "utf8");
    rows = parseCsv(raw);
} else {
    console.log("No CSV provided — generating synthetic flash crash scenario...");
    rows = generateFlashCrash();
}

runBacktest(rows);
