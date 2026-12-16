import { GoogleGenAI, Content } from "@google/genai";
import { env } from "../config/env.js";
import { sessionStore } from "./sessionStore.js";
import type { AgentSession } from "./types.js";
import { specialists, findSpecialist, type ToolOutcome } from "./specialists/index.js";
import { cleanTranscript } from "./transcript.js";
import { withSessionLock } from "./sessionLock.js";
import { log, timed } from "../logger.js";
import { googleTasksApi, type TasksApi } from "../services/tasksService.js";

// Kept here so existing imports (the HTTP layer) don't change.
export { syncActiveDraftToGmail } from "./specialists/index.js";

const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

type GenerateParams = Omit<Parameters<typeof ai.models.generateContent>[0], "model">;

// 503 (overloaded), 429 (rate limit) and 500 are usually temporary on Gemini's side.
function isTransientError(error: unknown): boolean {
  const e = error as { status?: number; code?: number; message?: string };
  const status = e?.status ?? e?.code;
  if (status === 503 || status === 429 || status === 500) return true;
  return /\b(503|429|500)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(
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
async function generateWithRetry(params: GenerateParams) {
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

/** Tell the user what actually happened, instead of a generic "draft updated". */
function buildReplyText(modelText: string | undefined, toolResults: ToolOutcome[], session: AgentSession): string {
  const parts: string[] = [];
  for (const { tool, result } of toolResults) {
    const line = findSpecialist(tool)?.describe(tool, result, session);
    if (line) parts.push(line);
  }
  for (const sp of specialists) parts.push(...(sp.replyNotes?.(session) ?? []));
  const text = modelText?.trim();
  if (text && !parts.length) return text;
  return parts.join(" ") || text || "How would you like to proceed?";
}

/** One turn at a time per session: overlapping transcripts queue up and run in order. */
export function runAgentTurn(sessionId: string, rawPrompt: string, tasksApi: TasksApi = googleTasksApi) {
  return withSessionLock(sessionId, () => timed("turn", { sessionId }, () => runAgentTurnUnlocked(sessionId, rawPrompt, tasksApi)));
}

async function runAgentTurnUnlocked(sessionId: string, rawPrompt: string, tasksApi: TasksApi) {
  const session = sessionStore.getOrCreate(sessionId);
  const userPrompt = cleanTranscript(rawPrompt);
  const today = new Date();
  const todayText = `${today.toLocaleDateString("en-CA")} (${today.toLocaleDateString("en-US", { weekday: "long" })})`;

  const systemInstruction = [
    "You are a concise, reliable voice-to-action assistant.",
    `Today's date is ${todayText}. Use it to turn "tomorrow", "next Friday" etc. into YYYY-MM-DD for task due dates.`,
    "Route each request to ONE area: email (draft_email, revise_email), tasks/reminders (create_task, list_tasks, complete_task, delete_task), jobs (set_job_criteria, search_jobs), or just answer in plain text. 'Remind me to…' and 'add a task…' are tasks, not emails.",
    "If the user corrects themselves mid-sentence ('no wait', 'scratch that', 'I mean', 'sorry, make that'), act on the corrected version only.",
    ...specialists.flatMap((sp) => sp.instructions(session)),
  ].filter(Boolean).join("\n\n");

  const contents: Content[] = [
    {
      role: "user",
      parts: [{ text: userPrompt }],
    },
  ];

  const response = await generateWithRetry({
    contents,
    config: {
      systemInstruction,
      temperature: 0.2,
      tools: [{ functionDeclarations: specialists.flatMap((sp) => sp.declarations) }],
    },
  });

  const functionCalls = response.functionCalls ?? [];
  const toolResults: ToolOutcome[] = [];

  for (const call of functionCalls) {
    const owner = findSpecialist(call.name);
    if (!owner) {
      log.warn("unknown_tool", { tool: call.name }); // the model invented a tool: ignore it rather than guess
      continue;
    }
    toolResults.push({ tool: call.name!, result: await owner.execute({ sessionId, tasksApi }, call.name!, call.args) });
  }

  // Each specialist may follow up once per turn (e.g. email mirrors the draft into Gmail).
  let gmailSync: unknown = null;
  for (const sp of specialists) {
    const extra = await sp.afterTurn?.(sessionId, toolResults);
    if (sp.name === "email") gmailSync = extra ?? null;
  }

  const updatedDraft = sessionStore.getActiveEmailDraft(sessionId);

  return {
    sessionId,
    replyText: buildReplyText(response.text, toolResults, sessionStore.getOrCreate(sessionId)),
    toolResults,
    activeEmailDraft: updatedDraft,
    gmailSync,
    pendingAction: sessionStore.getPendingAction(sessionId),
  };
}