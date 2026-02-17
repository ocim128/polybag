/**
 * Execution-Aware Statistical Scorer
 *
 * Replaces naive TA scoring with:
 *   1. Log-normal fair-value probability (options-math baseline)
 *   2. Adaptive volatility with regime-switch (5m spike / 30m stable)
 *   3. Lag-Arb stale-book detector (Binance vs Polymarket speed asymmetry)
 *   4. Friction-adjusted mispricing (slippage + gas subtracted before signal)
 *   5. Kelly Criterion position sizing (edge/odds, capped 2% bankroll)
 *   6. Toxic flow filter (spread blow-up + whale sweep detection)
 */

import { clamp } from "../utils.js";

// ─── Executed Friction (aligned with backtest replay_engine.js) ────────

/**
 * Compute execution friction for the actual entered side from the orderbook.
 * Aligned with backtest replay_engine.js computeExecutedFriction().
 * 
 * Friction = half-spread / mid-price (as a percentage of the bet).
 * This is side-specific: the UP side and DOWN side have different spreads.
 *
 * @param {string} side – "UP" or "DOWN"|null
 * @param {{ up: {bestBid,bestAsk,spread,bidLiquidity,askLiquidity}, down: {...} }} orderbook
 * @returns {{ frictionPct: number, frictionDetail: string }}
 */
function computeExecutedFriction(side, orderbook) {
  if (!side) return { frictionPct: 0.02, frictionDetail: "fallback_no_side" };
  
  const book = side === "UP" ? orderbook?.up : orderbook?.down;
  if (!book || !book.bestBid || !book.bestAsk) {
    return { frictionPct: 0.02, frictionDetail: "fallback_no_book" };
  }

  const mid = (book.bestBid + book.bestAsk) / 2;
  if (mid <= 0) {
    return { frictionPct: 0.02, frictionDetail: "fallback_zero_mid" };
  }

  // Half-spread as fraction of mid-price
  const halfSpread = (book.spread || 0) / 2;
  const spreadFriction = halfSpread / mid;

  // Additional impact estimate based on liquidity thinness
  const liquidity = Math.min(book.bidLiquidity || 100, book.askLiquidity || 100);
  const impactAdj = liquidity < 100 ? 0.005 : 0; // thin book penalty

  // Clamp between 0.5% and 10% to match backtest
  const frictionPct = Math.max(0.005, Math.min(0.10, spreadFriction + impactAdj));

  return {
    frictionPct: Math.round(frictionPct * 10000) / 10000,
    frictionDetail: `spread_${Math.round(spreadFriction * 10000) / 10000}_impact_${impactAdj}`
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────

/** Standard normal CDF (Abramowitz & Stegun approximation, max error ~1.5e-7) */
function normalCDF(x) {
  if (!Number.isFinite(x)) return 0.5;
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.2316419 * a);
  const d = 0.3989422804014327; // 1/sqrt(2*PI)
  const poly =
    t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - d * Math.exp(-0.5 * a * a) * poly;
  return sign === -1 ? 1 - cdf : cdf;
}

/** True Range for a single candle (high-low-prevClose) */
function trueRange(candle, prevClose) {
  const hl = candle.high - candle.low;
  if (prevClose === null || prevClose === undefined) return hl;
  return Math.max(hl, Math.abs(candle.high - prevClose), Math.abs(candle.low - prevClose));
}

// ─── 1. Adaptive Volatility (σ) ────────────────────────────────────────
//
// Regime-switch logic:
//   • Compute 24h ATR from the last 60 × 1m candles (~1h moving ATR proxy)
//   • If the last 3 candles each exceed the average ATR → SPIKE regime → σ from last 5 candles
//   • Otherwise → STABLE regime → σ from last 30 candles
//   • σ is annualised realized vol converted to per-minute for the time-remaining calc

const SPIKE_LOOKBACK = 5;
const STABLE_LOOKBACK = 30;
const ATR_BASELINE_LOOKBACK = 60;
const MINUTES_PER_YEAR = 525_600;

/**
 * @param {Array<{open,high,low,close,volume}>} candles1m  – 1-minute candles, newest last
 * @returns {{ sigma: number, regime: "SPIKE"|"STABLE", sigmaWindow: number }}
 */
export function adaptiveVolatility(candles1m) {
  if (!candles1m || candles1m.length < STABLE_LOOKBACK + 1) {
    return { sigma: 0, regime: "STABLE", sigmaWindow: 0 };
  }

  // --- compute TRs for every candle ---
  const trs = [];
  for (let i = 1; i < candles1m.length; i++) {
    trs.push(trueRange(candles1m[i], candles1m[i - 1].close));
  }

  // --- baseline ATR (last ATR_BASELINE_LOOKBACK candles) ---
  const baselineSlice = trs.slice(-ATR_BASELINE_LOOKBACK);
  const avgATR = baselineSlice.reduce((s, v) => s + v, 0) / (baselineSlice.length || 1);

  // --- regime detection: last 3 TRs vs avgATR ---
  const last3 = trs.slice(-3);
  const isSpiking = avgATR > 0 && last3.length === 3 && last3.every((tr) => tr > avgATR);
  const regime = isSpiking ? "SPIKE" : "STABLE";

  // --- pick σ window ---
  const window = isSpiking ? SPIKE_LOOKBACK : STABLE_LOOKBACK;
  const slice = candles1m.slice(-window);

  // --- realized vol = stdev of log-returns, then annualise ---
  const logReturns = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1].close > 0 && slice[i].close > 0) {
      logReturns.push(Math.log(slice[i].close / slice[i - 1].close));
    }
  }
  if (logReturns.length === 0) return { sigma: 0, regime, sigmaWindow: window };

  const mean = logReturns.reduce((s, v) => s + v, 0) / logReturns.length;
  const variance = logReturns.reduce((s, v) => s + (v - mean) ** 2, 0) / logReturns.length;
  const sigmaPerMinute = Math.sqrt(variance); // stdev of 1-min log return
  const sigmaAnnualised = sigmaPerMinute * Math.sqrt(MINUTES_PER_YEAR);

  return { sigma: sigmaAnnualised, regime, sigmaWindow: window };
}

// ─── 2. Fair-Value Probability (log-normal model) ───────────────────────
//
// P(S_T > K) = Φ(d2)  where d2 = (ln(S/K) + (−½σ²)t) / (σ√t)
//   (drift-free assumption — no expected return over 15 min)

/**
 * @param {number} currentPrice  – real-time BTC price (Binance WS)
 * @param {number} strikePrice   – Polymarket "price to beat"
 * @param {number} sigmaAnnual   – annualised realised vol
 * @param {number} minutesLeft   – time to settlement
 * @returns {{ fairUp: number, fairDown: number }}
 */
export function fairValueProbability(currentPrice, strikePrice, sigmaAnnual, minutesLeft) {
  if (
    !Number.isFinite(currentPrice) || currentPrice <= 0 ||
    !Number.isFinite(strikePrice) || strikePrice <= 0 ||
    !Number.isFinite(sigmaAnnual) || sigmaAnnual <= 0 ||
    !Number.isFinite(minutesLeft) || minutesLeft <= 0
  ) {
    return { fairUp: 0.5, fairDown: 0.5 };
  }

  const t = minutesLeft / MINUTES_PER_YEAR; // time in years
  const sqrtT = Math.sqrt(t);
  const d2 = (Math.log(currentPrice / strikePrice) - 0.5 * sigmaAnnual ** 2 * t) / (sigmaAnnual * sqrtT);

  const fairUp = clamp(normalCDF(d2), 0.01, 0.99);
  return { fairUp, fairDown: 1 - fairUp };
}

// ─── 3. Friction-Adjusted Mispricing ────────────────────────────────────
//
// raw_edge = |fair_value − market_odds|
// friction = slippage_estimate + gas_cost_as_pct
// net_edge = raw_edge − friction
// If net_edge < FRICTION_THRESHOLD (2.5%) → NO_TRADE

const FRICTION_THRESHOLD = 0.04; // 4% — raised from 2.5% after backtest showed 60% WR but negative PnL
const ESTIMATED_GAS_COST_USD = 0.01; // Polygon L2 gas ≈ fraction of a cent

/**
 * @param {number} fairUp       – model probability of UP
 * @param {number} marketUp     – Polymarket implied UP probability
 * @param {number} marketDown   – Polymarket implied DOWN probability
 * @param {{ up: {bestBid,bestAsk,spread,bidLiquidity,askLiquidity}, down: {bestBid,bestAsk,spread,bidLiquidity,askLiquidity} }} orderbook
 * @param {number} betSizeUsd   – intended bet size in USD
 * @returns {{ side: "UP"|"DOWN"|null, rawEdge: number, netEdge: number, slippage: number, friction: number, tradeable: boolean }}
 */
export function frictionAdjustedMispricing(fairUp, marketUp, marketDown, orderbook, betSizeUsd = 10) {
  const fairDown = 1 - fairUp;

  if (marketUp === null || marketDown === null) {
    return { side: null, rawEdge: 0, netEdge: 0, slippage: 0, friction: 0, tradeable: false };
  }

  const mktSum = marketUp + marketDown;
  const mktUp = mktSum > 0 ? marketUp / mktSum : 0.5;
  const mktDown = mktSum > 0 ? marketDown / mktSum : 0.5;

  const edgeUp = fairUp - mktUp;
  const edgeDown = fairDown - mktDown;

  const bestSide = edgeUp > edgeDown ? "UP" : "DOWN";
  const rawEdge = bestSide === "UP" ? edgeUp : edgeDown;

  // --- Slippage estimate based on available liquidity ---
  const book = bestSide === "UP" ? orderbook?.up : orderbook?.down;
  const askLiq = book?.askLiquidity ?? 0;
  // Slippage model: if our bet is X% of available ask liquidity, assume X% price impact
  const slippage = askLiq > 0 ? clamp(betSizeUsd / (askLiq * 100), 0, 0.15) : 0.05; // default 5% if unknown

  // --- Gas cost as % of bet ---
  const gasPct = betSizeUsd > 0 ? ESTIMATED_GAS_COST_USD / betSizeUsd : 0;

  const friction = slippage + gasPct;
  const netEdge = rawEdge - friction;
  const tradeable = netEdge >= FRICTION_THRESHOLD;

  return { side: bestSide, rawEdge, netEdge, slippage, friction, tradeable };
}

// ─── 4. Lag-Arb Stale Book Detector (Granular 1s Sliding Window) ───────
//
// Scans a 30-second history of Binance ticks using 1-second buckets.
// For each bucket boundary, checks if price moved > 0.1% from that point
// to now, while the Polymarket book moved < 0.02%.
// Reports the earliest (fastest) detection point + latency in ms.

const LAG_PRICE_MOVE_PCT = 0.001;    // 0.1%
const LAG_BOOK_STALE_PCT = 0.0002;   // 0.02%
const LAG_SCAN_WINDOW_MS = 30_000;   // scan last 30 seconds
const LAG_BUCKET_MS = 1_000;         // 1-second buckets

/**
 * @param {Array<{price:number, ts:number}>} binanceTicks  – recent Binance price ticks (newest last, should cover ~30s)
 * @param {{ prevMidPrice: number|null, currentMidPrice: number|null, lastUpdateTs: number|null }} polyBookState
 * @returns {{ isStale: boolean, binanceMovePct: number, bookMovePct: number, direction: "UP"|"DOWN"|null, detectedAtBucketMs: number|null, latencyMs: number|null }}
 */
export function detectStaleBook(binanceTicks, polyBookState) {
  const result = { isStale: false, binanceMovePct: 0, bookMovePct: 0, direction: null, detectedAtBucketMs: null, latencyMs: null };

  if (!binanceTicks || binanceTicks.length < 2) return result;

  const now = Date.now();
  const latest = binanceTicks[binanceTicks.length - 1];
  if (!latest || latest.price <= 0) return result;

  // --- Check polymarket book staleness ---
  const { prevMidPrice, currentMidPrice } = polyBookState ?? {};
  let bookMovePct = 0;
  if (prevMidPrice != null && currentMidPrice != null && prevMidPrice > 0) {
    bookMovePct = Math.abs((currentMidPrice - prevMidPrice) / prevMidPrice);
  }
  result.bookMovePct = bookMovePct;

  // --- Sliding 1-second buckets: find the FASTEST detection point ---
  // Walk backwards from 1s ago to 30s ago in 1s steps.
  // For each bucket, find the closest tick and measure the move to now.
  let bestBucket = null;
  let bestMovePct = 0;
  let bestDirection = null;

  const bucketCount = Math.floor(LAG_SCAN_WINDOW_MS / LAG_BUCKET_MS);

  for (let b = 1; b <= bucketCount; b++) {
    const bucketEdgeMs = now - b * LAG_BUCKET_MS;
    const bucketStartMs = bucketEdgeMs - LAG_BUCKET_MS;

    // Find the closest tick within this 1s bucket
    let closestTick = null;
    let closestDist = Infinity;
    for (let i = binanceTicks.length - 1; i >= 0; i--) {
      const t = binanceTicks[i];
      if (t.ts < bucketStartMs) break; // ticks are sorted, no point going further
      if (t.ts >= bucketStartMs && t.ts < bucketEdgeMs) {
        const dist = Math.abs(t.ts - bucketEdgeMs);
        if (dist < closestDist) {
          closestDist = dist;
          closestTick = t;
        }
      }
    }

    if (!closestTick || closestTick.price <= 0) continue;

    const movePct = Math.abs((latest.price - closestTick.price) / closestTick.price);

    if (movePct >= LAG_PRICE_MOVE_PCT && movePct > bestMovePct) {
      bestMovePct = movePct;
      bestBucket = b;
      bestDirection = latest.price > closestTick.price ? "UP" : "DOWN";
    }
  }

  if (bestBucket !== null && bestMovePct >= LAG_PRICE_MOVE_PCT && bookMovePct < LAG_BOOK_STALE_PCT) {
    result.isStale = true;
    result.binanceMovePct = bestMovePct;
    result.direction = bestDirection;
    result.detectedAtBucketMs = bestBucket * LAG_BUCKET_MS;
    result.latencyMs = bestBucket * LAG_BUCKET_MS; // how far back the move started
  } else {
    result.binanceMovePct = bestMovePct;
  }

  return result;
}

// ─── 5. Kelly Criterion Position Sizing ─────────────────────────────────
//
// Kelly fraction f* = (b·p − q) / b
//   where p = win probability, q = 1−p, b = net odds (payout / stake)
// Binary market: buy at price c, payout = $1 → b = (1 − c) / c
// Capped at MAX_KELLY_FRACTION (2% of bankroll) for ruin prevention.

const MAX_KELLY_FRACTION = 0.02; // 2% max per market

/**
 * @param {number} modelProb    – our estimated probability of winning
 * @param {number} marketPrice  – price we'd pay on Polymarket (0..1)
 * @param {number} bankroll     – total available capital in USD
 * @returns {{ kellyFraction: number, betSize: number, ev: number }}
 */
export function kellySize(modelProb, marketPrice, bankroll) {
  if (
    !Number.isFinite(modelProb) || modelProb <= 0 || modelProb >= 1 ||
    !Number.isFinite(marketPrice) || marketPrice <= 0 || marketPrice >= 1 ||
    !Number.isFinite(bankroll) || bankroll <= 0
  ) {
    return { kellyFraction: 0, betSize: 0, ev: 0 };
  }

  const b = (1 - marketPrice) / marketPrice; // net odds
  const p = modelProb;
  const q = 1 - p;

  const rawKelly = (b * p - q) / b;

  // Negative Kelly = no edge, don't bet
  if (rawKelly <= 0) return { kellyFraction: 0, betSize: 0, ev: 0 };

  // Quarter-Kelly for binary markets with high friction — survival > aggression
  const quarterKelly = rawKelly * 0.25;
  const kellyFraction = clamp(quarterKelly, 0, MAX_KELLY_FRACTION);
  const betSize = Math.floor(bankroll * kellyFraction * 100) / 100; // round down to cents

  // Expected value per dollar bet
  const ev = p * (1 - marketPrice) - q * marketPrice;

  return { kellyFraction, betSize, ev };
}

// ─── 6. Toxic Flow Filter ──────────────────────────────────────────────
//
// Pause conditions:
//   • Spread widens > 300% vs baseline → market maker retreat → danger
//   • Whale sweep: single-side liquidity drops > 60% in one poll cycle → someone eating the book

const SPREAD_BLOWUP_MULTIPLIER = 3.0; // 300%
const LIQUIDITY_DRAIN_PCT = 0.6;       // 60% drop

/**
 * @param {{ spread: number|null, bidLiquidity: number|null, askLiquidity: number|null }} currentBook
 * @param {{ spread: number|null, bidLiquidity: number|null, askLiquidity: number|null }} prevBook
 * @returns {{ toxic: boolean, reason: string|null }}
 */
export function detectToxicFlow(currentBook, prevBook) {
  if (!currentBook || !prevBook) return { toxic: false, reason: null };

  // --- Spread blow-up ---
  const curSpread = currentBook.spread;
  const prevSpread = prevBook.spread;
  if (
    curSpread != null && prevSpread != null &&
    prevSpread > 0 && curSpread > prevSpread * SPREAD_BLOWUP_MULTIPLIER
  ) {
    return { toxic: true, reason: `spread_blowup_${(curSpread / prevSpread * 100).toFixed(0)}pct` };
  }

  // --- Whale sweep detection (bid side drained) ---
  const curBidLiq = currentBook.bidLiquidity;
  const prevBidLiq = prevBook.bidLiquidity;
  if (
    curBidLiq != null && prevBidLiq != null &&
    prevBidLiq > 0 && curBidLiq < prevBidLiq * (1 - LIQUIDITY_DRAIN_PCT)
  ) {
    return { toxic: true, reason: "whale_sweep_bid" };
  }

  // --- Whale sweep detection (ask side drained) ---
  const curAskLiq = currentBook.askLiquidity;
  const prevAskLiq = prevBook.askLiquidity;
  if (
    curAskLiq != null && prevAskLiq != null &&
    prevAskLiq > 0 && curAskLiq < prevAskLiq * (1 - LIQUIDITY_DRAIN_PCT)
  ) {
    return { toxic: true, reason: "whale_sweep_ask" };
  }

  return { toxic: false, reason: null };
}

// ─── 7. Polymarket Order Book Imbalance ───────────────────────────────
//
// Computes the ratio of total $ volume on the Bid vs Ask side
// within 1% of the current mid-price for each outcome (UP/DOWN).
// A heavy bid = buying pressure; heavy ask = selling pressure.
// Ratio > 1 = more buyers; < 1 = more sellers.

const IMBALANCE_DEPTH_PCT = 0.01; // 1% from mid-price

/**
 * @param {{ bestBid: number|null, bestAsk: number|null, spread: number|null, bidLiquidity: number|null, askLiquidity: number|null }} bookUp
 * @param {{ bestBid: number|null, bestAsk: number|null, spread: number|null, bidLiquidity: number|null, askLiquidity: number|null }} bookDown
 * @returns {{ upImbalance: number|null, downImbalance: number|null, combinedImbalance: number|null, signal: "BUY_PRESSURE"|"SELL_PRESSURE"|"NEUTRAL" }}
 */
export function computeBookImbalance(bookUp, bookDown) {
  const result = { upImbalance: null, downImbalance: null, combinedImbalance: null, signal: "NEUTRAL" };

  // UP outcome book imbalance
  if (bookUp?.bidLiquidity != null && bookUp?.askLiquidity != null && bookUp.askLiquidity > 0) {
    result.upImbalance = bookUp.bidLiquidity / bookUp.askLiquidity;
  }

  // DOWN outcome book imbalance
  if (bookDown?.bidLiquidity != null && bookDown?.askLiquidity != null && bookDown.askLiquidity > 0) {
    result.downImbalance = bookDown.bidLiquidity / bookDown.askLiquidity;
  }

  // Combined imbalance: (UP bids + DOWN asks) vs (UP asks + DOWN bids)
  // Intuition: people buying UP and selling DOWN = bullish
  //            people selling UP and buying DOWN = bearish
  const bullishFlow = (bookUp?.bidLiquidity ?? 0) + (bookDown?.askLiquidity ?? 0);
  const bearishFlow = (bookUp?.askLiquidity ?? 0) + (bookDown?.bidLiquidity ?? 0);

  if (bullishFlow + bearishFlow > 0) {
    result.combinedImbalance = bullishFlow / (bullishFlow + bearishFlow); // 0..1, >0.5 = bullish
  }

  // Signal classification
  if (result.combinedImbalance !== null) {
    if (result.combinedImbalance > 0.6) result.signal = "BUY_PRESSURE";
    else if (result.combinedImbalance < 0.4) result.signal = "SELL_PRESSURE";
  }

  return result;
}

// ─── 8. Master Scorer (orchestrator) ───────────────────────────────────
//
// Combines all modules into a single verdict.

/**
 * @param {object} inputs
 * @param {number} inputs.currentPrice       – real-time BTC from Binance WS
 * @param {number} inputs.strikePrice        – Polymarket "price to beat"
 * @param {number} inputs.minutesLeft        – time to settlement
 * @param {Array}  inputs.candles1m          – 1-minute candles
 * @param {number} inputs.marketUp           – Polymarket UP price (0..1)
 * @param {number} inputs.marketDown         – Polymarket DOWN price (0..1)
 * @param {object} inputs.orderbook          – { up: {bestBid,bestAsk,spread,bidLiquidity,askLiquidity}, down: {...} }
 * @param {object} inputs.prevOrderbook      – previous cycle's orderbook (for toxic flow)
 * @param {Array}  inputs.binanceTicks       – recent [{price,ts}] for lag detection
 * @param {object} inputs.polyBookState      – {prevMidPrice, currentMidPrice, lastUpdateTs}
 * @param {number} inputs.bankroll           – total capital USD
 * @returns {object} full scoring verdict
 */
export function executionAwareScore(inputs) {
  const {
    currentPrice, strikePrice, minutesLeft,
    candles1m,
    marketUp, marketDown,
    orderbook, prevOrderbook,
    binanceTicks, polyBookState,
    bankroll = 1000
  } = inputs;

  // --- Step 1: Adaptive volatility ---
  const vol = adaptiveVolatility(candles1m);

  // --- Step 2: Fair-value probability ---
  const fair = fairValueProbability(currentPrice, strikePrice, vol.sigma, minutesLeft);

  // --- Step 3: Friction-adjusted mispricing ---
  const mispricing = frictionAdjustedMispricing(fair.fairUp, marketUp, marketDown, orderbook);
  
  // --- Step 3b: Executed friction (aligned with backtest) ---
  // Compute side-specific executed friction from orderbook for tradeability gating
  const executedFriction = computeExecutedFriction(mispricing.side, orderbook);
  mispricing.executedFrictionPct = executedFriction.frictionPct;
  mispricing.executedFrictionDetail = executedFriction.frictionDetail;
  // Will compute executedFrictionLoss after sizing is known (see below)

  // --- Step 4: Lag-Arb detection ---
  const lagArb = detectStaleBook(binanceTicks, polyBookState);

  // --- Step 5: Toxic flow check ---
  const upToxic = detectToxicFlow(orderbook?.up, prevOrderbook?.up);
  const downToxic = detectToxicFlow(orderbook?.down, prevOrderbook?.down);
  const isToxic = upToxic.toxic || downToxic.toxic;
  const toxicReason = upToxic.reason || downToxic.reason;

  // --- Step 6: Position sizing ---
  const tradeSide = mispricing.side;
  const modelProb = tradeSide === "UP" ? fair.fairUp : fair.fairDown;
  const sidePrice = tradeSide === "UP" ? marketUp : marketDown;
  const sizing = kellySize(modelProb, sidePrice, bankroll);
  
  // Compute executed friction loss now that we have sizing
  mispricing.executedFrictionLoss = executedFriction.frictionPct * (sizing?.betSize || 0);

  // --- Step 6a: Order book imbalance ---
  const bookImbalance = computeBookImbalance(orderbook?.up, orderbook?.down);

  // --- Step 6b: Insider vs Math divergence flag ---
  // Divergent = Binance math says one thing, Polymarket flow says opposite
  const DIVERGENCE_FAIR_THRESHOLD = 0.60;   // >60% model confidence
  const DIVERGENCE_FLOW_THRESHOLD_LOW = 0.30;  // <30% combined imbalance = heavy bearish flow
  const DIVERGENCE_FLOW_THRESHOLD_HIGH = 0.70; // >70% = heavy bullish flow
  let isDivergent = false;
  let divergenceMathSays = null;
  let divergenceFlowSays = null;
  const ci = bookImbalance.combinedImbalance;

  if (fair.fairUp > DIVERGENCE_FAIR_THRESHOLD && ci !== null && ci < DIVERGENCE_FLOW_THRESHOLD_LOW) {
    // Math says UP (>60%) but Polymarket flow says DOWN (<30%)
    isDivergent = true;
    divergenceMathSays = "UP";
    divergenceFlowSays = "DOWN";
  } else if (fair.fairUp < (1 - DIVERGENCE_FAIR_THRESHOLD) && ci !== null && ci > DIVERGENCE_FLOW_THRESHOLD_HIGH) {
    // Math says DOWN (fairUp < 40%) but Polymarket flow says UP (>70%)
    isDivergent = true;
    divergenceMathSays = "DOWN";
    divergenceFlowSays = "UP";
  }

  // --- Step 6c: Gamma-Zone awareness ---
  // In the final 3 minutes, binary option gamma explodes — spreads widen,
  // toxic flow increases. Double the friction estimate to survive.
  const GAMMA_ZONE_MINUTES = 3;
  const highGammaRisk = minutesLeft <= GAMMA_ZONE_MINUTES && minutesLeft > 0.5;
  let adjustedFriction = mispricing.friction;
  let adjustedNetEdge = mispricing.netEdge;
  let adjustedTradeable = mispricing.tradeable;

  if (highGammaRisk) {
    adjustedFriction = mispricing.friction * 2;
    adjustedNetEdge = mispricing.rawEdge - adjustedFriction;
    adjustedTradeable = adjustedNetEdge >= FRICTION_THRESHOLD;
  }

  // --- Step 6d: Strike-Zone coin-flip filter ---
  // If price is within 0.01% of strike in the last 5 minutes, it's a coin flip
  // with maximum toxic flow risk — skip it
  const STRIKE_ZONE_PCT = 0.0001; // 0.01%
  const STRIKE_ZONE_MINUTES = 5;
  const distToStrike = currentPrice > 0 && strikePrice > 0
    ? Math.abs(currentPrice - strikePrice) / strikePrice
    : Infinity;
  const inStrikeZone = distToStrike < STRIKE_ZONE_PCT && minutesLeft <= STRIKE_ZONE_MINUTES;

  // --- Step 7: Final verdict ---
  let action = "NO_TRADE";
  let reason = "";

  if (isToxic) {
    action = "PAUSE";
    reason = `toxic_flow:${toxicReason}`;
  } else if (minutesLeft < 0.5) {
    action = "NO_TRADE";
    reason = "too_close_to_settlement";
  } else if (inStrikeZone) {
    action = "NO_TRADE";
    reason = `strike_zone_coinflip_${(distToStrike * 100).toFixed(4)}pct_at_${minutesLeft.toFixed(1)}m`;
  } else if (!adjustedTradeable && !lagArb.isStale) {
    action = "NO_TRADE";
    reason = highGammaRisk
      ? `gamma_zone_adj_edge_${(adjustedNetEdge * 100).toFixed(1)}pct_below_threshold`
      : `net_edge_${(mispricing.netEdge * 100).toFixed(1)}pct_below_threshold`;
  } else if (lagArb.isStale) {
    // Lag-arb overrides normal threshold — the book is stale, act fast
    action = "LAG_ARB_ENTRY";
    reason = `stale_book:binance_${(lagArb.binanceMovePct * 100).toFixed(2)}pct_vs_poly_${(lagArb.bookMovePct * 100).toFixed(3)}pct`;
  } else if (sizing.betSize <= 0) {
    action = "NO_TRADE";
    reason = "kelly_says_no_edge";
  } else {
    action = "ENTER";
    reason = `net_edge_${(mispricing.netEdge * 100).toFixed(1)}pct`;
  }

  return {
    action,
    side: tradeSide,
    reason,

    // Model outputs
    volatility: vol,
    fairValue: fair,
    mispricing,

    // Speed edge
    lagArb,

    // Strike zone
    strikeZone: { inStrikeZone, distToStrikePct: distToStrike },

    // Order book imbalance
    bookImbalance,

    // Insider vs Math divergence
    divergence: { isDivergent, mathSays: divergenceMathSays, flowSays: divergenceFlowSays },

    // Gamma zone
    gammaZone: { highGammaRisk, adjustedFriction, adjustedNetEdge, adjustedTradeable },

    // Safety
    toxic: { isToxic, upToxic, downToxic },

    // Sizing
    sizing,

    // Executed friction (aligned with backtest)
    executedFriction,

    // Meta
    inputs: {
      currentPrice, strikePrice, minutesLeft,
      marketUp, marketDown,
      volRegime: vol.regime,
      sigma: vol.sigma,
      orderbook
    }
  };
}
