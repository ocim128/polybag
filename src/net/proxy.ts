/**
 * Proxy configuration utilities for HTTP/WebSocket connections.
 */
import { ProxyAgent, setGlobalDispatcher } from "undici";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";

// ─── Environment Reading ─────────────────────────────────────────────

/**
 * Read environment variable with trimming.
 * @param name - Environment variable name
 * @returns Trimmed value or empty string
 */
function readEnv(name: string): string {
    const v = process.env[name];
    if (!v) return "";
    return v.trim();
}

// ─── Proxy URL Resolution ────────────────────────────────────────────

/**
 * Get appropriate proxy URL for target URL.
 * Checks HTTPS_PROXY/HTTP_PROXY/ALL_PROXY environment variables.
 * @param targetUrl - Target URL to determine proxy for
 * @returns Proxy URL or empty string
 */
export function getProxyUrlFor(targetUrl: string | undefined): string {
    const u = String(targetUrl || "");
    const isHttps = u.startsWith("https://") || u.startsWith("wss://");
    const isHttp = u.startsWith("http://") || u.startsWith("ws://");

    const all = readEnv("ALL_PROXY") || readEnv("all_proxy");
    const https = readEnv("HTTPS_PROXY") || readEnv("https_proxy");
    const http = readEnv("HTTP_PROXY") || readEnv("http_proxy");

    if (isHttps)
        return https || all || "";
    if (isHttp)
        return http || all || "";

    return all || https || http || "";
}

// ─── Global Proxy Setup ──────────────────────────────────────────────

/**
 * Apply global proxy from environment variables.
 * @returns true if proxy was applied, false otherwise
 */
export function applyGlobalProxyFromEnv(): boolean {
    const proxyUrl = getProxyUrlFor("https://example.com");
    if (!proxyUrl)
        return false;

    try {
        setGlobalDispatcher(new ProxyAgent(proxyUrl));
        return true;
    }
    catch {
        return false;
    }
}

// ─── WebSocket Agent Factory ─────────────────────────────────────────

/**
 * Create appropriate WebSocket agent for URL.
 * @param wsUrl - WebSocket URL
 * @returns Proxy agent instance or undefined
 */
export function wsAgentForUrl(wsUrl: string) {
    const proxyUrl = getProxyUrlFor(wsUrl);
    if (!proxyUrl)
        return undefined;

    const lower = proxyUrl.toLowerCase();
    if (lower.startsWith("socks://") || lower.startsWith("socks5://") || lower.startsWith("socks4://")) {
        return new SocksProxyAgent(proxyUrl);
    }
    return new HttpsProxyAgent(proxyUrl);
}
