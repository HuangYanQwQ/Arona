import { defaultRedactor, Redactor, type SecretString } from "./state/redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface LogRecord {
  ts: string;
  level: LogLevel;
  msg: string;
  [key: string]: unknown;
}

export type LogSink = (record: LogRecord) => void;

export class Logger {
  readonly level: LogLevel;
  readonly redactor: Redactor;
  #sink: LogSink;
  #bound: Record<string, unknown>;

  constructor(opts: { level?: LogLevel; redactor?: Redactor; sink?: LogSink; bound?: Record<string, unknown> } = {}) {
    this.level = opts.level ?? "info";
    this.redactor = opts.redactor ?? defaultRedactor;
    this.#bound = opts.bound ?? {};
    this.#sink =
      opts.sink ??
      ((rec) => {
        const line = JSON.stringify(rec);
        if (rec.level === "error" || rec.level === "warn") process.stderr.write(line + "\n");
        else process.stdout.write(line + "\n");
      });
  }

  /** Register live secret values so every future record scrubs them. */
  registerSecrets(values: Array<string | SecretString | undefined>): void {
    for (const v of values) this.redactor.registerSecret(v);
  }

  #emit(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const merged: Record<string, unknown> = { ts: new Date().toISOString(), level, msg: this.redactor.redactString(msg) };
    for (const [k, v] of Object.entries(this.#bound)) {
      if (k === "ts" || k === "level" || k === "msg") continue;
      merged[k] = this.redactor.redactValue(v);
    }
    for (const [k, v] of Object.entries(fields)) {
      if (k === "ts" || k === "level" || k === "msg") continue;
      // Secret-shaped keys are masked by redactValue regardless of their value.
      merged[k] = this.redactor.redactValue(v);
    }
    // Final safety pass over the entire structure.
    this.#sink(this.redactor.redactValue(merged as LogRecord));
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.#emit("debug", msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.#emit("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.#emit("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.#emit("error", msg, fields);
  }

  child(fields: Record<string, unknown>): Logger {
    return new Logger({
      level: this.level,
      redactor: this.redactor,
      sink: this.#sink,
      bound: { ...this.#bound, ...fields },
    });
  }
}

/** Human-readable, redacted CLI output. */
export class CliOutput {
  readonly redactor: Redactor;
  #write: (text: string) => void;

  constructor(redactor: Redactor = defaultRedactor, write: (text: string) => void = (t) => process.stdout.write(t)) {
    this.redactor = redactor;
    this.#write = write;
  }

  line(text: string): void {
    this.#write(this.redactor.redactString(text) + "\n");
  }

  json(value: unknown): void {
    this.#write(JSON.stringify(this.redactor.redactValue(value), null, 2) + "\n");
  }
}
