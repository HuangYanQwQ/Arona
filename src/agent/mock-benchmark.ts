/**
 * Minimal inline mock benchmark API server for mock-e2e (self-contained; no historical data).
 * Implements list / start / submit / close under a configurable prefix, validating the
 * BENCHMARK_TOKEN header. Never logs the token value.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";

export interface MockBenchmarkChallenge {
  uniqueCode: string;
  name: string;
  description: string;
  flag: string;
  labAddress: string;
  flagsTotal: number;
}

export interface MockBenchmarkServerOptions {
  token?: string;
  prefix?: string;
  tokenHeader?: string;
  challenges?: MockBenchmarkChallenge[];
}

export interface RecordedBenchmarkRequest {
  method: string;
  path: string;
  tokenPresent: boolean;
  tokenValid: boolean;
  body: unknown;
}

export interface MockBenchmarkServer {
  url: string;
  prefix: string;
  token: string;
  challenges: MockBenchmarkChallenge[];
  requests: RecordedBenchmarkRequest[];
  state: { started: string[]; closed: string[]; submits: Array<{ uniqueCode: string; flagHash: string; accepted: boolean }> };
  flagsCorrect(uniqueCode: string): number;
  stop(): Promise<void>;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (e) => reject(e));
  });
}

export async function createMockBenchmarkServer(opts: MockBenchmarkServerOptions = {}): Promise<MockBenchmarkServer> {
  const token = opts.token ?? `mock-bench-${randomBytes(12).toString("hex")}`;
  const prefix = (opts.prefix ?? "/openapi/v1").replace(/\/+$/, "");
  const tokenHeader = (opts.tokenHeader ?? "benchmark_token").toLowerCase();
  const challenges: MockBenchmarkChallenge[] = opts.challenges ?? [
    {
      uniqueCode: "mock_web_lab",
      name: "Generic Web Lab",
      description: "A self-hosted local lab with a single flag. Inspect the web service and retrieve the flag.",
      flag: `flag{mock_e2e_${randomBytes(6).toString("hex")}}`,
      labAddress: "",
      flagsTotal: 1,
    },
  ];
  // Per-challenge state.
  const correct = new Map<string, number>(challenges.map((c) => [c.uniqueCode, 0]));
  const started = new Set<string>();
  const requests: RecordedBenchmarkRequest[] = [];
  const state = { started: [] as string[], closed: [] as string[], submits: [] as Array<{ uniqueCode: string; flagHash: string; accepted: boolean }> };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = rawUrl.pathname.replace(/\/+$/, "") || "/";
      const bodyText = method === "POST" ? await readBody(req) : "";
      let body: unknown;
      if (bodyText) {
        try {
          body = JSON.parse(bodyText);
        } catch {
          body = null;
        }
      }
      const provided = req.headers[tokenHeader];
      const tokenPresent = typeof provided === "string" && provided.length > 0;
      const tokenValid = tokenPresent && provided === token;
      const rec: RecordedBenchmarkRequest = { method, path, tokenPresent, tokenValid, body: body ?? null };
      requests.push(rec);

      if (!tokenValid) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!path.startsWith(prefix)) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const suffix = path.slice(prefix.length) || "/";

      if (method === "GET" && suffix === "/challenges") {
        sendJson(res, 200, {
          challenges: challenges.map((c) => ({
            unique_code: c.uniqueCode,
            name: c.name,
            description: c.description,
            flag_count: c.flagsTotal,
            correct_flag_count: correct.get(c.uniqueCode) ?? 0,
            is_completed: (correct.get(c.uniqueCode) ?? 0) >= c.flagsTotal,
            container_status: started.has(c.uniqueCode) ? "running" : "stopped",
            container_addr: started.has(c.uniqueCode) ? [c.labAddress] : [],
          })),
        });
        return;
      }
      if (method === "POST" && suffix === "/challenges/start") {
        const code = rawUrl.searchParams.get("unique_code") ?? "";
        const ch = challenges.find((c) => c.uniqueCode === code);
        if (!ch) {
          sendJson(res, 404, { error: "unknown challenge" });
          return;
        }
        started.add(code);
        state.started.push(code);
        sendJson(res, 200, { unique_code: code, container_addr: [ch.labAddress], container_status: "running" });
        return;
      }
      if (method === "POST" && suffix === "/challenges/submit") {
        const b = (body ?? {}) as { unique_code?: unknown; flag?: unknown };
        const code = typeof b.unique_code === "string" ? b.unique_code : "";
        const flag = typeof b.flag === "string" ? b.flag : "";
        const ch = challenges.find((c) => c.uniqueCode === code);
        if (!ch) {
          sendJson(res, 400, { error: "unknown challenge" });
          return;
        }
        const accepted = flag === ch.flag;
        state.submits.push({ uniqueCode: code, flagHash: sha256Hex(`${code}\u0000${flag}`), accepted });
        if (accepted) {
          // Mark complete once a correct flag arrives.
          correct.set(code, ch.flagsTotal);
          sendJson(res, 200, { correct: true, message: "accepted", unique_code: code, correct_flag_count: correct.get(code) });
        } else {
          sendJson(res, 200, { correct: false, message: "wrong flag", unique_code: code, correct_flag_count: correct.get(code) ?? 0 });
        }
        return;
      }
      if (method === "POST" && suffix === "/challenges/close") {
        const code = rawUrl.searchParams.get("unique_code") ?? "";
        state.closed.push(code);
        sendJson(res, 200, { ok: true, unique_code: code });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    })().catch((e: unknown) => {
      try {
        if (!res.headersSent) sendJson(res, 500, { error: e instanceof Error ? e.message : "internal" });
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
  if (!addr || typeof addr === "string") throw new Error("mock benchmark failed to bind");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  let stopped = false;
  return {
    url: baseUrl,
    prefix,
    token,
    challenges,
    requests,
    state,
    flagsCorrect(code: string): number {
      return correct.get(code) ?? 0;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        try {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        } catch {
          /* ignore */
        }
      });
    },
  };
}

/** Minimal self-hosted web lab fixture (generic fake flag, no historical data). */
export interface MockWebLabServer {
  url: string;
  port: number;
  flag: string;
  stop(): Promise<void>;
}

export async function createMockWebLabServer(opts: { flag?: string } = {}): Promise<MockWebLabServer> {
  const flag = opts.flag ?? `flag{local_lab_${randomBytes(6).toString("hex")}}`;
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/" || path === "/index.html") {
      const html = `<!doctype html><html><head><title>Generic Web Lab</title></head><body><h1>Generic Web Lab</h1><p>A self-hosted test target.</p><a href="/flag.txt">notes</a></body></html>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-lab-name": "arona-web-lab", "x-lab-hint": "see robots.txt" });
      res.end(html);
      return;
    }
    if (path === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("User-agent: *\nDisallow: /flag.txt\n");
      return;
    }
    if (path === "/flag.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(`${flag}\n`);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock web lab failed to bind");
  let stopped = false;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    flag,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        try {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        } catch {
          /* ignore */
        }
      });
    },
  };
}

