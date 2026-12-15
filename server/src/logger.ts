// Structured (one JSON object per line) logging with redaction. Never log tokens or email bodies:
// sensitive keys are replaced, and any email address inside a string is masked (r***@example.com).

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
const threshold = () => ORDER[(process.env.LOG_LEVEL ?? "info").toLowerCase()] ?? ORDER.info;

const SENSITIVE_KEY = /^(body|text|prompt|access_token|refresh_token|id_token|authorization|x-access-key|api_?key|client_secret|secret|password|token|key|code)$/i;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export const maskEmails = (s: string) => s.replace(EMAIL, "$1***@$2");

export function redact(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    const masked = maskEmails(value);
    return masked.length > 300 ? masked.slice(0, 300) + "…" : masked;
  }
  if (depth > 4) return "[deep]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, depth + 1), stack: maskEmails(String(value.stack ?? "").split("\n").slice(0, 4).join(" | ")) };
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function emit(level: Level, event: string, fields?: Record<string, unknown>) {
  if (ORDER[level] < threshold()) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...(redact(fields ?? {}) as object) });
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit("error", event, fields),
};

/** Runs fn and logs how long it took (and whether it failed) as `event`. Errors are rethrown unchanged. */
export async function timed<T>(event: string, fields: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    log.info(event, { ...fields, durationMs: Date.now() - start, ok: true });
    return result;
  } catch (error) {
    log.warn(event, { ...fields, durationMs: Date.now() - start, ok: false, error });
    throw error;
  }
}
