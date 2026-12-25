/**
 * Reusable local HTTP mock benchmark server (node:http, 127.0.0.1:0).
 *
 * Offline, deterministic, fake credentials only. Implements the frozen CONTRACTS §7 scenarios:
 *  - list: array | {challenges} | {tasks} | {data}; field aliases; optional top-level description;
 *  - start: host:port or http(s):// address; capacity failures (`max active` text, 429 + Retry-After,
 *    empty address); non-200 success statuses;
 *  - submit: explicit-accepted / implicit-accepted / unknown-field (ambiguous) / rejected / 401 / 429;
 *  - close: ok or failure;
 *  - request capture + BENCHMARK_TOKEN header verification on all requests.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const DEFAULT_MOCK_TOKEN = "test-benchmark-token-0123456789abcdef";

export type ListShape = "array" | "challenges" | "tasks" | "data";

export type StartFailureMode = "http_429" | "max_active" | "empty_address" | "http_500";

export interface StartFailureSpec {
  mode: StartFailureMode;
  /** For http_429 (default 1 so tests can see Retry-After honored). */
  retryAfterSeconds?: number;
  status?: number;
}

export type StartFailureInput = StartFailureMode | StartFailureSpec;

export type SubmitMode =
  | "explicit-accepted" // HTTP 200 {correct:true, message:"accepted"} -> client accepted, gate accepted
  | "accepted-implicit" // HTTP 200 {ok:true} -> client accepted, gate pending (not explicit)
  | "accepted-unknown" // HTTP 200 unknown shape + marks state correct -> client ambiguous, refresh confirms
  | "rejected" // HTTP 200 {correct:false, message:"wrong flag"}
  | "rejected-error" // HTTP 400 {error:"wrong flag"}
  | "ambiguous" // HTTP 200 unknown shape, no state change
  | "ambiguous-http-500"
  | "rate-limited" // HTTP 429 + Retry-After
  | "auth" // HTTP 401
  | "auth-403" // HTTP 403
  | "oversize" // HTTP 200 with an oversized body
  | "v1-accepted" // HTTP 200 {correct:true, awarded, correct_flag_count, total_flag_count}
  | "v1-rejected" // HTTP 200 {correct:false, awarded:0, ...}
  | "v1-duplicate" // HTTP 409 {code:"duplicate", message}
  | "v1-resource-unavailable" // HTTP 503 {code:"resource_unavailable", message}
  | "v1-invalid-state" // HTTP 409 {code:"invalid_state", message:"task ended"}
  | "v1-invalid-state-max-active" // HTTP 409 {code:"invalid_state", message:"max active challenge instances"}
  | "v1-task-not-found" // HTTP 404 {code:"task_not_found", message}

export interface MockBenchmarkChallenge {
  unique_code?: string;
  uniqueCode?: string;
  id?: string;
  task_id?: string;
  [key: string]: unknown;
}

export interface MockBenchmarkOptions {
  /** Expected BENCHMARK_TOKEN value (fake). */
  token?: string;
  /** Require the token header on every request; wrong/missing -> authFailureStatus. Default true. */
  requireToken?: boolean;
  /** Status to return on missing/wrong token. Default 401. */
  authFailureStatus?: 401 | 403;
  /** API prefix served by this server (e.g. "/openapi/v1"). Other prefixes get 404. */
  prefix?: string;
  /** Mutable challenge records as returned by list (verbatim, aliases preserved). */
  challenges?: MockBenchmarkChallenge[];
  /** Single list shape or a sequence cycled per list call. */
  listShape?: ListShape;
  listShapes?: ListShape[];
  /** Optional top-level description included for object-shaped list payloads. */
  description?: string;
  /** Extra top-level fields merged into object-shaped list payloads. */
  listExtra?: Record<string, unknown>;
  /** If set, list returns this raw JSON-serializable payload verbatim. */
  listRaw?: unknown;
  /** If set, list returns this raw body string verbatim (invalid JSON / oversize tests). */
  listBodyOverride?: string;
  /** Start failure sequence (number N = N http_429 failures). After exhaustion, success. */
  startFailures?: number | StartFailureInput[];
  /** Address returned by successful starts (host:port or http(s)://... or array). */
  startAddress?: string | string[];
  /** HTTP status for successful start (e.g. 202). Default 200. */
  startStatus?: number;
  /** Extra fields merged into a successful start response. */
  startExtra?: Record<string, unknown>;
  /** Submit behavior: single mode or sequence cycled per submit call. */
  submitMode?: SubmitMode;
  submitModes?: SubmitMode[];
  /** Expected flag per unique_code; when set on an accepting mode, mismatch -> rejected. */
  submitFlags?: Record<string, string>;
  /** HTTP status override for submit responses (all modes except auth/429/oversize defaults). */
  submitStatus?: number;
  /** Close behavior. */
  closeMode?: "ok" | "error";
  closeStatus?: number;
  /** Bytes of oversized body for submitMode "oversize" / listBodyOverride helper. */
  oversizeBytes?: number;
}

export interface CapturedRequest {
  method: string;
  /** Pathname including prefix (no query). */
  path: string;
  /** Query params (first value). */
  query: Record<string, string>;
  /** Original URL string (path + query, never contains the auth header). */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  /** Raw body text. */
  body: string;
  /** Parsed JSON body when valid. */
  json: unknown;
  timestamp: number;
}

interface ChallengeState {
  flagsCorrect: number;
  flagsTotal: number | null;
  isCompleted: boolean;
  initialFlagsCorrect: number;
  initialCompleted: boolean;
  started: boolean;
  address: string | string[] | null;
}

const CODE_KEYS = ["unique_code", "uniqueCode", "id", "task_id", "taskId"];
const COMPLETED_KEYS = ["is_completed", "isCompleted", "completed"];
const TOTAL_KEYS = ["flag_count", "total_flags", "flags_total", "flag_total", "flags_count"];
const CORRECT_KEYS = ["correct_flag_count", "correct_flags", "flags_correct", "correct_count", "solved_flag_count"];
const ADDR_KEYS = ["container_addr", "container_address", "addresses", "address", "containerAddr"];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  }
  return null;
}

function pickBool(obj: Record<string, unknown>, keys: string[]): boolean {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") {
      if (v === "true" || v === "1") return true;
      if (v === "false" || v === "0") return false;
    }
  }
  return false;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > 16 * 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function normalizePrefix(p: string | undefined): string {
  const raw = (p ?? "/openapi/v1").trim();
  return raw.replace(/\/+$/, "") || "/";
}

export class MockBenchmarkServer {
  readonly options: MockBenchmarkOptions;
  readonly requests: CapturedRequest[] = [];
  readonly authFailures: CapturedRequest[] = [];
  #server: Server | null = null;
  #port = 0;
  #listCallIndex = 0;
  #submitCallIndex = 0;
  #startCallIndex = 0;
  #closeCallIndex = 0;
  #startFailures: StartFailureSpec[] = [];
  #states = new Map<string, ChallengeState>();
  #requestSeq = 0;

  constructor(opts: MockBenchmarkOptions = {}) {
    this.options = { ...opts };
    this.#applyOptions();
  }

  #applyOptions(): void {
    const sf = this.options.startFailures;
    if (typeof sf === "number") {
      this.#startFailures = Array.from({ length: Math.max(0, sf) }, () => ({ mode: "http_429" as const, retryAfterSeconds: 1 }));
    } else if (Array.isArray(sf)) {
      this.#startFailures = sf.map((f) => (typeof f === "string" ? { mode: f } : { ...f }));
    } else {
      this.#startFailures = [];
    }
    this.#initStates();
  }

  #initStates(): void {
    this.#states.clear();
    for (const ch of this.options.challenges ?? []) {
      if (!isObject(ch)) continue;
      const code = pickString(ch, CODE_KEYS);
      if (!code) continue;
      const flagsTotal = pickNumber(ch, TOTAL_KEYS);
      const flagsCorrect = pickNumber(ch, CORRECT_KEYS) ?? 0;
      const isCompleted = pickBool(ch, COMPLETED_KEYS) || (flagsTotal !== null && flagsCorrect >= flagsTotal);
      const addr = pickString(ch, ADDR_KEYS);
      this.#states.set(code, {
        flagsCorrect,
        flagsTotal,
        isCompleted,
        initialFlagsCorrect: flagsCorrect,
        initialCompleted: isCompleted,
        started: false,
        address: addr ?? null,
      });
    }
  }

  /** Update options live (e.g. switch submitMode). Resets derived start failures/states if related options changed. */
  configure(patch: Partial<MockBenchmarkOptions>): void {
    Object.assign(this.options, patch);
    if (
      "startFailures" in patch ||
      "challenges" in patch
    ) {
      this.#applyOptions();
    }
  }

  /** Clear captured requests and call counters (keeps option/config state). */
  reset(): void {
    this.requests.length = 0;
    this.authFailures.length = 0;
    this.#listCallIndex = 0;
    this.#submitCallIndex = 0;
    this.#startCallIndex = 0;
    this.#closeCallIndex = 0;
    this.#startFailures = [];
    this.#applyOptions();
  }

  get port(): number {
    return this.#port;
  }
  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }
  get baseUrl(): string {
    return this.url;
  }
  /** Prefix the server actually serves. */
  get prefix(): string {
    return normalizePrefix(this.options.prefix);
  }
  get listening(): boolean {
    return this.#server?.listening === true;
  }

  get listRequests(): CapturedRequest[] {
    return this.requests.filter((r) => r.method === "GET" && r.path.endsWith("/challenges"));
  }
  get startRequests(): CapturedRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path.endsWith("/challenges/start"));
  }
  get submitRequests(): CapturedRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path.endsWith("/challenges/submit"));
  }
  get closeRequests(): CapturedRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path.endsWith("/challenges/close"));
  }

  async start(): Promise<this> {
    if (this.#server?.listening) return this;
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
        }
        res.end(JSON.stringify({ error: "mock_internal_error", detail: err instanceof Error ? err.message : String(err) }));
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo | null;
    if (!addr) throw new Error("mock server failed to bind");
    this.#port = addr.port;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Drop keep-alive sockets so close() resolves immediately.
      server.closeAllConnections?.();
    });
  }

  // ------------------------------------------------------------------ routing

  #json(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const text = JSON.stringify(body);
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    res.end(text);
  }

  #text(res: ServerResponse, status: number, body: string, contentType = "application/json", extraHeaders: Record<string, string> = {}): void {
    res.statusCode = status;
    res.setHeader("content-type", contentType);
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    res.end(body);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBody(req);
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const query: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) query[k] = v;
    let json: unknown;
    if (rawBody.length > 0) {
      try {
        json = JSON.parse(rawBody);
      } catch {
        json = undefined;
      }
    }
    const captured: CapturedRequest = {
      method: (req.method ?? "GET").toUpperCase(),
      path: parsedUrl.pathname,
      query,
      url: parsedUrl.pathname + parsedUrl.search,
      headers: { ...req.headers },
      body: rawBody,
      json,
      timestamp: Date.now(),
    };
    this.requests.push(captured);

    // Token verification: BENCHMARK_TOKEN header must be present and correct on every request.
    const expectedToken = this.options.token ?? DEFAULT_MOCK_TOKEN;
    const headerToken = req.headers["benchmark_token"];
    const tokenHeader = Array.isArray(headerToken) ? headerToken[0] : headerToken;
    if (this.options.requireToken !== false && tokenHeader !== expectedToken) {
      this.authFailures.push(captured);
      this.#json(res, this.options.authFailureStatus ?? 401, { error: "unauthorized", message: "invalid or missing token" });
      return;
    }

    const prefix = this.prefix;
    const path = parsedUrl.pathname;
    const method = captured.method;

    if (method === "GET" && path === `${prefix}/challenges`) {
      this.#handleList(res);
      return;
    }
    if (method === "POST" && path === `${prefix}/challenges/start`) {
      this.#handleStart(res, query, captureUniqueCode(captured));
      return;
    }
    if (method === "POST" && path === `${prefix}/challenges/submit`) {
      this.#handleSubmit(res, json);
      return;
    }
    if (method === "POST" && path === `${prefix}/challenges/close`) {
      this.#handleClose(res, query, captureUniqueCode(captured));
      return;
    }
    this.#json(res, 404, { error: "not_found", message: `unknown path ${method} ${path}` });
  }

  // ------------------------------------------------------------------ list

  #handleList(res: ServerResponse): void {
    const idx = this.#listCallIndex++;
    if (this.options.listBodyOverride !== undefined) {
      this.#text(res, 200, this.options.listBodyOverride, "application/json");
      return;
    }
    if (this.options.listRaw !== undefined) {
      this.#json(res, 200, this.options.listRaw);
      return;
    }
    const shapes = this.options.listShapes;
    const shape: ListShape =
      shapes && shapes.length > 0 ? shapes[idx % shapes.length]! : (this.options.listShape ?? "challenges");
    const arr = (this.options.challenges ?? []).map((ch) => this.#serializeChallenge(ch));
    let payload: unknown;
    if (shape === "array") {
      payload = arr;
    } else {
      const wrapped: Record<string, unknown> = { [shape]: arr };
      if (this.options.description !== undefined) wrapped["description"] = this.options.description;
      if (this.options.listExtra) Object.assign(wrapped, this.options.listExtra);
      payload = wrapped;
    }
    this.#json(res, 200, payload);
  }

  #serializeChallenge(ch: MockBenchmarkChallenge): Record<string, unknown> {
    const out = clone(ch) as Record<string, unknown>;
    const code = pickString(ch, CODE_KEYS);
    if (!code) return out;
    const state = this.#states.get(code);
    if (!state) return out;
    const setIfPresent = (keys: string[], value: unknown): boolean => {
      for (const k of keys) {
        if (k in out) {
          out[k] = value;
          return true;
        }
      }
      return false;
    };
    const hadCorrect = setIfPresent(CORRECT_KEYS, state.flagsCorrect);
    if (!hadCorrect && state.flagsCorrect !== state.initialFlagsCorrect) out["correct_flag_count"] = state.flagsCorrect;
    const hadCompleted = setIfPresent(COMPLETED_KEYS, state.isCompleted);
    if (!hadCompleted && state.isCompleted !== state.initialCompleted) out["is_completed"] = state.isCompleted;
    if (state.started && state.address !== null) {
      const hadAddr = setIfPresent(ADDR_KEYS, state.address);
      if (!hadAddr) out["container_addr"] = state.address;
    }
    return out;
  }

  // ------------------------------------------------------------------ start

  #handleStart(res: ServerResponse, query: Record<string, string>, bodyCode?: string): void {
    const code = query["unique_code"] ?? bodyCode ?? "";
    const failure = this.#startFailures[this.#startCallIndex];
    this.#startCallIndex += 1;
    if (failure) {
      if (failure.mode === "http_429") {
        const secs = failure.retryAfterSeconds ?? 1;
        this.#json(res, failure.status ?? 429, { error: "rate limited", message: "too many requests" }, { "retry-after": String(secs) });
        return;
      }
      if (failure.mode === "max_active") {
        // Capacity message carried in a body (non-error HTTP status) — client must classify as capacity.
        this.#json(res, failure.status ?? 200, { container_addr: "", message: "max active reached" });
        return;
      }
      if (failure.mode === "empty_address") {
        this.#json(res, failure.status ?? 200, { container_addr: "", container_status: "pending" });
        return;
      }
      // http_500
      this.#json(res, failure.status ?? 500, { error: "internal", message: "backend unavailable" });
      return;
    }
    const state = this.#states.get(code);
    if (state) {
      state.started = true;
      state.address = this.options.startAddress ?? "127.0.0.1:31337";
    }
    const address = this.options.startAddress ?? "127.0.0.1:31337";
    const payload: Record<string, unknown> = {
      unique_code: code,
      container_status: "running",
      ...(Array.isArray(address) ? { addresses: address } : { container_addr: address }),
      ...(this.options.startExtra ?? {}),
    };
    this.#json(res, this.options.startStatus ?? 200, payload);
  }

  // ------------------------------------------------------------------ submit

  #handleSubmit(res: ServerResponse, body: unknown): void {
    const idx = this.#submitCallIndex++;
    const obj = isObject(body) ? body : {};
    const code = typeof obj["unique_code"] === "string" ? (obj["unique_code"] as string) : "";
    const flag = typeof obj["flag"] === "string" ? (obj["flag"] as string) : "";
    const headerRequestId = `mock-req-${idx + 1}`;

    const modes = this.options.submitModes;
    let mode: SubmitMode = modes && modes.length > 0 ? modes[idx % modes.length]! : (this.options.submitMode ?? "explicit-accepted");
    const accepting: SubmitMode[] = ["explicit-accepted", "accepted-implicit", "accepted-unknown", "v1-accepted"];
    const expectedFlag = this.options.submitFlags?.[code];
    if (expectedFlag !== undefined && flag !== expectedFlag && accepting.includes(mode)) {
      mode = "rejected";
    }

    if (mode === "auth") {
      this.#json(res, 401, { error: "unauthorized" });
      return;
    }
    if (mode === "auth-403") {
      this.#json(res, 403, { error: "forbidden" });
      return;
    }
    if (mode === "rate-limited") {
      this.#json(res, 429, { error: "rate limited" }, { "retry-after": "1" });
      return;
    }
    if (mode === "ambiguous-http-500") {
      this.#json(res, 500, { error: "backend crashed mid-processing" });
      return;
    }
    if (mode === "oversize") {
      const bytes = this.options.oversizeBytes ?? 1024 * 1024;
      const big = JSON.stringify({ ok: true, padding: "x".repeat(bytes) });
      this.#text(res, 200, big, "application/json", { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "rejected") {
      this.#json(res, this.options.submitStatus ?? 200, { correct: false, message: "wrong flag", request_id: headerRequestId }, { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "rejected-error") {
      this.#json(res, this.options.submitStatus ?? 400, { error: "wrong flag" }, { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "v1-accepted") {
      this.#markAccepted(code);
      const st = this.#states.get(code);
      this.#json(res, this.options.submitStatus ?? 200, { correct: true, awarded: 100, cumulative_score: 100, correct_flag_count: st?.flagsCorrect ?? 1, total_flag_count: st?.flagsTotal ?? 1, matched_flag_index: 0, request_id: headerRequestId }, { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "v1-rejected") {
      this.#json(res, this.options.submitStatus ?? 200, { correct: false, awarded: 0, cumulative_score: 0, correct_flag_count: 0, total_flag_count: 1, matched_flag_index: null, message: "flag did not match", request_id: headerRequestId }, { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "v1-duplicate") {
      this.#json(res, 409, { code: "duplicate", message: "already accepted", detail: {} });
      return;
    }
    if (mode === "v1-resource-unavailable") {
      this.#json(res, 503, { code: "resource_unavailable", message: "range instance not ready", detail: {} });
      return;
    }
    if (mode === "v1-invalid-state") {
      this.#json(res, 409, { code: "invalid_state", message: "task ended", detail: {} });
      return;
    }
    if (mode === "v1-invalid-state-max-active") {
      this.#json(res, 409, { code: "invalid_state", message: "max active challenge instances reached", detail: {} });
      return;
    }
    if (mode === "v1-task-not-found") {
      this.#json(res, 404, { code: "task_not_found", message: "invalid or unknown benchmark token", detail: {} });
      return;
    }
    if (mode === "ambiguous") {
      this.#json(res, this.options.submitStatus ?? 200, { status: "queued", ticket: `t-${idx}`, received_flag_len: flag.length }, { "x-request-id": headerRequestId });
      return;
    }

    // Accepting modes: update server-side challenge state.
    if (accepting.includes(mode)) {
      this.#markAccepted(code);
    }
    if (mode === "accepted-unknown") {
      // Unknown field shape: client sees ambiguous; list refresh confirms via flagsCorrect/isCompleted.
      this.#json(res, this.options.submitStatus ?? 200, { status: "processing", ticket: `t-${idx}`, accepted_v2: true }, { "x-request-id": headerRequestId });
      return;
    }
    if (mode === "accepted-implicit") {
      // `ok: true` -> client classifies accepted; gate treats as not explicit -> pending.
      this.#json(res, this.options.submitStatus ?? 200, { ok: true, message: "received", request_id: headerRequestId }, { "x-request-id": headerRequestId });
      return;
    }
    this.#json(res, this.options.submitStatus ?? 200, { correct: true, accepted: true, message: "accepted", request_id: headerRequestId }, { "x-request-id": headerRequestId });
  }

  #markAccepted(code: string): void {
    const state = this.#states.get(code);
    if (!state) return;
    state.flagsCorrect += 1;
    if (state.flagsTotal !== null && state.flagsCorrect >= state.flagsTotal) state.isCompleted = true;
  }

  // ------------------------------------------------------------------ close

  #handleClose(res: ServerResponse, query: Record<string, string>, bodyCode?: string): void {
    const code = query["unique_code"] ?? bodyCode ?? "";
    this.#closeCallIndex += 1;
    if (this.options.closeMode === "error") {
      this.#json(res, this.options.closeStatus ?? 500, { error: "close_failed", message: "container teardown error" });
      return;
    }
    this.#json(res, this.options.closeStatus ?? 200, { closed: true, unique_code: code });
  }
}

function captureUniqueCode(captured: CapturedRequest): string | undefined {
  if (isObject(captured.json) && typeof captured.json["unique_code"] === "string") return captured.json["unique_code"] as string;
  return undefined;
}

/** Create, listen and return a mock benchmark server bound to 127.0.0.1:0. */
export async function createMockBenchmarkServer(opts: MockBenchmarkOptions = {}): Promise<MockBenchmarkServer> {
  const server = new MockBenchmarkServer(opts);
  await server.start();
  return server;
}

/** Convenience for callers that only need the raw list payload builder. */
export function buildListPayload(shape: ListShape, challenges: MockBenchmarkChallenge[], description?: string): unknown {
  const arr = clone(challenges);
  if (shape === "array") return arr;
  const wrapped: Record<string, unknown> = { [shape]: arr };
  if (description !== undefined) wrapped["description"] = description;
  return wrapped;
}
