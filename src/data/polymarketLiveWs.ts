/**
 * Polymarket Chainlink Price Stream WebSocket Client
 */
import WebSocket from "ws";
import { CONFIG } from "../config.js";
import { wsAgentForUrl } from "../net/proxy.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface PolymarketWsOptions {
    wsUrl?: string;
    symbolIncludes?: string;
    onUpdate?: (data: { price: number | null; updatedAt: number | null; source: string }) => void;
}

export interface PolymarketStreamController {
    getLast: () => { price: number | null; updatedAt: number | null; source: string };
    close: () => void;
}

// ─── Utilities ───────────────────────────────────────────────────────

function safeJsonParse(s: string): any {
    try {
        return JSON.parse(s);
    }
    catch {
        return null;
    }
}

function normalizePayload(payload: any): any {
    if (!payload) return null;
    if (typeof payload === "object") return payload;
    if (typeof payload === "string") return safeJsonParse(payload);
    return null;
}

function toFiniteNumber(x: any): number | null {
    const n = typeof x === "string" ? Number(x) : (typeof x === "number" ? x : NaN);
    return Number.isFinite(n) ? n : null;
}

// ─── Main Export ─────────────────────────────────────────────────────

/**
 * Start Polymarket Chainlink price WebSocket stream.
 * @param options - Configuration options
 * @returns Price stream controller
 */
export function startPolymarketChainlinkPriceStream({ wsUrl = CONFIG.polymarket.liveDataWsUrl, symbolIncludes = "btc", onUpdate }: PolymarketWsOptions = {}): PolymarketStreamController {
    if (!wsUrl) {
        return {
            getLast() {
                return { price: null, updatedAt: null, source: "polymarket_ws" };
            },
            close() { }
        };
    }

    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectMs = 500;
    let lastPrice: number | null = null;
    let lastUpdatedAt: number | null = null;

    const connect = () => {
        if (closed) return;

        ws = new WebSocket(wsUrl, {
            handshakeTimeout: 10_000,
            agent: wsAgentForUrl(wsUrl)
        });

        const scheduleReconnect = () => {
            if (closed) return;
            try {
                ws?.terminate();
            }
            catch {
                // ignore
            }
            ws = null;
            const wait = reconnectMs;
            reconnectMs = Math.min(10_000, Math.floor(reconnectMs * 1.5));
            setTimeout(connect, wait);
        };

        ws.on("open", () => {
            reconnectMs = 500;
            try {
                ws?.send(JSON.stringify({
                    action: "subscribe",
                    subscriptions: [{ topic: "crypto_prices_chainlink", type: "*", filters: "" }]
                }));
            }
            catch {
                scheduleReconnect();
            }
        });

        ws.on("message", (buf: any) => {
            // Decode message preserving original JS behavior parity
            let msg: string;

            if (typeof buf === "string") {
                msg = buf;
            }
            else if (Buffer.isBuffer(buf)) {
                msg = buf.toString();
            }
            else if (Array.isArray(buf)) {
                // Buffer[] - concatenate
                msg = Buffer.concat(buf as Buffer[]).toString();
            }
            else if (buf instanceof ArrayBuffer) {
                msg = Buffer.from(buf).toString();
            }
            else {
                // Fallback for any other type
                msg = String(buf ?? "");
            }

            if (!msg || !msg.trim()) return;

            const data = safeJsonParse(msg);
            if (!data || data.topic !== "crypto_prices_chainlink") return;

            const payload = normalizePayload(data.payload) || {};
            const symbol = String(payload.symbol || payload.pair || payload.ticker || "").toLowerCase();

            if (symbolIncludes && !symbol.includes(String(symbolIncludes).toLowerCase())) return;

            const price = toFiniteNumber(payload.value ?? payload.price ?? payload.current ?? payload.data);
            if (price === null) return;

            const updatedAtMs = toFiniteNumber(payload.updatedAt)
                ?? Math.floor(Number(payload.updatedAt || payload.timestamp || 0) * 1000);

            lastPrice = price;
            lastUpdatedAt = updatedAtMs || lastUpdatedAt; // Fixed: Use local var updatedAtMs, not undefined global updatedAt

            if (typeof onUpdate === "function") {
                onUpdate({ price: lastPrice, updatedAt: lastUpdatedAt, source: "polymarket_ws" });
            }
        });

        ws.on("close", scheduleReconnect);
        ws.on("error", scheduleReconnect);
    };

    connect();

    return {
        getLast() {
            return { price: lastPrice, updatedAt: lastUpdatedAt, source: "polymarket_ws" };
        },
        close() {
            closed = true;
            try {
                ws?.close();
            }
            catch {
                // ignore
            }
            ws = null;
        }
    };
}
