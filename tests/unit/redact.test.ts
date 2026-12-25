import { describe, it, expect } from "vitest";
import { Redactor, SecretString, REDACTED } from "../../src/state/redact.js";

describe("redactor", () => {
  it("scrubs registered secrets and URL-encoded variants", () => {
    const r = new Redactor();
    r.registerSecret("my-very-secret-value-1234");
    const out = r.redactString("token=my-very-secret-value-1234&x=1");
    expect(out).not.toContain("my-very-secret-value-1234");
    expect(out).toContain(REDACTED);
  });

  it("scrubs common accidental shapes", () => {
    const r = new Redactor();
    expect(r.redactString("Authorization: Bearer abcdefghijklmnop")).not.toContain("abcdefghijklmnop");
    expect(r.redactString("BENCHMARK_TOKEN: xyz1234567890")).not.toContain("xyz1234567890");
    expect(r.redactString("api_key=foobarbaz123")).not.toContain("foobarbaz123");
    expect(r.redactString("token sk-ant-api03-abcdefgh12345678")).toContain(REDACTED);
    expect(r.redactString("token ghp_abcdefghijklmnopqrstuvwxyz0123")).toContain(REDACTED);
  });

  it("redacts secret-named object keys and nested values", () => {
    const r = new Redactor();
    r.registerSecret("llm-key-1234567890");
    const v = r.redactValue({ nested: { apiKey: "anything", note: "contains llm-key-1234567890" }, list: ["llm-key-1234567890"] });
    expect(JSON.stringify(v)).not.toContain("llm-key-1234567890");
    expect((v as { nested: { apiKey: string } }).nested.apiKey).toBe(REDACTED);
  });

  it("keeps numeric token counters but masks secret-shaped string values", () => {
    const r = new Redactor();
    const v = r.redactValue({ usage: { inputTokens: 12, outputTokens: 34, token: "literal-secret" }, totalTokens: 46 });
    expect((v as { usage: { inputTokens: number; outputTokens: number; token: string }; totalTokens: number }).usage.inputTokens).toBe(12);
    expect((v as { usage: { outputTokens: number } }).usage.outputTokens).toBe(34);
    expect((v as { totalTokens: number }).totalTokens).toBe(46);
    expect((v as { usage: { token: string } }).usage.token).toBe(REDACTED);
  });

  it("does not scrub short strings", () => {
    const r = new Redactor();
    r.registerSecret("ab");
    expect(r.redactString("ab")).toBe("ab");
  });
});
