/**
 * Model-layer error classification for the commander recovery loop.
 *
 * Pi surfaces provider failures as an assistant message with `stopReason:"error"` and an
 * `errorMessage` string built by `formatProviderError(normalizeProviderError(...))`, e.g.:
 *   - `403 <html>...Cloudflare...</html>`            (gateway/WAF HTML page)
 *   - `401: {"message":"invalid api key",...}`       (permanent credential error)
 *   - `503: {"message":"service unavailable",...}`   (transient upstream failure)
 *   - `fetch failed: connect ECONNREFUSED ...`       (transport error, no status)
 *
 * Classification rules are generic (HTTP status + wording), never task-specific:
 *   - permanent: auth / bad request / quota / policy / not-found errors (never retried);
 *   - recoverable: 403 HTML gateway pages, 408/409/425/429, 5xx, transport resets/stream
 *     interruptions/timeouts and gateway "temporarily unavailable" wording.
 * Unknown errors default to permanent so an unexpected failure fails fast instead of spinning.
 */

export type ModelErrorClass = "recoverable" | "permanent";

export const MODEL_ERROR_UNRECOVERED = "MODEL_ERROR_UNRECOVERED";
export const MODEL_ERROR_UNRECOVERABLE = "MODEL_ERROR_UNRECOVERABLE";

/** Quota/billing/policy exhaustion: retrying the same request cannot succeed. */
const NON_RETRYABLE_PATTERNS: RegExp[] = [
  /insufficient[_\s-]?quota/i,
  /quota\s+exceeded/i,
  /out\s+of\s+budget/i,
  /\bbilling\b/i,
  /usage\s+limit\s+reached/i,
  /monthly\s+usage\s+limit/i,
  /subscription\s+.*\s+limit/i,
  /invalid[_\s-]?api[_\s-]?key/i,
  /forbidden_api_key/i,
  /api\s+key\s+(?:revoked|invalid|expired|disabled)/i,
  /incorrect\s+api\s+key/i,
  /api\s+key\s+not\s+valid/i,
  /no\s+api\s+key\s+for\s+provider/i,
  /authentication\s+(?:failed|error|required)/i,
  /unauthorized/i,
  /model_not_found/i,
  /model\s+not\s+found/i,
  /invalid\s+model/i,
  /context[_\s-]?length[_\s-]?exceeded/i,
  /maximum\s+context\s+length/i,
  /content[_\s-]?(?:policy|filter)/i,
  /request\s+too\s+large/i,
];

/** Transient transport/gateway/upstream wording (used when no HTTP status is present). */
const RECOVERABLE_PATTERNS: RegExp[] = [
  /overloaded/i,
  /server[_\s-]?busy/i,
  /high\s+demand/i,
  /at\s+capacity/i,
  /rate[_\s-]?limit/i,
  /too\s+many\s+requests/i,
  /temporarily\s+unavailable/i,
  /service\s+unavailable/i,
  /provider\s+returned\s+(?:an\s+)?error/i,
  /"type"\s*:\s*"api_error"/i,
  /internal\s+(?:server\s+)?error/i,
  /upstream/i,
  /stream\s+(?:was\s+)?interrupted/i,
  /http\/?2\s+stream\s+failed/i,
  /without\s+finish_reason/i,
  /ended\s+without/i,
  /stream\s+(?:ended|closed|disconnected)/i,
  /connection\s+(?:error|refused|lost|closed|reset)/i,
  /connection\s+to\s+the\s+provider\s+was\s+reset/i,
  /reset\s+before\s+headers/i,
  /other\s+side\s+closed/i,
  /socket\s+hang\s+up/i,
  /socket\s+connection\s+was\s+closed/i,
  /fetch\s+failed/i,
  /request\s+to\s+\S+\s+failed/i,
  /network[_\s-]?error/i,
  /getaddrinfo/i,
  /\b(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b/,
  /timed?\s*out/i,
  /timeout/i,
  /\bterminated\b/i,
  /try\s+again|please\s+retry|you\s+can\s+retry/i,
  /provider\s+finish_reason:\s*error/i,
  /network_error/i,
];

/** HTTP statuses that are always retryable when they arrive without a permanent body. */
const RECOVERABLE_STATUSES = new Set([403, 408, 409, 423, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529]);
/** HTTP statuses that are never retried. */
const PERMANENT_STATUSES = new Set([400, 401, 402, 404, 405, 406, 410, 411, 412, 413, 414, 415, 416, 417, 421, 422, 426, 428, 431, 451]);

const HTML_HINT = /<!doctype|<html|<head|<body|<title|<\/html>/i;
const JSON_HINT = /\{\s*(?:"|error|message|code)/i;

/** Extract a leading HTTP status from Pi's formatted error message (`403 ...`, `401: {...}`). */
export function extractModelErrorStatus(message: string): number | undefined {
  const m = /^\s*(?:HTTP\s+)?([1-5]\d\d)(?:\s*:|\s|$)/.exec(message);
  if (!m) return undefined;
  const n = Number.parseInt(m[1]!, 10);
  return Number.isFinite(n) ? n : undefined;
}

function matchesAny(patterns: RegExp[], text: string): boolean {
  return patterns.some((p) => p.test(text));
}

/**
 * Classify a model-layer error message as recoverable (retry/continue) or permanent (fail fast).
 * An empty/unknown message is treated as recoverable when explicitly flagged `emptyAsRecoverable`.
 */
export function classifyModelError(message: string | undefined | null): ModelErrorClass {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length === 0) return "recoverable";
  // Quota/billing/policy/auth-key rejections are terminal regardless of status (e.g. 429 insufficient_quota).
  if (matchesAny(NON_RETRYABLE_PATTERNS, text)) return "permanent";
  const status = extractModelErrorStatus(text);
  if (status !== undefined) {
    if (PERMANENT_STATUSES.has(status)) return "permanent";
    if (status === 403) {
      // A 403 with an HTML body is a gateway/WAF edge page (transient). A JSON 403 is an
      // authorization rejection unless its wording is clearly transient (upstream outage etc.).
      // A bodyless / plain-text 403 ("403 status code (no body)", "403 Forbidden") is
      // ambiguous: edge proxies commonly emit it transiently, and no auth-specific wording is
      // present, so it is treated as recoverable (bounded retries; real auth errors carry JSON
      // codes/key wording and remain permanent above).
      if (HTML_HINT.test(text)) return "recoverable";
      if (matchesAny(RECOVERABLE_PATTERNS, text)) return "recoverable";
      if (JSON_HINT.test(text)) return "permanent";
      return "recoverable";
    }
    if (RECOVERABLE_STATUSES.has(status)) return "recoverable";
    if (status >= 500) return "recoverable";
    return "permanent";
  }
  if (matchesAny(RECOVERABLE_PATTERNS, text)) return "recoverable";
  return "permanent";
}

/** Short, single-line description of an error message (status + lead text) for logs/summaries. */
export function summarizeModelError(message: string | undefined | null, maxChars = 200): string {
  const text = typeof message === "string" ? message.replace(/\s+/g, " ").trim() : "";
  if (text.length === 0) return "(empty model error)";
  const status = extractModelErrorStatus(text);
  const lead = status !== undefined ? `HTTP ${status}: ` : "";
  const body = text.replace(/^\s*(?:HTTP\s+)?[1-5]\d\d(?:\s*:)?\s*/, "");
  const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}…` : body;
  return `${lead}${clipped}`;
}

/** Exponential backoff delay bounded by maxDelayMs (attempt starts at 1). */
export function recoveryDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const n = Math.max(1, Math.floor(attempt));
  const exp = baseDelayMs * 2 ** (n - 1);
  const safe = Number.isSafeInteger(exp) ? exp : maxDelayMs;
  return Math.max(0, Math.min(safe, maxDelayMs));
}
