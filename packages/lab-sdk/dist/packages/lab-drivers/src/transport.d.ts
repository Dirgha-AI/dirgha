/** Guarded JSON HTTP transport. No credentials are accepted or logged. */
export interface HttpJsonRequest {
    readonly url: string;
    readonly method: "GET" | "POST";
    readonly body?: Readonly<Record<string, unknown>>;
}
export interface HttpJsonResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
}
/** Injectable boundary for offline drivers and tests. */
export interface HttpJsonTransport {
    request(request: HttpJsonRequest): Promise<HttpJsonResponse>;
}
export interface HttpJsonTransportErrorOptions {
    readonly status?: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export declare class HttpJsonTransportError extends Error {
    readonly code: "INSECURE_URL" | "TIMEOUT" | "NETWORK_ERROR" | "HTTP_ERROR" | "INVALID_JSON" | "RESPONSE_TOO_LARGE";
    readonly status?: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
    constructor(code: HttpJsonTransportError["code"], message: string, options?: HttpJsonTransportErrorOptions);
}
/** Validate at the trust boundary, including before calling an injected transport. */
export declare function assertSafeHttpUrl(value: string): URL;
/** Redact secret-shaped fields before raw response data enters results or errors. */
export declare function sanitizeMetadata(value: unknown): unknown;
export declare function sanitizeHeaders(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>>;
export declare function responseMetadata(response: HttpJsonResponse): Readonly<Record<string, unknown>>;
export declare class NodeFetchHttpJsonTransport implements HttpJsonTransport {
    readonly timeout_ms: number;
    constructor(timeout_ms?: number);
    request(request: HttpJsonRequest): Promise<HttpJsonResponse>;
}
