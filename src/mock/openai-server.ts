/**
 * Deterministic mock OpenAI Chat Completions server (SSE streaming) for tests and mock-e2e.
 *
 * - Scriptable replies: text and/or tool calls per chat completion request.
 * - Records requests (headers with Authorization reduced to presence/scheme; raw body).
 * - Never logs or stores the API key value.
 * - Supports vision validation (image_url content), reasoning_content deltas, usage on final chunk.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface ScriptedToolCall {
  /** Tool call id; auto-generated when omitted (deterministic `call_<n>`). */
  id?: string;
  name: string;
  /** Arguments object (will be JSON-stringified) or raw JSON string. */
  arguments: Record<string, unknown> | string;
}

export type ScriptedReply =
  | {
      kind?: "text";
      text: string;
      reasoning?: string;
      model?: string;
      delayMs?: number;
      /** Non-200 HTTP status to return instead of a normal reply (error injection). */
      httpStatus?: number;
      /** Optional raw response body for the error response (e.g. a gateway HTML page). */
      httpBody?: string;
      /** Content-Type for httpBody (default text/html when httpBody is set, else application/json). */
      httpContentType?: string;
    }
  | {
      kind: "toolCalls";
      toolCalls: ScriptedToolCall[];
      text?: string;
      reasoning?: string;
      model?: string;
      delayMs?: number;
      httpStatus?: number;
      httpBody?: string;
      httpContentType?: string;
    };

export interface RecordedChatRequest {
  index: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** Never contains the credential value; `[REDACTED]` when a header was present. */
  authorizationPresent: boolean;
  authorizationScheme?: string;
  body: unknown;
  /** True when any message content array contains an image_url part. */
  hasImage: boolean;
  /** Number of image_url parts in the request. */
  imageCount: number;
  /** Model field from the request body. */
  model?: string;
  /** `reasoning_effort` field from the request body when present. */
  reasoningEffort?: string;
}

export interface MockOpenAIServerOptions {
  /**
   * Scripted replies. Either a queue consumed per request (index-based), or a function that
   * receives the recorded request and returns a reply (useful for routing parallel sessions).
   * When the queue is exhausted, `exhaustedReply` (default: a short stop text) is returned.
   */
  script: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>);
  /** Reply used when an array script is exhausted. */
  exhaustedReply?: ScriptedReply;
  /** When true, requests without image content get a 400 error (vision validation test). */
  requireVision?: boolean;
  /** Optional callback for each recorded request (must not log headers blindly). */
  onRequest?: (req: RecordedChatRequest) => void;
}

export interface MockOpenAIServer {
  /** Base URL to configure as LLM_API_BASE (e.g. http://127.0.0.1:PORT/v1). */
  url: string;
  port: number;
  requests: RecordedChatRequest[];
  /** Stop the server; resolves once closed. Idempotent. */
  stop(): Promise<void>;
}

const DONE = "data: [DONE]\n\n";

let globalServerCounter = 0;

function detectImages(body: unknown): { hasImage: boolean; imageCount: number } {
  let count = 0;
  const visitContent = (content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p["type"] === "image_url" || p["type"] === "image") count += 1;
    }
  };
  if (body && typeof body === "object") {
    const msgs = (body as { messages?: unknown }).messages;
    if (Array.isArray(msgs)) {
      for (const m of msgs) {
        if (m && typeof m === "object") visitContent((m as { content?: unknown }).content);
      }
    }
  }
  return { hasImage: count > 0, imageCount: count };
}

function sanitizeHeaders(raw: IncomingMessage["headers"]): { headers: Record<string, string>; authorizationPresent: boolean; authorizationScheme?: string } {
  const out: Record<string, string> = {};
  let authorizationPresent = false;
  let authorizationScheme: string | undefined;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const val = Array.isArray(v) ? v.join(", ") : v;
    if (k.toLowerCase() === "authorization") {
      authorizationPresent = true;
      const m = /^(\S+)\s+/.exec(val);
      authorizationScheme = m ? m[1] : "raw";
      // Never store the credential value.
      out[k] = "[REDACTED]";
      continue;
    }
    out[k] = val;
  }
  return { headers: out, authorizationPresent, ...(authorizationScheme ? { authorizationScheme } : {}) };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = 32 * 1024 * 1024;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (e) => reject(e));
  });
}

function sseChunk(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunkBase(id: string, model: string, created: number): Record<string, unknown> {
  return { id, object: "chat.completion.chunk", created, model };
}

function sendError(res: ServerResponse, status: number, message: string, type = "invalid_request_error"): void {
  const body = JSON.stringify({ error: { message, type, code: status } });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

async function streamReply(
  res: ServerResponse,
  reply: ScriptedReply,
  model: string,
  serverIndex: number,
  requestIndex: number,
): Promise<void> {
  const id = `chatcmpl-mock-${serverIndex}-${requestIndex}`;
  const created = Math.floor(Date.now() / 1000);
  const effectiveModel = reply.model ?? model;
  const usage = {
    prompt_tokens: 64,
    completion_tokens: 16,
    total_tokens: 80,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: reply.reasoning ? Math.max(1, reply.reasoning.length >> 2) : 0 },
  };
  const base = chunkBase(id, effectiveModel, created);

  // Role preamble chunk (OpenAI streaming starts with role).
  sseChunk(res, { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });

  if (reply.delayMs && reply.delayMs > 0) {
    // Allow a client abort to cancel while we wait.
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, reply.delayMs);
      t.unref?.();
      res.on("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (res.writableEnded || res.destroyed) return;
  }

  if (reply.reasoning) {
    // Emit reasoning in a couple of chunks.
    const mid = Math.max(1, Math.floor(reply.reasoning.length / 2));
    for (const part of [reply.reasoning.slice(0, mid), reply.reasoning.slice(mid)].filter((p) => p.length > 0)) {
      sseChunk(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: part }, finish_reason: null }] });
    }
  }

  let finishReason: "stop" | "tool_calls" = "stop";
  if (reply.kind === "toolCalls") {
    if (reply.text) {
      sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] });
    }
    finishReason = "tool_calls";
    reply.toolCalls.forEach((tc, i) => {
      const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
      const callId = tc.id ?? `call_${serverIndex}_${requestIndex}_${i + 1}`;
      sseChunk(res, {
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: i, id: callId, type: "function", function: { name: tc.name, arguments: args } }] },
            finish_reason: null,
          },
        ],
      });
    });
  } else {
    const text = reply.text ?? "";
    // Chunk the text in a few pieces (still deterministic).
    if (text.length > 0) {
      const pieces = text.length > 200 ? [text.slice(0, 100), text.slice(100, 200), text.slice(200)] : [text];
      for (const p of pieces) {
        if (p.length > 0) sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: p }, finish_reason: null }] });
      }
    }
  }

  // Final chunk with finish_reason + usage.
  sseChunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage });
  res.write(DONE);
  res.end();
}

function sendNonStream(res: ServerResponse, reply: ScriptedReply, model: string, serverIndex: number, requestIndex: number): void {
  const id = `chatcmpl-mock-${serverIndex}-${requestIndex}`;
  const effectiveModel = reply.model ?? model;
  const message: Record<string, unknown> = { role: "assistant", content: reply.kind === "toolCalls" ? (reply.text ?? null) : (reply.text ?? "") };
  if (reply.reasoning) message["reasoning_content"] = reply.reasoning;
  let finishReason: "stop" | "tool_calls" = "stop";
  if (reply.kind === "toolCalls") {
    finishReason = "tool_calls";
    message["tool_calls"] = reply.toolCalls.map((tc, i) => ({
      id: tc.id ?? `call_${serverIndex}_${requestIndex}_${i + 1}`,
      type: "function",
      function: { name: tc.name, arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments) },
    }));
  }
  const body = JSON.stringify({
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: effectiveModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: {
      prompt_tokens: 64,
      completion_tokens: 16,
      total_tokens: 80,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: reply.reasoning ? Math.max(1, reply.reasoning.length >> 2) : 0 },
    },
  });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** Create and start the mock server on 127.0.0.1 with an ephemeral port. */
export async function createMockOpenAIServer(script: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>), opts: MockOpenAIServerOptions | { script: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>); requireVision?: boolean; exhaustedReply?: ScriptedReply; onRequest?: (req: RecordedChatRequest) => void } = {} as never): Promise<MockOpenAIServer> {
  // Backward/alternative call style: createMockOpenAIServer({ script, ... }); support both.
  let scriptInput: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>);
  let options: MockOpenAIServerOptions;
  if (typeof script === "function" || Array.isArray(script)) {
    scriptInput = script;
    const o = (opts ?? {}) as Partial<MockOpenAIServerOptions>;
    options = {
      script: scriptInput,
      ...(o.requireVision !== undefined ? { requireVision: o.requireVision } : {}),
      ...(o.exhaustedReply ? { exhaustedReply: o.exhaustedReply } : {}),
      ...(o.onRequest ? { onRequest: o.onRequest } : {}),
    };
  } else {
    options = script as unknown as MockOpenAIServerOptions;
    scriptInput = options.script;
  }
  const serverIndex = ++globalServerCounter;
  const requests: RecordedChatRequest[] = [];
  let stopped = false;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const path = req.url ?? "/";
      if (method === "GET" && (path === "/health" || path === "/")) {
        const body = JSON.stringify({ ok: true });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
        return;
      }
      if (method !== "POST" || !path.split("?")[0]!.endsWith("/chat/completions")) {
        sendError(res, 404, "not found");
        return;
      }
      let raw: string;
      try {
        raw = await readBody(req);
      } catch (e) {
        sendError(res, 400, e instanceof Error ? e.message : "bad request");
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        sendError(res, 400, "invalid json");
        return;
      }
      const { headers, authorizationPresent, authorizationScheme } = sanitizeHeaders(req.headers);
      const { hasImage, imageCount } = detectImages(body);
      const b = body as { model?: string; stream?: boolean; reasoning_effort?: string; messages?: unknown };
      const rec: RecordedChatRequest = {
        index: requests.length,
        method,
        path,
        headers,
        authorizationPresent,
        ...(authorizationScheme ? { authorizationScheme } : {}),
        body,
        hasImage,
        imageCount,
        ...(typeof b.model === "string" ? { model: b.model } : {}),
        ...(typeof b.reasoning_effort === "string" ? { reasoningEffort: b.reasoning_effort } : {}),
      };
      requests.push(rec);
      try {
        options.onRequest?.(rec);
      } catch {
        /* ignore observer errors */
      }
      if (options.requireVision && !hasImage) {
        sendError(res, 400, "image content required but not present");
        return;
      }
      const index = rec.index;
      let reply: ScriptedReply;
      try {
        if (typeof scriptInput === "function") {
          reply = await scriptInput(rec, index);
        } else {
          reply = scriptInput[index] ?? options.exhaustedReply ?? { kind: "text", text: "No further scripted reply." };
        }
      } catch (e) {
        sendError(res, 500, `script error: ${e instanceof Error ? e.message : String(e)}`, "server_error");
        return;
      }
      if (reply.httpStatus && reply.httpStatus !== 200) {
        if (reply.httpBody !== undefined) {
          const contentType = reply.httpContentType ?? "text/html; charset=utf-8";
          res.writeHead(reply.httpStatus, { "content-type": contentType, "content-length": Buffer.byteLength(reply.httpBody) });
          res.end(reply.httpBody);
        } else {
          sendError(res, reply.httpStatus, "scripted error", "server_error");
        }
        return;
      }
      const model = rec.model ?? "mock-model";
      if (b.stream === false) {
        sendNonStream(res, reply, model, serverIndex, index);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      await streamReply(res, reply, model, serverIndex, index);
    })().catch((e: unknown) => {
      try {
        if (!res.headersSent) sendError(res, 500, e instanceof Error ? e.message : "internal error", "server_error");
        else res.end();
      } catch {
        /* ignore */
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock server failed to bind");
  const port = addr.port;
  const url = `http://127.0.0.1:${port}/v1`;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
      // Node 18.2+: terminate keep-alive connections so close resolves promptly.
      try {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        /* ignore */
      }
    });
  };

  return { url, port, requests, stop };
}

/** Convenience: return a function that always answers with a single stop text. */
export function staticScript(text: string): (req: RecordedChatRequest) => ScriptedReply {
  return () => ({ kind: "text", text });
}
