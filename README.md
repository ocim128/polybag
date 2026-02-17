# Polymarket BTC 15m Assistant

A real-time console trading assistant for Polymarket **"Bitcoin Up or Down" 15-minute** markets.

It combines:
- Polymarket market selection + UP/DOWN prices + liquidity
- Polymarket live WS **Chainlink BTC/USD CURRENT PRICE** (same feed shown on the Polymarket UI)
- Fallback to on-chain Chainlink (Polygon) via HTTP/WSS RPC
- Binance spot price for reference
- Short-term TA snapshot (Heiken Ashi, RSI, MACD, VWAP, Delta 1/3m)
- A simple live **Predict (LONG/SHORT %)** derived from the assistant’s current TA scoring

## Web UI Dashboard

The project includes a stunning localhost dashboard for managing backtests and viewing reports.

### Launching the UI
```powershell
npm run ui:dev
```
- **Backend:** `http://localhost:3000`
- **Frontend:** `http://localhost:3001`

### Features
- **Job Runner:** Launch Backtests and Walk-Forward analysis with custom params.
- **Live Logs:** Stream stdout/stderr directly to the browser.
- **Report Browser:** Browse historical runs and view interactive charts (PnL, ROI).
- **Strategy Leaderboards:** Compare strategy performance at a glance.

*Note: CLI workflows remain fully functional and untouched. The UI is a wrapper around the existing scripts.*

## Requirements

- Node.js **18+** (https://nodejs.org/en)
- npm (comes with Node)


## Run from terminal (step-by-step)

### 1) Clone the repository

```bash
git clone https://github.com/FrondEnt/PolymarketBTC15mAssistant.git
```

Alternative (no git):

- Click the green `<> Code` button on GitHub
- Choose `Download ZIP`
- Extract the ZIP
- Open a terminal in the extracted project folder

Then open a terminal in the project folder.

### 2) Install dependencies

```bash
npm install
```

### 3) (Optional) Set environment variables

You can run without extra config (defaults are included), but for more stable Chainlink fallback it’s recommended to set at least one Polygon RPC.

#### Windows PowerShell (current terminal session)

```powershell
$env:POLYGON_RPC_URL = "https://polygon-rpc.com"
$env:POLYGON_RPC_URLS = "https://polygon-rpc.com,https://rpc.ankr.com/polygon"
$env:POLYGON_WSS_URLS = "wss://polygon-bor-rpc.publicnode.com"
```

Optional Polymarket settings:

```powershell
$env:POLYMARKET_AUTO_SELECT_LATEST = "true"
# $env:POLYMARKET_SLUG = "btc-updown-15m-..."   # pin a specific market
```

#### Windows CMD (current terminal session)

```cmd
set POLYGON_RPC_URL=https://polygon-rpc.com
set POLYGON_RPC_URLS=https://polygon-rpc.com,https://rpc.ankr.com/polygon
set POLYGON_WSS_URLS=wss://polygon-bor-rpc.publicnode.com
```

Optional Polymarket settings:

```cmd
set POLYMARKET_AUTO_SELECT_LATEST=true
REM set POLYMARKET_SLUG=btc-updown-15m-...
```

Notes:
- These environment variables apply only to the current terminal window.
- If you want permanent env vars, set them via Windows System Environment Variables or use a `.env` loader of your choice.

## Configuration

This project reads configuration from environment variables.

You can set them in your shell, or create a `.env` file and load it using your preferred method.

### Polymarket

- `POLYMARKET_AUTO_SELECT_LATEST` (default: `true`)
  - When `true`, automatically picks the latest 15m market.
- `POLYMARKET_SERIES_ID` (default: `10192`)
- `POLYMARKET_SERIES_SLUG` (default: `btc-up-or-down-15m`)
- `POLYMARKET_SLUG` (optional)
  - If set, the assistant will target a specific market slug.
- `POLYMARKET_LIVE_WS_URL` (default: `wss://ws-live-data.polymarket.com`)

### Chainlink on Polygon (fallback)

- `CHAINLINK_BTC_USD_AGGREGATOR`
  - Default: `0xc907E116054Ad103354f2D350FD2514433D57F6f`

HTTP RPC:
- `POLYGON_RPC_URL` (default: `https://polygon-rpc.com`)
- `POLYGON_RPC_URLS` (optional, comma-separated)
  - Example: `https://polygon-rpc.com,https://rpc.ankr.com/polygon`

WSS RPC (optional but recommended for more real-time fallback):
- `POLYGON_WSS_URL` (optional)
- `POLYGON_WSS_URLS` (optional, comma-separated)

### Proxy support

The bot supports HTTP(S) proxies for both HTTP requests (fetch) and WebSocket connections.

Supported env vars (standard):

- `HTTPS_PROXY` / `https_proxy`
- `HTTP_PROXY` / `http_proxy`
- `ALL_PROXY` / `all_proxy`

Examples:

PowerShell:

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:8080"
# or
$env:ALL_PROXY = "socks5://127.0.0.1:1080"
```

CMD:

```cmd
set HTTPS_PROXY=http://127.0.0.1:8080
REM or
set ALL_PROXY=socks5://127.0.0.1:1080
```

#### Proxy with username + password (simple guide)

1) Take your proxy host and port (example: `1.2.3.4:8080`).

2) Add your login and password in the URL:

- HTTP/HTTPS proxy:
  - `http://USERNAME:PASSWORD@HOST:PORT`
- SOCKS5 proxy:
  - `socks5://USERNAME:PASSWORD@HOST:PORT`

3) Set it in the terminal and run the bot.

PowerShell:

```powershell
$env:HTTPS_PROXY = "http://USERNAME:PASSWORD@HOST:PORT"
npm start
```

CMD:

```cmd
set HTTPS_PROXY=http://USERNAME:PASSWORD@HOST:PORT
npm start
```

Important: if your password contains special characters like `@` or `:` you must URL-encode it.

Example:

- password: `p@ss:word`
- encoded: `p%40ss%3Aword`
- proxy URL: `http://user:p%40ss%3Aword@1.2.3.4:8080`

## Run

```bash
npm start
```

### Stop

Press `Ctrl + C` in the terminal.

### Update to latest version

```bash
git pull
npm install
npm start
```

## Notes / Troubleshooting

- If you see no Chainlink updates:
  - Polymarket WS might be temporarily unavailable. The bot falls back to Chainlink on-chain price via Polygon RPC.
  - Ensure at least one working Polygon RPC URL is configured.
- If the console looks like it “spams” lines:
  - The renderer uses `readline.cursorTo` + `clearScreenDown` for a stable, static screen, but some terminals may still behave differently.

## Multi-Strategy Champion-Challenger Framework

The bot includes a **shadow-only** champion-challenger system for testing strategy variants against the baseline without placing real orders.

### How It Works

- **v1_baseline (Champion):** The original `executionAwareScore` pipeline — log-normal fair value, adaptive vol, friction-adjusted mispricing, Kelly sizing. Zero logic changes.
- **v2_aggressive (Challenger):** Identical pipeline but with a lower friction threshold (2% vs 4%) and half-Kelly sizing (50% vs 25%). Tests whether capturing more marginal edges is net-positive.
- **v3_momentum_confirmed (Challenger):** Trades only when RSI slope, MACD histogram, and order book imbalance all confirm the fair-value edge direction. Stricter gamma protection (4 min cutoff), no lag-arb entries, quarter-Kelly capped at 1.5% bankroll.
- **v4_contrarian_reversion (Challenger):** Fades overpricing in STABLE regime only. When `marketUp − fairUp ≥ 6%`, buys DOWN; when `marketDown − fairDown ≥ 6%`, buys UP. Requires neutral order flow (imbalance 0.35–0.65) and friction-adjusted net edge ≥ 4%. No lag-arb, 1/8 Kelly capped at 1% bankroll.
- All strategies run on the **same market snapshot** each cycle, each maintaining **independent** shadow trades, bankroll, and audit logs.

### Enable Strategies

```powershell
# Enable all strategies for shadow testing
$env:STRATEGY_ENABLED = "v1_baseline,v2_aggressive,v3_momentum_confirmed,v4_contrarian_reversion"
$env:STRATEGY_ACTIVE = "v1_baseline"     # shown on main display
$env:SHADOW_MODE = "true"
npm start
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `STRATEGY_ENABLED` | `v1_baseline` | Comma-separated strategy IDs to enable |
| `STRATEGY_ACTIVE` | `v1_baseline` | Strategy shown on main terminal display |
| `STRATEGY_REPORT_INTERVAL` | `5` | Generate combined report every N cycles |
| `SHADOW_BANKROLL` | `1000` | Starting bankroll for each strategy (USD) |

### File Layout (per strategy)

```
logs/
├── shadow_trades.json           # legacy (backward compatible)
├── decision_audit.jsonl         # legacy (backward compatible)
├── shadow_trades_v1_baseline.json
├── shadow_summary_v1_baseline.json
├── decision_audit_v1_baseline.jsonl
├── shadow_trades_v2_aggressive.json
├── shadow_summary_v2_aggressive.json
├── decision_audit_v2_aggressive.jsonl
├── shadow_trades_v3_momentum_confirmed.json
├── shadow_summary_v3_momentum_confirmed.json
├── decision_audit_v3_momentum_confirmed.jsonl
├── shadow_trades_v4_contrarian_reversion.json
├── shadow_summary_v4_contrarian_reversion.json
├── decision_audit_v4_contrarian_reversion.jsonl
└── strategy_report.json         # combined leaderboard
```

### Live Monitor (with strategy support)

```powershell
# Monitor active strategy (auto-detected)
.\scripts\live_monitor.ps1

# Monitor a specific strategy
.\scripts\live_monitor.ps1 -StrategyId v2_aggressive
```

The monitor shows:
- Strategy ID and per-strategy cumulative PnL
- Open positions grouped by strategy
- Strategy leaderboard (PnL, ROI, max drawdown, Sharpe, win rate)

### Creating a Custom Challenger

1. Create `src/engines/strategies/v3_mychallenger.js`
2. Extend the `Strategy` class and implement `evaluate(snapshot)`
3. Register in `src/index.js` (add to `allStrategies` array)
4. Add to `STRATEGY_ENABLED` env var

```javascript
import { Strategy } from "../strategy_interface.js";

export class V3MyChallengerStrategy extends Strategy {
    constructor() {
        super({ id: "v3_mychallenger", name: "My Challenger", description: "..." });
    }
    evaluate(snapshot) {
        // Your scoring logic here — must return same shape as executionAwareScore()
    }
}
```

### Tests

```powershell
npm run test:strategies
```

Tests cover:
- No duplicate entry in same market per strategy
- Independent bankroll accounting across strategies
- Settlement correctness per strategy
- Strategy registry and interface contracts
- Migration-safe file naming

## Historical Multi-Strategy Backtest

Replay closed BTC 15m markets through all strategies with strict no-lookahead guarantees and independent bankroll tracking.

### Quick Start

```powershell
# Smoke test (5 markets, rolling last 14 days)
npm run backtest:quick

# Full backtest with custom range
npm run backtest:run -- --from 2025-09-01 --to 2025-09-15 --maxMarkets 50

# Custom strategies, seed, and bet cap
node scripts/backtest_multistrat.js --from 2025-09-01 --to 2025-09-15 --include v1_baseline,v3_momentum_confirmed --bankroll 500 --seed 123 --maxBetPct 5

# Bypass cached data (fresh API fetch)
node scripts/backtest_multistrat.js --maxMarkets 10 --refreshCache
```

### CLI Arguments

| Argument | Default | Description |
|---|---|---|
| `--from` | 14 days ago | Start date (YYYY-MM-DD) |
| `--to` | today | End date (YYYY-MM-DD) |
| `--maxMarkets` | 50 | Maximum markets to replay |
| `--seriesId` | 10192 | Polymarket series ID |
| `--include` | all 4 strategies | Comma-separated strategy IDs |
| `--bankroll` | 1000 | Initial bankroll per strategy ($) |
| `--seed` | 42 | RNG seed for reproducibility |
| `--maxBetPct` | disabled | Max bet as % of bankroll (e.g. `5` = 5%). Off by default: strategy sizing is honored directly. |
| `--refreshCache` | false | Bypass cache reads, force fresh API fetch |

### Output Files

Each run creates `logs/backtest/<run_id>/` with:

```
logs/backtest/2026-02-16T11-44-21_k85w/
├── run_config.json                      # CLI args and run metadata
├── report.json                          # Full metrics + data quality section
├── leaderboard.csv                      # Strategy comparison table
├── trades_v1_baseline.csv               # Per-trade log (with friction detail)
├── trades_v2_aggressive.csv
├── trades_v3_momentum_confirmed.csv
└── trades_v4_contrarian_reversion.csv
```

### Metrics Per Strategy

- Total PnL, ROI, Win Rate, Trade Count
- Max Drawdown (peak-to-trough)
- Sharpe-like ratio (annualized)
- Profit Factor (gross profit / gross loss)
- Avg PnL per trade, Total friction paid
- Regime breakdown (SPIKE vs STABLE)
- Time-left breakdown (EARLY / MID / LATE)

### Data Quality Levels

The backtest uses a probability proxy to approximate historical market prices. It also attempts to fetch historical CLOB price data when available.

| Level | Description |
|---|---|
| **exact** | Requires historical probabilities AND historical orderbooks. Currently rare/impossible as orderbooks are synthetic. |
| **hybrid** | Probabilities are historical (from CLOB), but orderbooks are synthetic (estimated friction). High directional confidence, but friction is modeled. |
| **approx** | Probabilities are modeled (proxy), orderbooks are synthetic. Use for directional estimates only. |

**Important:** The proxy model is **completely independent** of the strategy's own `fairValueProbability()` function. It uses a separate realized-vol + normal-CDF calculation to avoid circular scoring bias.

### Friction Model

Execution friction is computed per-trade from the **entered side's orderbook**:
- `executedFrictionPct` = half-spread / mid-price of the entered side
- `executedFrictionUsd` = frictionPct × betSize
- Stored per trade and used consistently in settlement PnL

This ensures v4 (contrarian reversion) gets correctly side-specific friction, not the default side's friction from `result.mispricing`.

### Backtest Tests

```powershell
npm run test:backtest
```

Tests cover (58+ assertions):
- No-lookahead invariant (candle data doesn't leak future)
- Independent bankroll per strategy
- Deterministic results with fixed `--seed`
- Settlement correctness against resolved outcome
- Max drawdown computation
- **No circular dependency** (proxy doesn't import strategy scoring)
- **Side-specific friction** (regression test for v4-like side mismatch)
- **maxBetPct off by default**, applied when set
- **Empty-cache refresh** path (no sticky-empty failures)

## Walk-Forward Multi-Strategy Evaluation

Evaluates strategy robustness using rolling chronological windows (folds). Each fold uses a specific training period (for diagnostics) followed by a non-overlapping test period (for performance scoring).

### Quick Start

```powershell
# Quick smoke run (rolling 7d train / 3d test, 5 markets/fold)
npm run walkforward:quick

# Full walk-forward analysis
npm run walkforward:run -- --from 2025-01-01 --to 2025-02-15 --trainDays 14 --testDays 7 --stepDays 7

# With carry-over bankroll across folds (default is reset per fold)
npm run walkforward:run -- --carryBankroll --bankroll 1000
```

### CLI Arguments

| Argument | Default | Description |
|---|---|---|
| `--from` | 30 days ago | Global start date (YYYY-MM-DD) |
| `--to` | today | Global end date (YYYY-MM-DD) |
| `--trainDays` | 14 | Days in training window (diagnostics only for now) |
| `--testDays` | 7 | Days in test window (official scoring) |
| `--stepDays` | 7 | Step to advance the fold start date |
| `--maxFolds` | null | Optional cap on the number of folds |
| `--carryBankroll` | false | Carry bankroll from fold I's end to fold I+1's start |
| `--maxMarketsPerFold` | 50 | Limit markets replayed per fold test window |
| `--include` / `--exclude` | null | Filter strategies by ID |

### Behavior & Guarantees

- **No Overlap Leakage:** The test window strictly follows the train window within each fold. Strategies are evaluated on the test window only.
- **Strategy Auto-Discovery:** Automatically loads all strategy classes in `src/engines/strategies/*.js`. No manual registration required.
- **Deterministic:** Replay seeds are calculated as `seed + foldIndex * 1000 + marketIndex`, ensuring reproducibility.
- **Skip Empty Folds:** Properly handles periods with low market density without crashing.

### Output Files

Each analysis creates `logs/walkforward/<run_id>/`:

- `run_config.json`: All CLI parameters used.
- `folds.csv`: Chronological list of folds, date ranges, and status.
- `fold_<n>_report.json`: Detailed per-fold replay metrics and market summaries.
- `fold_<n>_leaderboard.csv`: Comparison of strategies within a specific fold.
- `overall_strategy_summary.csv`: The key performance table across all folds.
- `overall_strategy_summary.json`: Strategy summary in JSON format.
- `champion_path.csv`: Tracks which strategy performed best in each chronological fold.

### Interpretation

- **Consistency Score:** Fraction of folds with positive ROI. High consistency (>70%) is often better than a high but volatile total ROI.
- **Sharpe Ratio (Fold-wise):** Mean Fold ROI / StdDev Fold ROI. Measures risk-adjusted stability across time periods.
- **Champion Path:** If the "best" strategy changes every fold, the system may lack a stable edge.

### Walk-Forward Tests

```powershell
npm run test:walkforward
```

## Safety

This is not financial advice. Use at your own risk.

created by @krajekis

