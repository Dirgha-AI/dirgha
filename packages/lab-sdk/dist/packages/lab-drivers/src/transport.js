/** Guarded JSON HTTP transport. No credentials are accepted or logged. */
import { isIP } from "node:net";
export class HttpJsonTransportError extends Error {
    code;
    status;
    metadata;
    constructor(code, message, options = {}) {
        super(message);
        this.name = "HttpJsonTransportError";
        this.code = code;
        this.status = options.status;
        this.metadata = options.metadata;
    }
}
const SECRET_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|client[_-]?secret|private[_-]?key|credential)s?$/i;
const SAFE_HEADERS = new Set(["content-type", "date", "etag", "x-request-id", "retry-after"]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
function isLoopback(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1")
        return true;
    const version = isIP(host);
    return version === 4 && host.split(".").every((part) => part === "0" || Number(part) <= 255) && host.startsWith("127.");
}
/** Validate at the trust boundary, including before calling an injected transport. */
export function assertSafeHttpUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new HttpJsonTransportError("INSECURE_URL", "URL must be absolute");
    }
    if (url.username || url.password || url.hash || url.search) {
        throw new HttpJsonTransportError("INSECURE_URL", "URL must not contain credentials, a query, or a fragment");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
        throw new HttpJsonTransportError("INSECURE_URL", "Only HTTPS or loopback HTTP URLs are allowed");
    }
    return url;
}
/** Redact secret-shaped fields before raw response data enters results or errors. */
export function sanitizeMetadata(value) {
    if (typeof value === "string") {
        return value
            .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
            .replace(/((?:authorization|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret)\s*[:=]\s*)[^\s,;}&]+/gi, "$1[REDACTED]")
            .replace(/([?&](?:token|api[_-]?key|access[_-]?token)=)[^&#]+/gi, "$1[REDACTED]");
    }
    if (Array.isArray(value))
        return value.map(sanitizeMetadata);
    if (typeof value === "object" && value !== null) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, SECRET_KEY.test(key) ? "[REDACTED]" : sanitizeMetadata(entry)]));
    }
    return value;
}
export function sanitizeHeaders(headers) {
    return Object.fromEntries(Object.entries(headers)
        .filter(([key]) => SAFE_HEADERS.has(key.toLowerCase()))
        .map(([key, value]) => [key.toLowerCase(), String(sanitizeMetadata(value))]));
}
export function responseMetadata(response) {
    return { status: response.status, headers: sanitizeHeaders(response.headers), raw: sanitizeMetadata(response.body) };
}
export class NodeFetchHttpJsonTransport {
    timeout_ms;
    constructor(timeout_ms = 10_000) {
        if (!Number.isInteger(timeout_ms) || timeout_ms <= 0)
            throw new TypeError("timeout_ms must be a positive integer");
        this.timeout_ms = timeout_ms;
    }
    async request(request) {
        assertSafeHttpUrl(request.url);
        const headers = { accept: "application/json" };
        if (request.body !== undefined)
            headers["content-type"] = "application/json";
        let response;
        try {
            response = await fetch(request.url, {
                method: request.method,
                headers,
                body: request.body === undefined ? undefined : JSON.stringify(request.body),
                signal: AbortSignal.timeout(this.timeout_ms),
                redirect: "error",
            });
        }
        catch (error) {
            const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
            throw new HttpJsonTransportError(timedOut ? "TIMEOUT" : "NETWORK_ERROR", timedOut ? `JSON request timed out after ${this.timeout_ms}ms` : "JSON request failed", { metadata: { url: request.url } });
        }
        const responseHeaders = Object.fromEntries(response.headers.entries());
        let text;
        try {
            text = await response.text();
        }
        catch (error) {
            const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
            throw new HttpJsonTransportError(timedOut ? "TIMEOUT" : "NETWORK_ERROR", "Failed to read JSON response", {
                status: response.status,
                metadata: { url: request.url, headers: sanitizeHeaders(responseHeaders) },
            });
        }
        if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
            throw new HttpJsonTransportError("RESPONSE_TOO_LARGE", "JSON response exceeds the size limit", {
                status: response.status,
                metadata: { url: request.url, headers: sanitizeHeaders(responseHeaders) },
            });
        }
        let body = null;
        if (text.trim()) {
            try {
                body = JSON.parse(text);
            }
            catch {
                throw new HttpJsonTransportError("INVALID_JSON", "Response was not valid JSON", {
                    status: response.status,
                    metadata: { url: request.url, headers: sanitizeHeaders(responseHeaders), raw: sanitizeMetadata(text.slice(0, 4096)) },
                });
            }
        }
        const result = { status: response.status, headers: responseHeaders, body };
        if (response.status < 200 || response.status >= 300) {
            throw new HttpJsonTransportError("HTTP_ERROR", `JSON request returned HTTP ${response.status}`, {
                status: response.status,
                metadata: responseMetadata(result),
            });
        }
        return result;
    }
}
