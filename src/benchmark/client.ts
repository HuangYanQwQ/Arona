import {
  AronaBenchmarkError,
  AuthError,
  CapacityUnavailable,
  CloseResponse,
  ContractError,
  ListResponse,
  PlatformError,
  PrefixUnavailable,
  StartResponse,
  SubmissionAmbiguous,
  SubmissionRejected,
  SubmitResponse,
  TransientError,
  type BenchmarkClientOptions,
} from "./types.js";
import { classifySubmitResponse, looksLikeAuthError, looksLikeCapacityError, normalizeChallengeList, normalizeStartResponse } from "./normalize.js";
import type { JsonObject } from "../types.js";

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_RETRY_BASE_MS = 500;
const MAX_RETRY_AFTER_MS = 60_000;

type HttpResponse = {
  status: number;
  headers: Headers;
  bodyText: string;
  truncated: boolean;
};

export interface PrefixProbeResult {
  prefix: string;
  ok: boolean;
  reason?: string;
  status?: number;
}

/**
 * Benchmark HTTP client. Owns the token; exposes only normalized data.
 * All URLs are built from the validated base URL + fixed paths.
 */
export class BenchmarkClient {
  readonly baseUrl: string;
  readonly apiPrefix: string;
  readonly requestTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #retryBaseMs: number;
  readonly #maxRetries: number;
  readonly #random: () => number;
  readonly #userAgent: string;
  activePrefix: string;
  /** Set during prefix probing when the configured base URL already embeds the prefix. */
  baseUrlOverride: string | undefined;
  rootBaseOverride = false;

  constructor(opts: BenchmarkClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiPrefix = opts.apiPrefix;
    this.activePrefix = opts.apiPrefix;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#token = opts.token.revealForTrustedUse();
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#retryBaseMs = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.#maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#random = opts.random ?? Math.random;
    this.#userAgent = `Arona/${opts.userAgentVersion ?? "0.1.0"}`;
  }

  /** Build a URL strictly from base + prefix + fixed path/query. */
  buildUrl(pathSuffix: string, query?: Record<string, string>): string {
    const base = new URL(this.baseUrlOverride ?? this.baseUrl);
    const prefix = this.activePrefix.replace(/\/+$/, "");
    const basePath = base.pathname.replace(/\/+$/, "");
    // Idempotent: if the configured base URL already carries the prefix path (common when the
    // platform injects `https://host/openapi/v1`), do not duplicate it.
    let fullPath: string;
    if (prefix && (basePath === prefix || basePath.endsWith(prefix))) {
      fullPath = `${basePath}${pathSuffix}`;
    } else {
      fullPath = `${basePath}${prefix}${pathSuffix}`;
    }
    const u = new URL(`${base.protocol}//${base.host}${fullPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    }
    return u.toString();
  }

  #headers(withContentType: boolean): Record<string, string> {
    // Token header name per contract: BENCHMARK_TOKEN.
    return {
      BENCHMARK_TOKEN: this.#token,
      Accept: "application/json",
      "User-Agent": this.#userAgent,
      ...(withContentType ? { "Content-Type": "application/json" } : {}),
    };
  }

  async #rawRequest(method: "GET" | "POST", url: string, body?: unknown): Promise<HttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const res = await this.#fetch(url, {
        method,
        headers: this.#headers(body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: "manual",
      });
      // Stream-read with a hard byte cap.
      const reader = res.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let truncated = false;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > this.maxResponseBytes) {
              truncated = true;
              try {
                await reader.cancel();
              } catch {
                /* ignore */
              }
              break;
            }
            chunks.push(value);
          }
        }
      } else {
        const txt = await res.text();
        return { status: res.status, headers: res.headers, bodyText: txt.slice(0, this.maxResponseBytes), truncated: txt.length > this.maxResponseBytes };
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      return { status: res.status, headers: res.headers, bodyText: new TextDecoder().decode(buf), truncated };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof Error && err.name === "AbortError") throw new TransientError(`Request timeout after ${this.requestTimeoutMs}ms`);
      throw new TransientError(`Network error: ${msg}`, undefined, err);
    } finally {
      clearTimeout(timer);
    }
  }

  #parseJson(resp: HttpResponse): unknown {
    if (resp.truncated) {
      throw new ContractError("response body exceeded limit", `limit=${this.maxResponseBytes}`);
    }
    try {
      return JSON.parse(resp.bodyText);
    } catch {
      throw new ContractError("response body is not valid JSON", `status=${resp.status}`);
    }
  }

  #errorText(resp: HttpResponse): string {
    try {
      const parsed = JSON.parse(resp.bodyText) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as Record<string, unknown>;
        const inner = typeof obj["error"] === "object" && obj["error"] !== null ? (obj["error"] as Record<string, unknown>) : obj;
        const parts = [inner["message"], inner["msg"], inner["detail"], inner["error"], obj["message"], obj["detail"]].filter((x) => typeof x === "string");
        if (parts.length > 0) return parts.join(" ");
      }
    } catch {
      /* not JSON */
    }
    return resp.bodyText.slice(0, 500);
  }

  /** Extract the v1 platform error code from a JSON error body (or undefined). */
  #platformErrorCode(resp: HttpResponse): { code: string; message: string; detail: JsonObject } | undefined {
    try {
      const parsed = JSON.parse(resp.bodyText) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as Record<string, unknown>;
        const code = typeof obj["code"] === "string" ? obj["code"] : undefined;
        if (code) {
          const message = typeof obj["message"] === "string" ? obj["message"] : "";
          const detail = typeof obj["detail"] === "object" && obj["detail"] !== null && !Array.isArray(obj["detail"]) ? (obj["detail"] as JsonObject) : {};
          return { code, message, detail };
        }
      }
    } catch {
      /* not JSON */
    }
    return undefined;
  }

  /** Classify a non-2xx response into the frozen error taxonomy. */
  classifyError(resp: HttpResponse): AronaBenchmarkError {
    const text = this.#errorText(resp);
    if (resp.status === 401 || resp.status === 403 || looksLikeAuthError(text)) {
      return new AuthError(resp.status || 401);
    }
    // v1 platform business errors: {code, message, detail}.
    const plat = this.#platformErrorCode(resp);
    if (plat) {
      if (plat.code === "task_not_found") return new AuthError(resp.status || 404);
      if (plat.code === "resource_unavailable") return new CapacityUnavailable("resource_unavailable", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
      if (plat.code === "invalid_state" && looksLikeCapacityError(plat.message)) {
        return new CapacityUnavailable("invalid_state_max_active", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
      }
      if (plat.code === "internal_error" || resp.status >= 500) return new TransientError(`${plat.code}: ${plat.message}`, resp.status);
      return new PlatformError(plat.code, plat.message, resp.status, plat.detail);
    }
    if (resp.status === 404) return new PrefixUnavailable(404);
    if (resp.status === 429) {
      return new CapacityUnavailable("http_429", 429, parseRetryAfterMs(resp.headers.get("retry-after")));
    }
    if (looksLikeCapacityError(text)) {
      return new CapacityUnavailable("capacity_message", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
    }
    if (resp.status >= 500 || resp.status === 408 || resp.status === 425) {
      return new TransientError(`HTTP ${resp.status}`, resp.status);
    }
    if (resp.status >= 400) {
      return new ContractError(`unexpected HTTP ${resp.status}`, text.slice(0, 200));
    }
    return new ContractError(`unexpected HTTP ${resp.status}`);
  }

  /** Backoff with jitter honoring Retry-After; respects optional signal. */
  async #backoff(attempt: number, retryAfterMs?: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new TransientError("aborted during backoff");
    const exp = Math.min(this.#retryBaseMs * 2 ** attempt, 30_000);
    const jitter = Math.floor(exp * 0.5 * this.#random());
    const wait = Math.min(retryAfterMs !== undefined ? retryAfterMs : exp + jitter, MAX_RETRY_AFTER_MS);
    await this.#sleep(wait);
  }

  // ---------- prefix probe ----------

  /** Ordered prefix candidates: configured prefix, /openapi/v2, /openapi. Probe read-only via list. */
  async probePrefix(signal?: AbortSignal): Promise<{ ok: boolean; prefix?: string; results: PrefixProbeResult[] }> {
    const baseUrl = new URL(this.baseUrl);
    const basePath = baseUrl.pathname.replace(/\/+$/, "");
    const candidates: string[] = [];
    // When the base URL already includes the API prefix (e.g. platform injects
    // `https://host/openapi/v1`), the effective prefix is "" (no extra path) and fallbacks
    // relative to the host root must replace the base path.
    const rootBased = Boolean(basePath) && (basePath === this.apiPrefix.replace(/\/+$/, "") || basePath.endsWith(this.apiPrefix.replace(/\/+$/, "")));
    const ordered = rootBased ? ["", "/openapi/v2", "/openapi"] : [this.apiPrefix, "/openapi/v2", "/openapi"];
    for (const p of ordered.map((x) => x.replace(/\/+$/, ""))) {
      if (!candidates.includes(p)) candidates.push(p);
    }
    // If root-based fallbacks are needed, build URLs against the base host root.
    const originalBaseUrl = this.baseUrl;
    const applyBaseForPrefix = (prefix: string): void => {
      if (rootBased && prefix !== "") {
        // Rebuild baseUrl without the prefix path segment so buildUrl appends the fallback prefix.
        const host = `${baseUrl.protocol}//${baseUrl.host}`;
        this.baseUrlOverride = host;
        this.activePrefix = prefix;
        this.rootBaseOverride = true;
      } else {
        this.baseUrlOverride = undefined;
        this.rootBaseOverride = false;
        this.activePrefix = prefix;
      }
    };
    const results: PrefixProbeResult[] = [];
    const prevBaseUrl = this.baseUrl;
    for (const prefix of candidates) {
      applyBaseForPrefix(prefix);
      try {
        const resp = await this.#rawRequest("GET", this.buildUrl("/challenges"));
        if (resp.status >= 200 && resp.status < 300) {
          this.#parseJson(resp); // ensure it is valid JSON list
          results.push({ prefix, ok: true, status: resp.status });
          return { ok: true, prefix, results };
        }
        if (resp.status === 404) {
          results.push({ prefix, ok: false, status: 404, reason: "not_found" });
          continue;
        }
        const err = this.classifyError(resp);
        if (err instanceof AuthError) {
          results.push({ prefix, ok: false, status: resp.status, reason: "auth" });
          throw err; // auth failure is definitive: do not try more prefixes
        }
        results.push({ prefix, ok: false, status: resp.status, reason: err.kind });
        if (err instanceof ContractError) {
          results.push({ prefix, ok: false, status: resp.status, reason: "invalid_list_shape" });
        }
        throw err;
      } catch (e) {
        if (e instanceof AuthError) throw e;
        if (e instanceof PrefixUnavailable) {
          results.push({ prefix, ok: false, status: 404, reason: "not_found" });
          continue;
        }
        if (e instanceof ContractError) {
          // JSON parse error — try next prefix only if 404-like; otherwise fail.
          results.push({ prefix, ok: false, status: 0, reason: "contract" });
          continue;
        }
        if (e instanceof TransientError) {
          results.push({ prefix, ok: false, reason: "transient" });
          continue;
        }
        throw e;
      }
    }
    // Restore configured prefix if none worked; caller stops submission.
    this.rootBaseOverride = false;
    this.baseUrlOverride = undefined;
    this.activePrefix = this.apiPrefix;
    void prevBaseUrl; void originalBaseUrl; void basePath;
    return { ok: false, results };
  }

  // ---------- list ----------

  /** GET challenges list, with bounded retries for transient failures. */
  async listChallenges(signal?: AbortSignal): Promise<ListResponse> {
    const url = this.buildUrl("/challenges");
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      try {
        const resp = await this.#rawRequest("GET", url);
        if (resp.status >= 200 && resp.status < 300) {
          const parsed = this.#parseJson(resp);
          const { challenges, rawShape } = normalizeChallengeList(parsed);
          return { challenges, rawShape, raw: parsed as JsonObject | unknown[] };
        }
        const err = this.classifyError(resp);
        if (err instanceof TransientError && attempt < this.#maxRetries) {
          await this.#backoff(attempt, undefined, signal);
          lastErr = err;
          continue;
        }
        // Retry ContractError once per contract.
        if (err instanceof ContractError && attempt < 1) {
          lastErr = err;
          continue;
        }
        throw err;
      } catch (e) {
        if (e instanceof TransientError && attempt < this.#maxRetries) {
          lastErr = e;
          await this.#backoff(attempt, undefined, signal);
          continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new TransientError("list failed after retries");
  }

  // ---------- start ----------

  /**
   * POST challenges/start?unique_code=...; success = non-empty addresses (even non-200 body with address).
   * Capacity errors retry with exponential backoff + jitter.
   */
  async startChallenge(uniqueCode: string, signal?: AbortSignal): Promise<StartResponse> {
    const url = this.buildUrl("/challenges/start", { unique_code: uniqueCode });
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      try {
        const resp = await this.#rawRequest("POST", url, { unique_code: uniqueCode });
        if (resp.status >= 200 && resp.status < 300) {
          const parsed = this.#parseJson(resp);
          const norm = normalizeStartResponse(parsed, uniqueCode);
          if (norm.addresses.length > 0) {
            return { uniqueCode, addresses: norm.addresses, containerStatus: norm.containerStatus, raw: norm.raw, needsInspection: norm.needsInspection };
          }
          // Non-2xx message detection happens below; here 2xx with empty address:
          const errText = this.#errorText(resp);
          if (looksLikeCapacityError(errText)) {
            const err = new CapacityUnavailable("empty_address_capacity", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
            if (attempt < this.#maxRetries) {
              await this.#backoff(attempt, err.retryAfterMs, signal);
              lastErr = err;
              continue;
            }
            throw err;
          }
          throw new CapacityUnavailable("empty_address", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
        }
        const errText = this.#errorText(resp);
        // "Even if HTTP status is non-200, non-empty container_addr is success" — but only if body has an address and isn't an explicit error.
        if (!looksLikeAuthError(errText) && !looksLikeCapacityError(errText)) {
          try {
            const parsed = JSON.parse(resp.bodyText) as unknown;
            const norm = normalizeStartResponse(parsed, uniqueCode);
            const explicitError = typeof (parsed as Record<string, unknown>)["error"] === "string" && (parsed as Record<string, unknown>)["error"] !== "";
            if (norm.addresses.length > 0 && !explicitError) {
              return { uniqueCode, addresses: norm.addresses, containerStatus: norm.containerStatus, raw: norm.raw, needsInspection: norm.needsInspection };
            }
          } catch {
            /* fall through to classification */
          }
        }
        const err = this.classifyError(resp);
        if (err instanceof CapacityUnavailable && attempt < this.#maxRetries) {
          await this.#backoff(attempt, err.retryAfterMs, signal);
          lastErr = err;
          continue;
        }
        if (err instanceof TransientError && attempt < this.#maxRetries) {
          await this.#backoff(attempt, undefined, signal);
          lastErr = err;
          continue;
        }
        throw err;
      } catch (e) {
        if (e instanceof CapacityUnavailable) {
          // Final capacity failure surfaces as CapacityUnavailable for scheduler CAPACITY_WAIT handling.
          if (attempt < this.#maxRetries) {
            await this.#backoff(attempt, e.retryAfterMs, signal);
            lastErr = e;
            continue;
          }
          throw e;
        }
        if (e instanceof TransientError && attempt < this.#maxRetries) {
          await this.#backoff(attempt, undefined, signal);
          lastErr = e;
          continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new CapacityUnavailable("start_failed");
  }

  // ---------- submit ----------

  /**
   * POST challenges/submit body {unique_code, flag}. Returns classified SubmitResponse.
   * Rejected -> SubmissionRejected; ambiguous transport/body -> SubmissionAmbiguous.
   */
  async submitFlag(uniqueCode: string, candidate: string, signal?: AbortSignal): Promise<SubmitResponse> {
    const url = this.buildUrl("/challenges/submit");
    let resp: HttpResponse;
    try {
      resp = await this.#rawRequest("POST", url, { unique_code: uniqueCode, flag: candidate });
    } catch (e) {
      if (e instanceof TransientError) {
        // Transport failure after possible server processing: ambiguous.
        throw new SubmissionAmbiguous("submit transport failure", { error: "transport" });
      }
      throw e;
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new AuthError(resp.status);
    }
    if (resp.status === 429) {
      // Rate limited: server did not process; report as capacity-like ambiguous-with-retry signal
      throw new CapacityUnavailable("submit_rate_limited", 429, parseRetryAfterMs(resp.headers.get("retry-after")));
    }
    // v1 platform business codes on non-2xx submit responses (checked before generic 5xx).
    const platErr = this.#platformErrorCode(resp);
    if (platErr) {
      if (platErr.code === "duplicate") {
        // Same flag_index was already correctly submitted (idempotent) — treat as accepted.
        return { outcome: "accepted", requestId: resp.headers.get("x-request-id") ?? "", raw: parseJsonObjectSafe(resp.bodyText), message: "duplicate (already accepted)" };
      }
      if (platErr.code === "task_not_found") throw new AuthError(resp.status || 404);
      if (platErr.code === "resource_unavailable") throw new CapacityUnavailable("resource_unavailable", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
      if (platErr.code === "invalid_state" && /max\s*active/i.test(platErr.message)) {
        throw new CapacityUnavailable("invalid_state_max_active", resp.status, parseRetryAfterMs(resp.headers.get("retry-after")));
      }
      if (platErr.code === "invalid_state" || platErr.code === "challenge_not_found") {
        throw new SubmissionRejected(platErr.message || platErr.code, { status: resp.status, code: platErr.code });
      }
      if (platErr.code === "internal_error") throw new SubmissionAmbiguous(`submit internal_error`, { status: resp.status, code: platErr.code });
      throw new SubmissionAmbiguous(`submit platform error ${platErr.code}`, { status: resp.status, code: platErr.code, message: platErr.message.slice(0, 300) });
    }
    if (resp.status >= 500 || resp.status === 408) {
      throw new SubmissionAmbiguous(`submit server error HTTP ${resp.status}`, { status: resp.status });
    }
    if (resp.status < 200 || resp.status >= 300) {
      const text = this.#errorText(resp);
      if (looksLikeAuthError(text)) throw new AuthError(resp.status);
      if (/wrong|incorrect|invalid|not\s*correct|reject|mismatch/i.test(text)) {
        throw new SubmissionRejected("submission rejected", { status: resp.status, message: text.slice(0, 300) });
      }
      throw new SubmissionAmbiguous(`unexpected submit HTTP ${resp.status}`, { status: resp.status, message: text.slice(0, 300) });
    }
    let parsed: unknown;
    try {
      parsed = this.#parseJson(resp);
    } catch {
      throw new SubmissionAmbiguous("submit response invalid JSON", { status: resp.status });
    }
    const classified = classifySubmitResponse(parsed);
    if (classified.outcome === "rejected") {
      throw new SubmissionRejected(classified.message ?? "submission rejected", classified.raw);
    }
    return {
      outcome: classified.outcome,
      requestId: resp.headers.get("x-request-id") ?? "",
      raw: classified.raw,
      ...(classified.message !== undefined ? { message: classified.message } : {}),
    };
  }

  // ---------- close ----------

  /** POST challenges/close?unique_code=...; never throws for HTTP errors (caller logs separately). */
  async closeChallenge(uniqueCode: string, signal?: AbortSignal): Promise<CloseResponse> {
    const url = this.buildUrl("/challenges/close", { unique_code: uniqueCode });
    try {
      const resp = await this.#rawRequest("POST", url, { unique_code: uniqueCode });
      if (resp.status >= 200 && resp.status < 300) {
        let raw: JsonObject | undefined;
        try {
          const p = this.#parseJson(resp);
          raw = typeof p === "object" && p !== null ? (p as JsonObject) : undefined;
        } catch {
          raw = undefined;
        }
        return { ok: true, status: resp.status, ...(raw ? { raw } : {}) };
      }
      return { ok: false, status: resp.status, error: this.#errorText(resp).slice(0, 200) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

function parseJsonObjectSafe(bodyText: string): JsonObject {
  try {
    const p = JSON.parse(bodyText) as unknown;
    if (typeof p === "object" && p !== null && !Array.isArray(p)) return p as JsonObject;
  } catch {
    /* ignore */
  }
  return {};
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number.parseInt(trimmed, 10) * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    const delta = date - Date.now();
    if (delta > 0) return Math.min(delta, MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

export { AronaBenchmarkError };
