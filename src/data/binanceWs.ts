/**
 * Binance WebSocket trade stream.
 */
import WebSocket from "ws";
import { CONFIG } from "../config.js";
import { wsAgentForUrl } from "../net/proxy.js";

// ─── Utilities ───────────────────────────────────────────────────────

function toNumber(x: any): number | null {
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
}

function buildWsUrl(symbol?: string): string {
    const s = String(symbol || "").toLowerCase();
    return `wss://stream.binance.com:9443/ws/${s}@trade`;
}

export interface BinanceWsOptions {
    symbol?: string;
    onUpdate?: (data: { price: number; ts: number }) => void;
}

export interface TradeStreamController {
    getLast: () => { price: number | null; ts: number | null };
    close: () => void;
}

// ─── Trade Stream ────────────────────────────────────────────────────

/**
 * Start a Binance trade stream WebSocket.
 * @param options - Stream options
 * @returns Trade stream controller
 */
export function startBinanceTradeStream({ symbol = CONFIG.symbol, onUpdate }: BinanceWsOptions = {}): TradeStreamController {
    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectMs = 500;
    let lastPrice: number | null = null;
    let lastTs: number | null = null;

    const connect = () => {
        if (closed) return;

        const url = buildWsUrl(symbol);
        ws = new WebSocket(url, { agent: wsAgentForUrl(url) });

        ws.on("open", () => {
            reconnectMs = 500;
        });

        ws.on("message", (buf: Buffer) => {
            try {
                const msg = JSON.parse(buf.toString());
                const p = toNumber(msg.p);
                if (p === null) return;

                lastPrice = p;
                lastTs = Date.now();
                if (typeof onUpdate === "function") onUpdate({ price: lastPrice, ts: lastTs });
            }
            catch {
                return;
            }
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

        ws.on("close", scheduleReconnect);
        ws.on("error", scheduleReconnect);
    };

    connect();

    return {
        getLast() {
            return { price: lastPrice, ts: lastTs };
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
