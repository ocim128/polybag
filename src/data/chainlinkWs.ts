/**
 * Chainlink WebSocket price stream.
 */
import WebSocket from "ws";
import { ethers } from "ethers";
import { CONFIG } from "../config.js";
import { wsAgentForUrl } from "../net/proxy.js";

// ─── Constants ───────────────────────────────────────────────────────

const ANSWER_UPDATED_TOPIC0 = ethers.id("AnswerUpdated(int256,uint256,uint256)");

// ─── Interfaces ──────────────────────────────────────────────────────

export interface ChainlinkWsOptions {
    aggregator?: string;
    decimals?: number;
    onUpdate?: (data: { price: number | null; updatedAt: number | null; source: string }) => void;
}

export interface PriceStreamController {
    getLast: () => { price: number | null; updatedAt: number | null; source: string };
    close: () => void;
}

// ─── Utilities ───────────────────────────────────────────────────────

function getWssCandidates(): string[] {
    const fromList = Array.isArray(CONFIG.chainlink.polygonWssUrls) ? CONFIG.chainlink.polygonWssUrls : [];
    const single = CONFIG.chainlink.polygonWssUrl ? [CONFIG.chainlink.polygonWssUrl] : [];

    // Fallback spread safety
    const all = [...fromList, ...single].map((s: any) => String(s).trim()).filter(Boolean);
    return Array.from(new Set(all));
}

function hexToSignedBigInt(hex: string): bigint {
    const x = ethers.toBigInt(hex);
    const TWO_255 = 1n << 255n;
    const TWO_256 = 1n << 256n;
    return x >= TWO_255 ? x - TWO_256 : x;
}

function toNumber(x: any): number | null {
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
}

function computePrice(answer: bigint | number, decimals: number): number | null {
    const raw = toNumber(answer);
    if (raw === null) return null;
    return raw / Math.pow(10, decimals);
}

// ─── WebSocket Stream ────────────────────────────────────────────────

/**
 * Start a Chainlink price stream via WebSocket.
 * @param options - Stream options
 * @returns Stream controller
 */
export function startChainlinkPriceStream({ aggregator: aggregatorArg, decimals: decimalsArg = 8, onUpdate }: ChainlinkWsOptions = {}): PriceStreamController {
    const aggregator = aggregatorArg ?? CONFIG.chainlink.btcUsdAggregator;
    const decimals = decimalsArg;
    const wssUrls = getWssCandidates();

    if (!aggregator || wssUrls.length === 0) {
        return {
            getLast() {
                return { price: null, updatedAt: null, source: "chainlink_ws" };
            },
            close() { }
        };
    }

    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectMs = 500;
    let urlIndex = 0;
    let lastPrice: number | null = null;
    let lastUpdatedAt: number | null = null;
    let nextId = 1;
    let subId: string | null = null;

    const connect = () => {
        if (closed) return;

        const url = wssUrls[urlIndex % wssUrls.length];
        urlIndex += 1;

        ws = new WebSocket(url, { agent: wsAgentForUrl(url) });

        const send = (obj: any) => {
            try {
                ws?.send(JSON.stringify(obj));
            }
            catch {
                // ignore
            }
        };

        const scheduleReconnect = () => {
            if (closed) return;
            try {
                ws?.terminate();
            }
            catch {
                // ignore
            }
            ws = null;
            subId = null;
            const wait = reconnectMs;
            reconnectMs = Math.min(10_000, Math.floor(reconnectMs * 1.5));
            setTimeout(connect, wait);
        };

        ws.on("open", () => {
            reconnectMs = 500;
            const id = nextId++;
            send({
                jsonrpc: "2.0",
                id,
                method: "eth_subscribe",
                params: [
                    "logs",
                    {
                        address: aggregator,
                        topics: [ANSWER_UPDATED_TOPIC0]
                    }
                ]
            });
        });

        ws.on("message", (buf: Buffer) => {
            let msg: any;
            try {
                msg = JSON.parse(buf.toString());
            }
            catch {
                return;
            }

            if (msg.id && msg.result && typeof msg.result === "string" && !subId) {
                subId = msg.result;
                return;
            }

            if (msg.method !== "eth_subscription") return;

            const params = msg.params;
            if (!params || !params.result) return;

            const log = params.result;
            const topics = Array.isArray(log.topics) ? log.topics : [];
            if (topics.length < 2) return;

            try {
                const answer = hexToSignedBigInt(topics[1]);
                const price = computePrice(answer, decimals);

                const updatedAtHex = typeof log.data === "string" ? log.data : null;
                // Safe updated at parsing
                const updatedAtBigInt = updatedAtHex ? ethers.toBigInt(updatedAtHex) : null;
                const updatedAt = updatedAtBigInt !== null ? toNumber(updatedAtBigInt) : null;

                lastPrice = Number.isFinite(price) ? price : lastPrice;
                lastUpdatedAt = updatedAt ? updatedAt * 1000 : lastUpdatedAt;

                if (typeof onUpdate === "function") {
                    onUpdate({ price: lastPrice, updatedAt: lastUpdatedAt, source: "chainlink_ws" });
                }
            }
            catch {
                return;
            }
        });

        ws.on("close", scheduleReconnect);
        ws.on("error", scheduleReconnect);
    };

    connect();

    return {
        getLast() {
            return { price: lastPrice, updatedAt: lastUpdatedAt, source: "chainlink_ws" };
        },
        close() {
            closed = true;
            try {
                if (ws && subId) {
                    ws.send(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "eth_unsubscribe", params: [subId] }));
                }
            }
            catch {
                // ignore
            }
            try {
                ws?.close();
            }
            catch {
                // ignore
            }
            ws = null;
            subId = null;
        }
    };
}
