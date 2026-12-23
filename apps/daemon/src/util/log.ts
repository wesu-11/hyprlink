export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const SEVERITY: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
};

/**
 * Field names whose values must never reach a log sink. Clipboard payloads,
 * tokens, PINs and key material are always redacted.
 */
const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /token/i,
  /secret/i,
  /password/i,
  /passwd/i,
  /(^|[^a-z])pin([^a-z]|$)/i,
  /authorization/i,
  /cookie/i,
  /private[_-]?key/i,
  /clipboard/i,
  /certificate/i,
];

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

const MAX_DEPTH = 6;
const MAX_KEYS = 50;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING = 512;

/** Redacts and bounds an arbitrary value so it is safe to log. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) items.push("[truncated]");
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, item] of entries.slice(0, MAX_KEYS)) {
      out[key] = isSensitiveKey(key) ? "[redacted]" : redactValue(item, depth + 1);
    }
    if (entries.length > MAX_KEYS) out["…"] = "[truncated]";
    return out;
  }
  if (typeof value === "undefined") return "[undefined]";
  return "[unserializable]";
}

export interface LoggerOptions {
  level?: LogLevel;
  scope?: string;
  sink?: (line: string) => void;
  now?: () => Date;
}

/** Structured JSON-lines logger with fixed redaction and size bounds. */
export class Logger {
  readonly #level: LogLevel;
  readonly #scope: string;
  readonly #sink: (line: string) => void;
  readonly #now: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.#level = options.level ?? "info";
    this.#scope = options.scope ?? "hyprlink";
    this.#sink = options.sink ?? ((line) => process.stderr.write(`${line}\n`));
    this.#now = options.now ?? (() => new Date());
  }

  get level(): LogLevel {
    return this.#level;
  }

  get scope(): string {
    return this.#scope;
  }

  child(scope: string): Logger {
    return new Logger({
      level: this.#level,
      scope: `${this.#scope}.${scope}`,
      sink: this.#sink,
      now: this.#now,
    });
  }

  trace(message: string, fields?: Record<string, unknown>): void {
    this.log("trace", message, fields);
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.log("debug", message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.log("info", message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.log("warn", message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.log("error", message, fields);
  }

  log(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (SEVERITY[level] < SEVERITY[this.#level]) return;
    const entry: Record<string, unknown> = {
      time: this.#now().toISOString(),
      level,
      scope: this.#scope,
      message: message.replace(/[\r\n]+/g, " ").slice(0, 2000),
    };
    if (fields !== undefined && Object.keys(fields).length > 0) {
      entry["fields"] = redactValue(fields);
    }
    this.#sink(JSON.stringify(entry));
  }
}

export function parseLogLevel(value: string | undefined): LogLevel | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  return (LOG_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as LogLevel)
    : undefined;
}
