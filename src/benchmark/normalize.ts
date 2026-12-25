import { ContractError } from "./types.js";
import type { JsonObject, NormalizedChallenge, SubmitOutcome } from "./types.js";
import type { JsonValue } from "../types.js";

const MAX_STRING_LEN = 64 * 1024;
const MAX_DEPTH = 8;
const MAX_ARRAY_LEN = 500;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Bound depth and string lengths; preserve unknown fields. Never copies auth headers because responses are not auth. */
export function boundJson(value: unknown, depth = 0): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}…[truncated]` : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return "[max-depth]";
  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ARRAY_LEN).map((v) => boundJson(v, depth + 1));
    if (value.length > MAX_ARRAY_LEN) head.push(`[truncated ${value.length - MAX_ARRAY_LEN} items]`);
    return head;
  }
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(token|api[_-]?key|secret|password|authorization|cookie)/i.test(k)) continue;
      out[k] = boundJson(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function toBoundObject(value: unknown): JsonObject {
  const b = boundJson(value);
  return isObject(b) ? (b as JsonObject) : {};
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

/** Accept a scalar or array of addresses; keep raw form and flag unusual shapes. */
function extractAddresses(value: unknown): { addresses: string[]; needsInspection: boolean } {
  const out: string[] = [];
  let needsInspection = false;
  const add = (v: unknown): void => {
    if (typeof v === "string") {
      const s = v.trim();
      if (s.length > 0) out.push(s);
    } else if (typeof v === "number") {
      out.push(String(v));
    } else if (Array.isArray(v)) {
      for (const item of v) add(item);
    } else if (isObject(v)) {
      // Common address object shapes, e.g. {host, port} or {ip, port} or {url}
      const url = pickString(v, ["url", "uri", "address", "endpoint"]);
      const host = pickString(v, ["host", "hostname", "ip"]);
      const port = pickNumber(v, ["port"]);
      if (url) {
        out.push(url);
      } else if (host) {
        out.push(port !== null ? `${host}:${port}` : host);
      } else {
        needsInspection = true;
      }
    } else if (v !== null && v !== undefined) {
      needsInspection = true;
    }
  };
  add(value);
  return { addresses: out, needsInspection };
}

function normalizeOne(item: unknown, index: number, topLevel: Record<string, unknown>): NormalizedChallenge {
  if (!isObject(item)) {
    throw new ContractError("challenge entry is not an object", `path=$[${index}] type=${item === null ? "null" : typeof item}`);
  }
  const uniqueCode = pickString(item, ["unique_code", "uniqueCode", "id", "task_id", "taskId"]);
  if (!uniqueCode) {
    throw new ContractError("challenge missing unique code", `path=$[${index}].unique_code`);
  }
  const name = pickString(item, ["name", "title", "challenge_name"]);
  const descriptionText =
    pickString(item, ["description", "description_text", "desc", "content", "instructions", "task_description"]) ??
    pickString(topLevel, ["description"]);
  const rawPublic = toBoundObject(item);
  const isCompleted = pickBool(item, ["is_completed", "isCompleted", "completed"]);
  const flagsTotal = pickNumber(item, ["flag_count", "total_flags", "flags_total", "flag_total", "flags_count"]);
  const flagsCorrect = pickNumber(item, ["correct_flag_count", "correct_flags", "flags_correct", "correct_count", "solved_flag_count"]);

  let containerStatus: string | null = null;
  const cs = item["container_status"] ?? item["containerStatus"];
  if (typeof cs === "string" && cs.length > 0) containerStatus = cs;
  else if (isObject(cs)) containerStatus = pickString(cs, ["status", "state"]) ?? null;
  else if (typeof cs === "number") containerStatus = String(cs);

  const addrValue = item["container_addr"] ?? item["container_address"] ?? item["addresses"] ?? item["address"] ?? item["containerAddr"];
  const { addresses, needsInspection } = extractAddresses(addrValue);

  return {
    uniqueCode,
    ...(name !== undefined ? { name } : {}),
    ...(descriptionText !== undefined ? { descriptionText } : {}),
    rawPublic,
    isCompleted,
    flagsTotal,
    flagsCorrect,
    containerStatus,
    addresses,
    ...(needsInspection ? { addressNeedsInspection: true } : {}),
  };
}

/**
 * Normalize a list response in any accepted shape:
 *   [...] | {challenges: [...]} | {tasks: [...]} | {data: [...]} | {data: {challenges: [...]}}
 * Unknown top-level fields are preserved on each rawPublic via the challenge's own object only.
 */
export function normalizeChallengeList(payload: unknown): {
  challenges: NormalizedChallenge[];
  rawShape: "array" | "challenges" | "tasks" | "data" | "unknown";
} {
  if (Array.isArray(payload)) {
    return { challenges: payload.map((item, i) => normalizeOne(item, i, {})), rawShape: "array" };
  }
  if (!isObject(payload)) {
    throw new ContractError("list response is neither array nor object", `type=${payload === null ? "null" : typeof payload}`);
  }
  let arr: unknown[] | undefined;
  let rawShape: "array" | "challenges" | "tasks" | "data" | "unknown" = "unknown";
  if (Array.isArray(payload["challenges"])) {
    arr = payload["challenges"] as unknown[];
    rawShape = "challenges";
  } else if (Array.isArray(payload["tasks"])) {
    arr = payload["tasks"] as unknown[];
    rawShape = "tasks";
  } else if (Array.isArray(payload["data"])) {
    arr = payload["data"] as unknown[];
    rawShape = "data";
  } else if (isObject(payload["data"])) {
    const data = payload["data"] as Record<string, unknown>;
    if (Array.isArray(data["challenges"])) {
      arr = data["challenges"] as unknown[];
      rawShape = "challenges";
    } else if (Array.isArray(data["tasks"])) {
      arr = data["tasks"] as unknown[];
      rawShape = "data";
    } else if (Array.isArray(data["list"])) {
      arr = data["list"] as unknown[];
      rawShape = "data";
    }
  }
  if (!arr) {
    throw new ContractError("list response missing challenge array", "expected array or challenges/tasks/data");
  }
  const challenges = arr.map((item, i) => normalizeOne(item, i, payload));
  return { challenges, rawShape };
}

/** Normalize a single challenge (e.g. from a start response). */
export function normalizeChallenge(item: unknown): NormalizedChallenge {
  return normalizeOne(item, 0, {});
}

/** Normalize addresses from a start response. Empty array = capacity/unavailable per contract. */
export function normalizeStartResponse(payload: unknown, uniqueCode: string): {
  addresses: string[];
  containerStatus: string | null;
  raw: JsonObject;
  needsInspection: boolean;
} {
  const raw = toBoundObject(payload);
  const obj = isObject(payload) ? payload : {};
  const inner = isObject(obj["data"]) ? (obj["data"] as Record<string, unknown>) : obj;
  const addrValue =
    inner["container_addr"] ?? inner["container_address"] ?? inner["addresses"] ?? inner["address"] ?? inner["containerAddr"] ?? inner["url"] ?? inner["target"];
  const { addresses, needsInspection } = extractAddresses(addrValue);
  let containerStatus: string | null = null;
  const cs = inner["container_status"] ?? inner["containerStatus"] ?? inner["status"];
  if (typeof cs === "string") containerStatus = cs;
  else if (isObject(cs)) containerStatus = pickString(cs, ["status", "state"]) ?? null;
  return { addresses, containerStatus, raw, needsInspection };
}

/**
 * Infer submit outcome from response body. Unknown shapes yield "ambiguous" (must verify via list).
 * Only explicit negative or positive signals classify; never guess.
 */
export function classifySubmitResponse(payload: unknown): { outcome: SubmitOutcome; message?: string; raw: JsonObject } {
  const raw = toBoundObject(payload);
  if (typeof payload !== "object" || payload === null) {
    return { outcome: "ambiguous", raw };
  }
  const obj = payload as Record<string, unknown>;
  const inner = isObject(obj["data"]) ? (obj["data"] as Record<string, unknown>) : obj;

  // Explicit success flags
  for (const k of ["correct", "is_correct", "accepted", "success", "ok", "solved"]) {
    if (typeof inner[k] === "boolean") {
      if (inner[k] === true) return { outcome: "accepted", message: pickString(inner, ["message", "msg", "detail"]), raw };
    }
  }
  // TSecBench v1 submit shape: {correct:false, awarded:0, correct_flag_count, total_flag_count, matched_flag_index}
  // Explicit boolean false for `correct`/`is_correct` means an authoritative rejection (never ambiguous).
  if (inner["correct"] === false || inner["is_correct"] === false) {
    return { outcome: "rejected", message: pickString(inner, ["message", "msg", "detail", "reason"]) ?? "flag rejected", raw };
  }
  // Explicit status/result strings
  for (const k of ["status", "result", "state", "verdict"]) {
    const v = inner[k];
    if (typeof v === "string") {
      const s = v.toLowerCase();
      if (["accepted", "correct", "success", "ok", "right", "solved", "passed"].includes(s)) {
        return { outcome: "accepted", message: pickString(inner, ["message", "msg", "detail"]), raw };
      }
      if (["rejected", "incorrect", "wrong", "failed", "fail", "error", "invalid", "not_correct"].includes(s)) {
        return { outcome: "rejected", message: pickString(inner, ["message", "msg", "detail", "reason"]), raw };
      }
    }
  }
  // Explicit error object/text (only if clearly wrong answer rather than transport)
  const err = inner["error"];
  if (typeof err === "string" && err.length > 0) {
    const s = err.toLowerCase();
    if (/wrong|incorrect|invalid|not\s*correct|reject|mismatch/.test(s)) {
      return { outcome: "rejected", message: err, raw };
    }
    if (/rate|limit|busy|timeout|unavailable|try again/.test(s)) {
      return { outcome: "ambiguous", message: err, raw };
    }
    return { outcome: "ambiguous", message: err, raw };
  }
  if (isObject(err)) {
    const et = `${String(err["type"] ?? "")} ${String(err["code"] ?? "")} ${String(err["message"] ?? "")}`.toLowerCase();
    if (/wrong|incorrect|invalid|not_correct|reject/.test(et)) {
      return { outcome: "rejected", message: String(err["message"] ?? ""), raw };
    }
  }
  // Message text hints. Negations are checked FIRST and are deliberately broad, so phrases
  // like "not accepted", "not correct", "unsuccessful", "denied", "mismatch" are never treated
  // as acceptance by the narrower positive patterns below.
  const msg = pickString(inner, ["message", "msg", "detail", "reason"]);
  if (msg) {
    const s = msg.toLowerCase();
    const negative =
      /\bnot[\s_-]*(?:the[\s_-]*)?(?:correct|accepted|valid|right|successful|solved|ok|found|matched?)\b|\bincorrect\b|\bwrong\b|\binvalid\b|\bunsuccessful\b|\bunaccepted\b|\brejected\b|\bfailed\b|\bdenied\b|\bmismatch(?:ed)?\b|\bfalse\b/;
    const positive = /\b(?:accepted|correct|success(?:ful)?|solved|passed|right)\b/;
    if (negative.test(s)) return { outcome: "rejected", message: msg, raw };
    if (positive.test(s)) return { outcome: "accepted", message: msg, raw };
  }
  // Explicit boolean false for "correct"
  if (inner["correct"] === false || inner["is_correct"] === false) return { outcome: "rejected", raw };
  return { outcome: "ambiguous", raw };
}

/** True when a capacity-style message appears in a start response body or error text. */
export function looksLikeCapacityError(text: string): boolean {
  return /max\s*active|maximum\s*active|no\s+available\s+slot|capacity|too\s+many\s+(active|running|tasks|containers)|slot\s*(full|unavailable|busy)|container\s+limit/i.test(
    text,
  );
}

/** True when a text suggests auth failure. */
export function looksLikeAuthError(text: string): boolean {
  return /unauthori[sz]ed|forbidden|invalid\s+token|token\s+(expired|invalid|missing)|authentication/i.test(text);
}

/** Metrics refresh: compare previous vs fresh flagsCorrect/isCompleted. */
export function inferRefreshedState(
  prev: NormalizedChallenge,
  fresh: NormalizedChallenge | undefined,
): { confirmedAccepted: boolean; completed: boolean; flagsCorrect: number | null } {
  if (!fresh) return { confirmedAccepted: false, completed: prev.isCompleted, flagsCorrect: prev.flagsCorrect };
  const prevCorrect = prev.flagsCorrect ?? 0;
  const freshCorrect = fresh.flagsCorrect ?? 0;
  return {
    confirmedAccepted: fresh.isCompleted || freshCorrect > prevCorrect,
    completed: fresh.isCompleted,
    flagsCorrect: fresh.flagsCorrect,
  };
}
