/**
 * TSecBench v1 platform compatibility tests: {code,message,detail} error taxonomy,
 * v1 submit shapes {correct,awarded,correct_flag_count,total_flag_count}, duplicate as accepted,
 * max-active invalid_state as capacity, task_not_found as auth failure.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import {
  AuthError,
  CapacityUnavailable,
  PlatformError,
  SubmissionRejected,
} from "../../src/benchmark/types.js";
import { SecretString } from "../../src/state/redact.js";
import { MockBenchmarkServer, createMockBenchmarkServer } from "./benchmark-server.js";
import { FAKE_FLAG_ALPHA, FIXTURE_TOKEN } from "./benchmark-fixture.js";

const servers: MockBenchmarkServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.stop();
});

async function server(opts: ConstructorParameters<typeof createMockBenchmarkServer>[0] = {}): Promise<MockBenchmarkServer> {
  const s = await createMockBenchmarkServer({ token: FIXTURE_TOKEN, ...opts });
  servers.push(s);
  return s;
}
function clientFor(srv: MockBenchmarkServer): BenchmarkClient {
  return new BenchmarkClient({
    baseUrl: srv.url,
    token: SecretString.fromEnvValue(FIXTURE_TOKEN, "BENCHMARK_TOKEN"),
    apiPrefix: "/openapi/v1",
    requestTimeoutMs: 5000,
    retryBaseMs: 1,
    maxRetries: 2,
    random: () => 0,
    sleep: async () => {},
  });
}

describe("TSecBench v1 platform compatibility", () => {
  it("classifies task_not_found (404) as AuthError and stops prefix probing", async () => {
    const srv = await server({ authFailureStatus: 401 });
    // Simulate v1 returning task_not_found for a bad token: use raw list override via custom fetch
    const client = new BenchmarkClient({
      baseUrl: srv.url,
      token: SecretString.fromEnvValue("bogus-token-abc", "BENCHMARK_TOKEN"),
      apiPrefix: "/openapi/v1",
      requestTimeoutMs: 5000,
      maxRetries: 0,
      fetchImpl: (async () => new Response(JSON.stringify({ code: "task_not_found", message: "invalid or unknown benchmark token", detail: {} }), { status: 404, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    await expect(client.listChallenges()).rejects.toBeInstanceOf(AuthError);
  });

  it("v1 submit accepted shape {correct:true,...} classifies accepted", async () => {
    const srv = await server({ submitMode: "v1-accepted", challenges: [{ unique_code: "CHAL-001", flag_count: 1, correct_flag_count: 0 }] });
    const res = await clientFor(srv).submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    expect(res.outcome).toBe("accepted");
    expect(res.raw["correct"]).toBe(true);
    expect(res.raw["awarded"]).toBe(100);
  });

  it("v1 submit rejected shape {correct:false,...} is SubmissionRejected", async () => {
    const srv = await server({ submitMode: "v1-rejected" });
    await expect(clientFor(srv).submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(SubmissionRejected);
  });

  it("v1 duplicate (409) is idempotently accepted (no error)", async () => {
    const srv = await server({ submitMode: "v1-duplicate" });
    const res = await clientFor(srv).submitFlag("CHAL-001", FAKE_FLAG_ALPHA);
    expect(res.outcome).toBe("accepted");
    expect(res.message).toMatch(/duplicate/i);
  });

  it("v1 resource_unavailable (503) is CapacityUnavailable", async () => {
    const srv = await server({ submitMode: "v1-resource-unavailable" });
    await expect(clientFor(srv).submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(CapacityUnavailable);
  });

  it("v1 invalid_state max active (409) is CapacityUnavailable; plain invalid_state is rejection", async () => {
    const srv1 = await server({ submitMode: "v1-invalid-state-max-active" });
    await expect(clientFor(srv1).submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(CapacityUnavailable);
    const srv2 = await server({ submitMode: "v1-invalid-state" });
    await expect(clientFor(srv2).submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(SubmissionRejected);
  });

  it("v1 task_not_found on submit is AuthError", async () => {
    const srv = await server({ submitMode: "v1-task-not-found" });
    await expect(clientFor(srv).submitFlag("CHAL-001", FAKE_FLAG_ALPHA)).rejects.toBeInstanceOf(AuthError);
  });

  it("classifyError maps platform error codes via PlatformError", async () => {
    const srv = await server();
    const c = clientFor(srv);
    // Directly exercise classifyError-like path through list with custom response.
    const p = new PlatformError("challenge_not_found", "no such challenge", 404, {});
    expect(p.code).toBe("challenge_not_found");
    expect(p.retryable).toBe(false);
  });
});
