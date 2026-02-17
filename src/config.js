export const CONFIG = {
  symbol: "BTCUSDT",
  binanceBaseUrl: "https://api.binance.com",
  gammaBaseUrl: "https://gamma-api.polymarket.com",
  clobBaseUrl: "https://clob.polymarket.com",

  pollIntervalMs: 1_000,
  candleWindowMinutes: 15,

  vwapSlopeLookbackMinutes: 5,
  rsiPeriod: 14,
  rsiMaPeriod: 14,

  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,

  polymarket: {
    marketSlug: process.env.POLYMARKET_SLUG || "",
    seriesId: process.env.POLYMARKET_SERIES_ID || "10192",
    seriesSlug: process.env.POLYMARKET_SERIES_SLUG || "btc-up-or-down-15m",
    autoSelectLatest: (process.env.POLYMARKET_AUTO_SELECT_LATEST || "true").toLowerCase() === "true",
    liveDataWsUrl: process.env.POLYMARKET_LIVE_WS_URL || "wss://ws-live-data.polymarket.com",
    upOutcomeLabel: process.env.POLYMARKET_UP_LABEL || "Up",
    downOutcomeLabel: process.env.POLYMARKET_DOWN_LABEL || "Down"
  },

  chainlink: {
    polygonRpcUrls: (process.env.POLYGON_RPC_URLS || "").split(",").map((s) => s.trim()).filter(Boolean),
    polygonRpcUrl: process.env.POLYGON_RPC_URL || "https://polygon-rpc.com",
    polygonWssUrls: (process.env.POLYGON_WSS_URLS || "").split(",").map((s) => s.trim()).filter(Boolean),
    polygonWssUrl: process.env.POLYGON_WSS_URL || "",
    btcUsdAggregator: process.env.CHAINLINK_BTC_USD_AGGREGATOR || "0xc907E116054Ad103354f2D350FD2514433D57F6f"
  },

  // ─── Multi-Strategy Champion-Challenger Config ──────────────────────
  strategies: {
    // Comma-separated list of strategy IDs to enable for shadow testing
    enabled: (process.env.STRATEGY_ENABLED || "v1_baseline,v2_aggressive,v3_momentum_confirmed,v4_contrarian_reversion")
      .split(",").map((s) => s.trim()).filter(Boolean),
    // Which strategy to show on the main terminal display
    active: process.env.STRATEGY_ACTIVE || "v1_baseline",
    // Generate combined report every N settlement cycles (0 = every cycle)
    reportEveryN: (() => {
      const raw = process.env.STRATEGY_REPORT_INTERVAL;
      if (raw === undefined || raw === "") return 5;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return 5;
      return Math.floor(n);
    })()
  },

  // ─── Portfolio Meta-Controller ───────────────────────────────────────
  meta: {
    enabled: (process.env.META_ENABLE || "false").toLowerCase() === "true",
    maxNewEntriesPerMarket: Number(process.env.META_MAX_NEW_ENTRIES || 1),
    globalBetPctCap: Number(process.env.META_GLOBAL_BET_PCT_CAP || 0.03), // 3% cap
    heartbeatMaxMs: Number(process.env.META_HEARTBEAT_MAX_MS || 250),
    disagreementBlock: (process.env.META_DISAGREEMENT_BLOCK || "true").toLowerCase() === "true",
    consensusThreshold: Number(process.env.META_CONSENSUS_THRESHOLD || 0.6), // 60% agreement if mixed
    drawdownCooldown: {
      threshold: Number(process.env.META_DD_THRESHOLD || 0.15), // 15% DD triggers cooldown
      marketsToSkip: Number(process.env.META_DD_COOLDOWN || 5)
    }
  }
};
