import { GoogleGenAI } from "@google/genai";
import { env } from "../config/env.js";
import { isNetworkError } from "./networkError.js";
import { log } from "../logger.js";

const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

type GenerateParams = Omit<Parameters<typeof ai.models.generateContent>[0], "model">;

// 503 (overloaded), 429 (rate limit) and 500 are usually temporary on Gemini's side.
function isTransientError(error: unknown): boolean {
  const e = error as { status?: number; code?: number; message?: string };
  const status = e?.status ?? e?.code;
  if (status === 503 || status === 429 || status === 500) return true;
  return isNetworkError(error) || /\b(503|429|500)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(
    String(e?.message ?? error)
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class ModelTimeoutError extends Error {
  status = 503;
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new ModelTimeoutError(`timed out after ${ms}ms (no response)`));
    }, ms);
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Calls Gemini with retries on transient errors (1s, 2s, 4s backoff + jitter).
 * If FALLBACK_MODEL_NAME is set, tries that model once the primary keeps failing.
 */
export async function generateWithRetry(params: GenerateParams) {
  const primary = process.env.MODEL_NAME || "gemini-3.5-flash";
  const fallback = process.env.FALLBACK_MODEL_NAME?.trim();
  const models = fallback && fallback !== primary ? [primary, fallback] : [primary];
  // With a fallback available, don't make the user wait through long backoff on the primary.
  const maxAttempts = models.length > 1 ? 2 : 4;
  // An overloaded model sometimes hangs instead of returning 503; cap each call.
  const callTimeoutMs = Number(process.env.MODEL_TIMEOUT_MS) || 15000;

  let lastError: unknown;
  for (const model of models) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await withTimeout(
          (signal) =>
            ai.models.generateContent({ ...params, model, config: { ...params.config, abortSignal: signal } }),
          callTimeoutMs
        );
        if (attempt > 1 || model !== primary) {
          log.info("model_recovered", { model, attempt });
        }
        return res;
      } catch (error) {
        lastError = error;
        if (!isTransientError(error)) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        log.warn("model_retry", { model, attempt, maxAttempts, status: (error as { status?: number })?.status, error: msg.slice(0, 150) });
        if (attempt < maxAttempts) {
          await sleep(1000 * 2 ** (attempt - 1) + Math.random() * 300);
        }
      }
    }
    if (model !== models[models.length - 1]) {
      log.warn("model_fallback", { from: model, to: models[models.length - 1] });
    }
  }
  throw lastError;
}
