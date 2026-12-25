/**
 * Contract tests for BenchmarkClient against the local mock benchmark server.
 * Covers CONTRACTS §3.2/§3.3 and §7 scenario 4: prefix fallback, list shapes/aliases,
 * start retries/capacity, submit outcomes/auth, close failure, response-size cap.
 * Offline, deterministic, fake token only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import {
  AuthError,
  CapacityUnavailable,
  ContractError,
  SubmissionAmbiguous,
  SubmissionRejected,
} from "../../src/benchmark/types.js";
import { SecretString } from "../../src/state/redact.js";
import {
  DEFAULT_MOCK_TOKEN,
  MockBenchmarkServer,
  createMockBenchmarkServer,
  type MockBenchmarkOptions,
} from "./benchmark-server.js";
import {
  ALIAS_CHALLENGES,
  EXPECTED_ALIAS,
  EXPECTED_V1_FIRST,
  FAKE_FLAG_ALPHA,
  FIXTURE_TOKEN,
  V1_CHALLENGES,
} from "./benchmark-fixture.js";

const servers: MockBenchmarkServer[] = [];

async function server(opts: MockBenchmarkOptions = {}): Promise<MockBenchmarkServer> {
  const s = await createMockBenchmarkServer(opts);
  servers.push(s);
  return s;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.stop();
  }
});

function fakeToken(value: string = FIXTURE_TOKEN): SecretString {
  return SecretString.fromEnvValue(value, "BENCHMARK_TOKEN");
}

function makeClient(
  srv: MockBenchmarkServer,
  overrides: Partial<ConstructorParameters<typeof BenchmarkClient>[0]> & { sleeps?: number[] } = {},
): { client: BenchmarkClient; sleeps: number[] } {
  const sleeps = overrides.sleeps ?? [];
  const { sleeps: _ignored, ...rest } = overrides;
  const client = new BenchmarkClient({
    baseUrl: srv.url,
    token: fakeToken(srv.options.token ?? DEFAULT_MOCK_TOKEN),
    apiPrefix: "/openapi/v1",
    requestTimeoutMs: 5_000,
    retryBaseMs: 10,
    maxRetries: 4,
    random: () => 0,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    ...rest,
  });
  return { client, sleeps };
}

// ---------------------------------------------------------------------------- prefix fallback

describe("BenchmarkClient prefix probing", () => {
  it("falls back from configured /openapi/v1 (404) to /openapi and uses it for list", async () => {
    const srv = await server({ prefix: "/openapi", challenges: [...V1_CHALLENGES] });
    const { client, sleeps } = makeClient(srv, { apiPrefix: "/openapi/v1" });

    const probe = await client.probePrefix();
    expect(probe.ok).toBe(true);
    expect(probe.prefix).toBe("/openapi");
    expect(probe.results.map((r) => [r.prefix, r.ok, r.status])).toEqual([
      ["/openapi/v1", false, 404],
      ["/openapi/v2", false, 404],
      ["/openapi", true, 200],
    ]);
    expect(srv.listRequests.map((r) => r.path)).toEqual([
      "/openapi/v1/challenges",
      "/openapi/v2/challenges",
      "/openapi/challenges",
    ]);
    expect(client.activePrefix).toBe("/openapi");

    const list = await client.listChallenges();
    expect(list.challenges.map((c) => c.uniqueCode)).toEqual(["CHAL-001", "CHAL-002", "CHAL-003"]);
    expect(sleeps).toEqual([]); // no retry sleeps during prefix probing
  });

  it("stops prefix fallback at an auth failure (401) without trying further prefixes", async () => {
    const srv = await server({ prefix: "/openapi", challenges: [...V1_CHALLENGES] });
    // Client sends a token the server does not accept.
    const { client } = makeClient(srv, {
      apiPrefix: "/openapi/v1",
      token: fakeToken("wrong-token-1111111111111111"),
    });

    await expect(client.probePrefix()).rejects.toBeInstanceOf(AuthError);
    expect(srv.listRequests).toHaveLength(1);
    expect(srv.listRequests[0]!.path).toBe("/openapi/v1/challenges");
    expect(srv.authFailures).toHaveLength(1);
    // Token never appears in the URL or error.
    expect(srv.listRequests[0]!.url).not.toContain("wrong-token");
    expect(srv.listRequests[0]!.url).not.toContain(FIXTURE_TOKEN);
  });

  it("returns ok=false when all prefixes 404", async () => {
    const srv = await server({ prefix: "/somewhere-else", challenges: [...V1_CHALLENGES] });
    const { client } = makeClient(srv, { apiPrefix: "/openapi/v1" });
    const probe = await client.probePrefix();
    expect(probe.ok).toBe(false);
    expect(probe.results.map((r) => r.status)).toEqual([404, 404, 404]);
    expect(client.activePrefix).toBe("/openapi/v1");
  });
});

// ---------------------------------------------------------------------------- list shapes & aliases

describe("BenchmarkClient list normalization", () => {
  for (const shape of ["array", "challenges", "tasks", "data"] as const) {
    it(`accepts list shape ${shape}`, async () => {
      const srv = await server({ listShape: shape, challenges: [...V1_CHALLENGES], description: "Batch description" });
      const { client } = makeClient(srv);
      const list = await client.listChallenges();
      expect(list.rawShape).toBe(shape);
      expect(list.challenges).toHaveLength(3);
      expect(list.challenges[0]).toEqual(EXPECTED_V1_FIRST);
      // Top-level description fallback for entries without their own description (object shapes only).
      if (shape !== "array") {
        expect(list.challenges[1]!.descriptionText).toBe("Batch description");
      }
      // Unknown fields preserved in rawPublic.
      expect(list.challenges[1]!.rawPublic["extra_unknown"]).toEqual({ nested: [1, 2, 3] });
      expect(list.challenges[0]!.rawPublic["difficulty"]).toBe("easy");
    });
  }

  it("maps field aliases, preserves unknown fields, and flags odd address shapes", async () => {
    const srv = await server({
      listShape: "challenges",
      challenges: [...ALIAS_CHALLENGES],
      description: "Top-level fallback description",
    });
    const { client } = makeClient(srv);
    const list = await client.listChallenges();
    expect(list.challenges).toHaveLength(4);
    for (let i = 0; i < EXPECTED_ALIAS.length; i++) {
      const exp = EXPECTED_ALIAS[i]!;
      const got = list.challenges[i]!;
      for (const [k, v] of Object.entries(exp)) {
        expect((got as unknown as Record<string, unknown>)[k], `field ${k} of ${exp.uniqueCode}`).toEqual(v);
      }
    }
    // Unknown field preserved.
    expect(list.challenges[0]!.rawPublic["custom_field"]).toBe("preserved");
    // Odd address object kept in rawPublic + marked for inspection.
    expect(list.challenges[3]!.rawPublic["container_addr"]).toEqual({ weird_shape: true, foo: "bar" });
    expect(list.challenges[3]!.addressNeedsInspection).toBe(true);
  });

  it("throws ContractError with field path only when unique code is missing", async () => {
    const srv = await server({ listRaw: [{ name: "no code here", secret_body_marker: "SHOULD_NOT_LEAK" }] });
    const { client } = makeClient(srv);
    let err: unknown;
    try {
      await client.listChallenges();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    const msg = (err as Error).message;
    expect(msg).toContain("path=$[0].unique_code");
    expect(msg).not.toContain("SHOULD_NOT_LEAK");
    expect(msg).not.toContain("no code here");
  });

  it("throws ContractError when the challenge array is missing or payload is not a list", async () => {
    const s1 = await server({ listRaw: { foo: "bar", token: "secret-token-value" } });
    const c1 = makeClient(s1).client;
    await expect(c1.listChallenges()).rejects.toThrow(/missing challenge array/);

    const s2 = await server({ listRaw: "not-an-object" });
    const c2 = makeClient(s2).client;
    let err: unknown;
    try {
      await c2.listChallenges();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as Error).message).toContain("type=string");
    expect((err as Error).message).not.toContain("not-an-object");

    const s3 = await server({ listRaw: [{ name: "entry is missing code" }, 42] });
    const c3 = makeClient(s3).client;
    await expect(c3.listChallenges()).rejects.toThrow(/path=\$\[0\]/);
  });

  it("fails with ContractError (not raw body) on non-JSON list response", async () => {
    const srv = await server({ listBodyOverride: "<html>not json SECRET_BODY</html>" });
    const { client } = makeClient(srv);
    let err: unknown;
    try {
      await client.listChallenges();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as Error).message).toContain("not valid JSON");
    expect((err as Error).message).not.toContain("SECRET_BODY");
  });
});

// ---------------------------------------------------------------------------- start

describe("BenchmarkClient startChallenge", () => {
  it("treats a non-empty address as success even on HTTP 202", async () => {
    const srv = await server({ startStatus: 202, startAddress: "127.0.0.1:4000" });
    const { client, sleeps } = makeClient(srv);
    const res = await client.startChallenge("CHAL-001");
    expect(res.uniqueCode).toBe("CHAL-001");
    expect(res.addresses).toEqual(["127.0.0.1:4000"]);
    expect(res.containerStatus).toBe("running");
    expect(srv.startRequests).toHaveLength(1);
    expect(srv.startRequests[0]!.method).toBe("POST");
    expect(srv.startRequests[0]!.path).toBe("/openapi/v1/challenges/start");
    expect(srv.startRequests[0]!.query["unique_code"]).toBe("CHAL-001");
    expect(srv.startRequests[0]!.headers["benchmark_token"]).toBe(FIXTURE_TOKEN);
    expect(sleeps).toEqual([]);
  });

  it("accepts http(s):// and array addresses from the start response", async () => {
    const s1 = await server({ startAddress: "http://127.0.0.1:18080" });
    const r1 = await makeClient(s1).client.startChallenge("CHAL-001");
    expect(r1.addresses).toEqual(["http://127.0.0.1:18080"]);

    const s2 = await server({ startAddress: ["127.0.0.1:7000", "http://127.0.0.1:7001"] });
    const r2 = await makeClient(s2).client.startChallenge("CHAL-001");
    expect(r2.addresses).toEqual(["127.0.0.1:7000", "http://127.0.0.1:7001"]);
  });

  it("retries 429, max-active text, and empty address with backoff, then succeeds", async () => {
    const srv = await server({
      startFailures: [
        { mode: "http_429", retryAfterSeconds: 1 },
        { mode: "max_active" },
        { mode: "empty_address" },
      ],
      startAddress: "127.0.0.1:9999",
    });
    const { client, sleeps } = makeClient(srv, { retryBaseMs: 10, maxRetries: 4 });
    const res = await client.startChallenge("CHAL-001");
    expect(res.addresses).toEqual(["127.0.0.1:9999"]);
    expect(srv.startRequests).toHaveLength(4);
    // Retry-After honored (1s), then exponential backoff: 10*2^1 = 20, 10*2^2 = 40 (jitter 0).
    expect(sleeps).toEqual([1000, 20, 40]);
  });

  it("throws CapacityUnavailable after exhausting retries on persistent empty address", async () => {
    const srv = await server({ startFailures: Array.from({ length: 10 }, () => ({ mode: "empty_address" as const })) });
    const { client, sleeps } = makeClient(srv, { retryBaseMs: 10, maxRetries: 2 });
    await expect(client.startChallenge("CHAL-001")).rejects.toBeInstanceOf(CapacityUnavailable);
    expect(srv.startRequests).toHaveLength(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("does not retry an auth failure (401) on start", async () => {
    const srv = await server({ prefix: "/openapi/v1" });
    const { client, sleeps } = makeClient(srv, { token: fakeToken("bad-token-2222222222222222") });
    await expect(client.startChallenge("CHAL-001")).rejects.toBeInstanceOf(AuthError);
    expect(srv.startRequests).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(srv.authFailures).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------- submit

describe("BenchmarkClient submitFlag", () => {
  it("sends the frozen submit request shape and classifies explicit acceptance", async () => {
    const srv = await server({ submitMode: "explicit-accepted" });
    const { client } = makeClient(srv);
    const res = await client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    expect(res.outcome).toBe("accepted");
    expect(res.requestId).toBe("mock-req-1");
    expect(res.raw["correct"]).toBe(true);

    expect(srv.submitRequests).toHaveLength(1);
    const req = srv.submitRequests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/openapi/v1/challenges/submit");
    expect(req.json).toEqual({ unique_code: "CHAL-001", flag: FAKE_FLAG_ALPHA });
    expect(req.headers["benchmark_token"]).toBe(FIXTURE_TOKEN);
    expect(req.headers["accept"]).toBe("application/json");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(String(req.headers["user-agent"])).toMatch(/^Arona\/\d+\.\d+\.\d+$/);
    // Token never in URL; flag never in URL (body only).
    expect(req.url).not.toContain(FIXTURE_TOKEN);
    expect(req.url).not.toContain(FAKE_FLAG_ALPHA);
    expect(req.url).toBe("/openapi/v1/challenges/submit");
    // GET list requests never carry a body/content-type.
    expect(srv.listRequests).toHaveLength(0);
  });

  it("classifies explicit rejection (HTTP 200 correct=false) as SubmissionRejected", async () => {
    const srv = await server({ submitMode: "rejected" });
    const { client } = makeClient(srv);
    let err: unknown;
    try {
      await client.submitFlag("CHAL-001", "flag{not-the-answer}");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SubmissionRejected);
    expect((err as SubmissionRejected).responseJson["correct"]).toBe(false);
    expect((err as Error).message).not.toContain(FIXTURE_TOKEN);
    expect((err as Error).message).not.toContain("flag{not-the-answer}");
    expect(srv.submitRequests).toHaveLength(1);
  });

  it("classifies error-text rejection (HTTP 400 wrong flag) as SubmissionRejected", async () => {
    const srv = await server({ submitMode: "rejected-error" });
    const { client } = makeClient(srv);
    await expect(client.submitFlag("CHAL-001", "flag{not-the-answer}")).rejects.toBeInstanceOf(SubmissionRejected);
  });

  it("returns ambiguous for unknown-field success shapes", async () => {
    const srv = await server({ submitMode: "ambiguous" });
    const { client } = makeClient(srv);
    const res = await client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    expect(res.outcome).toBe("ambiguous");
    expect(res.raw["status"]).toBe("queued");
  });

  it("throws SubmissionAmbiguous on HTTP 5xx", async () => {
    const srv = await server({ submitMode: "ambiguous-http-500" });
    const { client } = makeClient(srv);
    await expect(client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(SubmissionAmbiguous);
    expect(srv.submitRequests).toHaveLength(1);
  });

  it("throws AuthError on 401 and never retries", async () => {
    const srv = await server({ submitMode: "auth" });
    const { client } = makeClient(srv);
    let err: unknown;
    try {
      await client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuthError);
    expect(srv.submitRequests).toHaveLength(1);
    expect((err as Error).message).not.toContain(FIXTURE_TOKEN);
    expect(JSON.stringify(err)).not.toContain(FIXTURE_TOKEN);
    if (err instanceof Error && err.stack) expect(err.stack).not.toContain(FIXTURE_TOKEN);
  });

  it("throws CapacityUnavailable on 429 with Retry-After", async () => {
    const srv = await server({ submitMode: "rate-limited" });
    const { client } = makeClient(srv);
    let err: unknown;
    try {
      await client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CapacityUnavailable);
    expect((err as CapacityUnavailable).retryAfterMs).toBe(1000);
  });

  it("never places the token in any request URL", async () => {
    const srv = await server({ challenges: [...V1_CHALLENGES] });
    const { client } = makeClient(srv);
    await client.probePrefix();
    await client.listChallenges();
    await client.startChallenge("CHAL-001");
    await client.closeChallenge("CHAL-001");
    expect(srv.requests.length).toBeGreaterThan(0);
    for (const r of srv.requests) {
      expect(r.url).not.toContain(FIXTURE_TOKEN);
      expect(r.url).not.toContain(encodeURIComponent(FIXTURE_TOKEN));
    }
    // Every request carried the header.
    expect(srv.authFailures).toHaveLength(0);
    for (const r of srv.requests) expect(r.headers["benchmark_token"]).toBe(FIXTURE_TOKEN);
  });
});

// ---------------------------------------------------------------------------- close

describe("BenchmarkClient closeChallenge", () => {
  it("records a close failure without throwing", async () => {
    const srv = await server({ closeMode: "error" });
    const { client } = makeClient(srv);
    const res = await client.closeChallenge("CHAL-001");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(500);
    expect(res.error).toContain("close_failed");
    expect(srv.closeRequests).toHaveLength(1);
    expect(srv.closeRequests[0]!.query["unique_code"]).toBe("CHAL-001");
    expect(srv.closeRequests[0]!.headers["benchmark_token"]).toBe(FIXTURE_TOKEN);
  });

  it("returns ok=true with parsed raw body on success and issues exactly one request per call", async () => {
    const srv = await server({ closeMode: "ok" });
    const { client } = makeClient(srv);
    const res = await client.closeChallenge("CHAL-002");
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.raw).toEqual({ closed: true, unique_code: "CHAL-002" });
    expect(srv.closeRequests).toHaveLength(1);
    await client.closeChallenge("CHAL-003");
    expect(srv.closeRequests).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------- response size cap

describe("BenchmarkClient response size cap", () => {
  it("fails with ContractError when the list body exceeds maxResponseBytes", async () => {
    const pad = "x".repeat(5000);
    const srv = await server({ listBodyOverride: JSON.stringify({ challenges: [], pad }) });
    const { client } = makeClient(srv, { maxResponseBytes: 1024 });
    let err: unknown;
    try {
      await client.listChallenges();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContractError);
    expect((err as Error).message).toContain("exceeded limit");
    expect((err as Error).message).toContain("limit=1024");
    expect((err as Error).message).not.toContain("xxxx");
  });

  it("fails with ContractError when a start response exceeds maxResponseBytes", async () => {
    const pad = "y".repeat(5000);
    const srv = await server({ startExtra: { pad } });
    const { client } = makeClient(srv, { maxResponseBytes: 1024 });
    await expect(client.startChallenge("CHAL-001")).rejects.toBeInstanceOf(ContractError);
  });

  it("does not fail when the body is within the limit", async () => {
    const srv = await server({ challenges: [...V1_CHALLENGES] });
    const { client } = makeClient(srv, { maxResponseBytes: 64 * 1024 });
    const list = await client.listChallenges();
    expect(list.challenges).toHaveLength(3);
  });

  it("never treats an oversized submit response as accepted (SubmissionAmbiguous)", async () => {
    const srv = await server({ submitMode: "oversize", oversizeBytes: 4096 });
    const { client } = makeClient(srv, { maxResponseBytes: 1024 });
    await expect(client.submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(SubmissionAmbiguous);
    expect(srv.submitRequests).toHaveLength(1);
  });
});

describe("BenchmarkClient base URL embedding prefix", () => {
  it("does not duplicate /openapi/v1 when base URL already ends with it", async () => {
    const srv = await server({ prefix: "/openapi/v1", challenges: [...V1_CHALLENGES] });
    const c = new BenchmarkClient({
      baseUrl: `${srv.url}/openapi/v1`,
      token: fakeToken(FIXTURE_TOKEN),
      apiPrefix: "/openapi/v1",
      requestTimeoutMs: 5000,
      retryBaseMs: 1,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {},
    });
    const probe = await c.probePrefix();
    expect(probe.ok).toBe(true);
    expect(probe.prefix).toBe("");
    const list = await c.listChallenges();
    expect(list.challenges.length).toBeGreaterThan(0);
    expect(srv.requests[0]!.path).toBe("/openapi/v1/challenges");
  });

  it("falls back to root-based /openapi/v2 or /openapi when embedded prefix is 404", async () => {
    const srv = await server({ prefix: "/openapi/v1" });
    const calls: string[] = [];
    const fakeFetch = (async (url: string) => {
      calls.push(new URL(url).pathname);
      if (calls.length === 1) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify([{ unique_code: "X", is_completed: false }]), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const c = new BenchmarkClient({
      baseUrl: `${srv.url}/openapi/v1`,
      token: fakeToken(FIXTURE_TOKEN),
      apiPrefix: "/openapi/v1",
      requestTimeoutMs: 5000,
      retryBaseMs: 1,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: fakeFetch,
    });
    const probe = await c.probePrefix();
    expect(probe.ok).toBe(true);
    expect(probe.prefix).toBe("/openapi/v2");
    expect(calls[0]).toBe("/openapi/v1/challenges");
    expect(calls[1]).toBe("/openapi/v2/challenges");
  });
});
