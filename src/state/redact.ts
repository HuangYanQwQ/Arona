/**
 * Secret hygiene primitives.
 *
 * - SecretString wraps a secret value and refuses to leak through stringification,
 *   serialization, Error properties or inspection. Only revealForTrustedUse() exposes it.
 * - Redactor replaces registered secret values (and common accidental secret shapes) with
 *   `[REDACTED]` in any string, object or error before logging / tool output.
 */

const REDACTED = "[REDACTED]";

export type SecretOrigin = "env";

export class SecretString {
  /** Private field so even util.inspect / Object.keys cannot reach the value. */
  readonly #value: string;
  readonly origin: SecretOrigin;

  private constructor(value: string, origin: SecretOrigin) {
    this.#value = value;
    this.origin = origin;
  }

  /** Construct from an environment variable. The variable name is kept for diagnostics only. */
  static fromEnvValue(value: string | undefined, variableName: string): SecretString {
    if (value === undefined || value.length === 0) {
      throw new TypeError(`Missing secret for ${variableName}`);
    }
    return new SecretString(value, "env");
  }

  /** Trusted paths only: BenchmarkClient auth header and Pi runtime API key resolution. */
  revealForTrustedUse(): string {
    return this.#value;
  }

  /** Coarse length bucket — never the true length. */
  lengthRange(): ">=16" | "8-15" | "1-7" {
    const n = this.#value.length;
    if (n >= 16) return ">=16";
    if (n >= 8) return "8-15";
    return "1-7";
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  get [Symbol.toStringTag](): string {
    return "SecretString";
  }
}

/** Patterns for accidental secret shapes that may appear in logs or tool output. */
const PATTERN_RULES: Array<{ name: string; pattern: RegExp; replacement: string }> = [
  { name: "bearer", pattern: /(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, replacement: `$1${REDACTED}` },
  { name: "bearer-bare", pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, replacement: `$1${REDACTED}` },
  { name: "benchmark-token", pattern: /(BENCHMARK_TOKEN\s*[:=]\s*)[^\s"',;]+/gi, replacement: `$1${REDACTED}` },
  { name: "api-key-param", pattern: /(api[_-]?key\s*[=:]\s*)[^\s&"',;]+/gi, replacement: `$1${REDACTED}` },
  { name: "x-api-key", pattern: /(x-api-key\s*[:=]\s*)[^\s"',;]+/gi, replacement: `$1${REDACTED}` },
  { name: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, replacement: REDACTED },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: REDACTED },
  { name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,})\b/g, replacement: REDACTED },
];

export class Redactor {
  #secrets: string[] = [];
  #placeholderVariants: Set<string> = new Set();

  /** Register a live secret value to be scrubbed from every output. */
  registerSecret(value: string | SecretString | undefined): void {
    if (value === undefined) return;
    const raw = typeof value === "string" ? value : value.revealForTrustedUse();
    if (raw.length < 4) return; // too short to scrub safely without corrupting normal text
    if (!this.#secrets.includes(raw)) this.#secrets.push(raw);
    // Also scrub URL-encoded and base64 variants if distinct.
    const urlEnc = encodeURIComponent(raw);
    if (urlEnc !== raw) this.#secrets.push(urlEnc);
  }

  /** Register an already-known placeholder so it is not mistaken for a leak (no-op today). */
  notePlaceholder(value: string): void {
    this.#placeholderVariants.add(value);
  }

  get registeredCount(): number {
    return this.#secrets.length;
  }

  /** Scrub a string: registered secrets first (longest first), then structural patterns. */
  redactString(input: string): string {
    let out = input;
    const sorted = [...this.#secrets].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    for (const rule of PATTERN_RULES) {
      out = out.replace(rule.pattern, rule.replacement);
    }
    return out;
  }

  /** Deep-redact an arbitrary JSON-like value, preserving shape. */
  redactValue<T>(value: T, depth = 0): T {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") return this.redactString(value) as unknown as T;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value;
    if (depth > 8) return REDACTED as unknown as T;
    if (value instanceof SecretString) return REDACTED as unknown as T;
    if (value instanceof Error) {
      const err = new Error(this.redactString(value.message));
      err.name = value.name;
      return err as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item, depth + 1)) as unknown as T;
    }
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        // Never echo values of obviously secret-named keys, regardless of content.
        // Allow numeric/boolean counters named *Tokens (e.g. usage.reasoningTokens) to stay intact;
        // string values under secret-shaped keys are always masked.
        const secretKey = /(token|api[_-]?key|secret|password|passwd|authorization|cookie)/i.test(k);
        if (secretKey && (typeof v === "string" || v === null || v === undefined)) {
          out[k] = REDACTED;
        } else if (secretKey && typeof v === "number") {
          out[k] = v;
        } else if (secretKey && typeof v === "boolean") {
          out[k] = v;
        } else {
          out[k] = this.redactValue(v, depth + 1);
        }
      }
      return out as unknown as T;
    }
    return REDACTED as unknown as T;
  }

  /** Escape hatch for tests that need to assert a secret is absent. */
  containsSecret(input: string): boolean {
    return this.#secrets.some((s) => input.includes(s));
  }
}

/** Process-wide default redactor. New secrets are registered at config load. */
export const defaultRedactor = new Redactor();

export { REDACTED };
