import { describe, it, expect } from "vitest";
import {
  normalizeChallengeList,
  normalizeStartResponse,
  classifySubmitResponse,
  looksLikeCapacityError,
  inferRefreshedState,
} from "../../src/benchmark/normalize.js";
import { ContractError } from "../../src/benchmark/types.js";

describe("benchmark normalize", () => {
  it("accepts array, {challenges}, {tasks}, {data} shapes", () => {
    const item = { unique_code: "A", is_completed: false };
    expect(normalizeChallengeList([item]).rawShape).toBe("array");
    expect(normalizeChallengeList({ challenges: [item] }).rawShape).toBe("challenges");
    expect(normalizeChallengeList({ tasks: [item] }).rawShape).toBe("tasks");
    expect(normalizeChallengeList({ data: [item] }).rawShape).toBe("data");
    expect(normalizeChallengeList({ data: { challenges: [item] } }).rawShape).toBe("challenges");
  });

  it("maps conservative aliases and preserves unknown fields", () => {
    const res = normalizeChallengeList({
      meta: { page: 1 },
      challenges: [
        {
          id: 42,
          name: "Demo",
          description: "do the thing",
          completed: "true",
          total_flags: 3,
          correct_flags: "1",
          container_status: { status: "running" },
          container_addr: ["h1:1", { host: "h2", port: 2 }],
          extra_domain_field: { nested: [1, 2, 3] },
          api_key: "should-not-be-copied",
        },
      ],
    });
    expect(res.challenges).toHaveLength(1);
    const c = res.challenges[0]!;
    expect(c.uniqueCode).toBe("42");
    expect(c.isCompleted).toBe(true);
    expect(c.flagsTotal).toBe(3);
    expect(c.flagsCorrect).toBe(1);
    expect(c.containerStatus).toBe("running");
    expect(c.addresses).toEqual(["h1:1", "h2:2"]);
    expect(c.rawPublic.extra_domain_field).toEqual({ nested: [1, 2, 3] });
    expect(c.rawPublic).not.toHaveProperty("api_key");
  });

  it("marks addressNeedsInspection rather than dropping odd address shapes", () => {
    const res = normalizeChallengeList([
      { unique_code: "B", container_addr: { mystery: true } },
      { unique_code: "C", container_addr: { url: "http://x:1" } },
    ]);
    expect(res.challenges[0]!.addressNeedsInspection).toBe(true);
    expect(res.challenges[0]!.addresses).toEqual([]);
    expect(res.challenges[1]!.addresses).toEqual(["http://x:1"]);
  });

  it("throws ContractError with field path on missing code or array", () => {
    try {
      normalizeChallengeList([{ name: "no code" }]);
      expect.fail("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ContractError);
      expect((e as ContractError).message).toContain("unique_code");
    }
    expect(() => normalizeChallengeList({ foo: [] })).toThrowError(ContractError);
    expect(() => normalizeChallengeList("nope")).toThrowError(ContractError);
  });

  it("normalizes start responses including nested data", () => {
    expect(normalizeStartResponse({ container_addr: "h:1" }, "x").addresses).toEqual(["h:1"]);
    expect(normalizeStartResponse({ data: { addresses: ["http://a"] } }, "x").addresses).toEqual(["http://a"]);
    expect(normalizeStartResponse({ container_addr: "" }, "x").addresses).toEqual([]);
  });

  it("classifies submit responses conservatively", () => {
    expect(classifySubmitResponse({ correct: true }).outcome).toBe("accepted");
    expect(classifySubmitResponse({ status: "wrong" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ error: "incorrect flag" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ result: { weird: 1 } }).outcome).toBe("ambiguous");
    expect(classifySubmitResponse({ ok: true }).outcome).toBe("accepted");
    expect(classifySubmitResponse({ message: "accepted!" }).outcome).toBe("accepted");
    // Negations must never be classified as acceptance.
    expect(classifySubmitResponse({ message: "not accepted" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ message: "not the correct flag" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ message: "candidate was not accepted" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ message: "unsuccessful attempt" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ message: "answer wrong, not accepted" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ message: "flag was not found in database" }).outcome).toBe("rejected");
    expect(classifySubmitResponse({ detail: "incorrect submission" }).outcome).toBe("rejected");
    expect(classifySubmitResponse(null).outcome).toBe("ambiguous");
    // explicit false
    expect(classifySubmitResponse({ correct: false }).outcome).toBe("rejected");
  });

  it("detects capacity/auth text", () => {
    expect(looksLikeCapacityError("max active reached")).toBe(true);
    expect(looksLikeCapacityError("no available slot")).toBe(true);
    expect(looksLikeCapacityError("wrong flag")).toBe(false);
  });

  it("infers refreshed state from list comparison", () => {
    const prev = normalizeChallengeList([{ unique_code: "x", correct_flag_count: 1, is_completed: false }]).challenges[0]!;
    const same = normalizeChallengeList([{ unique_code: "x", correct_flag_count: 1, is_completed: false }]).challenges[0]!;
    const up = normalizeChallengeList([{ unique_code: "x", correct_flag_count: 2, is_completed: true }]).challenges[0]!;
    expect(inferRefreshedState(prev, same).confirmedAccepted).toBe(false);
    expect(inferRefreshedState(prev, up)).toEqual({ confirmedAccepted: true, completed: true, flagsCorrect: 2 });
  });
});
