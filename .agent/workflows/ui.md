---
description: How to start and use the PolyAssistant Web UI
---

# PolyAssistant Web UI

This workflow describes how to start the local web interface for running backtests and walk-forward analysis.

## Prerequisites
- Node.js installed
- Dependencies installed (`npm install` in root and `ui` folder)

## Starting the UI

You can start both the backend server and frontend client with a single command:

```powershell
npm run ui:dev
```

This will:
1. Start the Express backend at `http://localhost:3000`
2. Start the Vite/React frontend at `http://localhost:3001`

## Features

### 1. Dashboard
- View active jobs
- See recent run history

### 2. Backtest
- Configure parameters like date range, max markets, bankroll, and RNG seed.
- Stream live logs from the backtest engine.
- Automatic result generation.

### 3. Walk-Forward
- Configure training, testing, and stepping windows.
- Monitor fold-by-fold execution.
- View final aggregated performance results.

### 4. History & Reports
- Browse all previous runs stored in `logs/`.
- View performance charts (PnL, ROI).
- Inspect strategy benchmarks and champion paths.

## Script Integration
The UI invokes the same CLI scripts you use manually:
- `scripts/backtest_multistrat.js`
- `scripts/walk_forward_multistrat.js`

All logs and outputs are saved to the standard `logs/` directory.
