import { GoogleGenAI, Type, FunctionDeclaration, Content } from "@google/genai";
import { env } from "../config/env.js";
import { contactStore } from "./contacts.js";
import { sessionStore } from "./sessionStore.js";
import { executeDraftEmail, executeReviseEmail, invalidRecipients } from "./emailTools.js";
import type { EmailDraft } from "./types.js";
import { taskDeclarations, TASK_TOOL_NAMES, executeTaskTool, type TaskToolResult } from "./taskTools.js";
import { cleanTranscript } from "./transcript.js";
import { withSessionLock } from "./sessionLock.js";
import { log, timed } from "../logger.js";
import { googleTasksApi, type TasksApi } from "../services/tasksService.js";
import { syncGmailDraft, GmailNotConfiguredError } from "../services/gmailService.js";

const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

const draftEmailDeclaration: FunctionDeclaration = {
  name: "draft_email",
  description:
    "Create a brand-new email draft when starting a fresh email and no active draft matches the request.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      to: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "Recipient email addresses or names/roles if exact address is not yet given.",
      },
      cc: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "Optional CC recipients.",
      },
      subject: {
        type: Type.STRING,
        description: "Clear, concise email subject line.",
      },
      body: {
        type: Type.STRING,
        description: "Complete email body text.",
      },
    },
    required: ["to", "subject", "body"],
  },
};

const reviseEmailDeclaration: FunctionDeclaration = {
  name: "revise_email",
  description:
    "Modify the currently active email draft in the session (e.g., shorten it, change tone, update time, or add recipients).",
  parameters: {
    type: Type.OBJECT,
    properties: {
      to: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "Updated recipient list if changing recipients.",
      },
      cc: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "Updated CC list if changing CC.",
      },
      subject: {
        type: Type.STRING,
        description: "Updated subject line if changing the subject.",
      },
      body: {
        type: Type.STRING,
        description: "Full revised email body text incorporating the requested changes.",
      },
      changeSummary: {
        type: Type.STRING,
        description: "Short summary of what changed in this revision.",
      },
    },
    required: ["changeSummary"],
  },
};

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

/** Mirrors the session's active draft into Gmail. A Gmail failure is reported but never fails the caller. */
export async function syncActiveDraftToGmail(sessionId: string) {
  const draft = sessionStore.getActiveEmailDraft(sessionId);
  if (!draft) return null;
  try {
    const gmailDraftId = await timed("gmail_sync", { sessionId, draftId: draft.id, revisionCount: draft.revisionCount }, () => syncGmailDraft(draft));
    sessionStore.setActiveEmailDraft(sessionId, { ...draft, gmailDraftId });
    return { ok: true as const, gmailDraftId };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // (failure already logged by timed())
    return { ok: false as const, error: msg, notConfigured: error instanceof GmailNotConfiguredError };
  }
}

/** Tell the user what actually happened, instead of a generic "draft updated". */
function buildReplyText(
  modelText: string | undefined,
  toolResults: Array<{ tool: string; result: unknown }>,
  draft: EmailDraft | null
): string {
  const parts: string[] = [];
  for (const { tool, result } of toolResults) {
    const r = result as { ok?: boolean; error?: string; changeSummary?: string; message?: string };
    if (TASK_TOOL_NAMES.has(tool)) parts.push(r.message || (r.ok === false ? "That task action failed." : "Done."));
    else if (r.ok === false) parts.push(r.error || "That change couldn't be applied.");
    else if (tool === "revise_email") parts.push(`Updated: ${r.changeSummary || "draft revised"}.`);
    else if (tool === "draft_email") parts.push(`Drafted an email to ${draft?.to.join(", ")}.`);
  }
  const bad = draft ? invalidRecipients(draft) : [];
  if (bad.length) {
    parts.push(
      `I don't have a valid email address for: ${bad.join(", ")}. Voice often mishears addresses, so tap Edit on the card and type them.`
    );
  }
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
    "Use draft_email when creating a new email draft.",
    "Use revise_email whenever the user asks to edit, shorten, rephrase, or update the active email draft.",
    "When a revision changes a detail that also appears in the subject (time, date, topic), update the subject too so it stays consistent with the body.",
    "Email addresses dictated by voice are often misheard or spelled out letter by letter (e.g. \"j o s h i at gmail dot com\"). Assemble them into one lowercase address with no spaces; never invent a domain or guess missing letters. If an address is unclear, keep what the user said and tell them to check it.",
    contactStore.spokenNames().length
      ? `Saved contacts the user may refer to by name (addresses are filled in by the app): ${contactStore.spokenNames().join(", ")}. When the user names one, put the name exactly as they said it in to/cc; do not invent an address. After drafting, say who you resolved the recipient to and ask them to correct it if wrong.`
      : "",
    `Today's date is ${todayText}. Use it to turn "tomorrow", "next Friday" etc. into YYYY-MM-DD for task due dates.`,
    "Route each request to ONE area: email (draft_email, revise_email), tasks/reminders (create_task, list_tasks, complete_task, delete_task), or just answer in plain text. 'Remind me to…' and 'add a task…' are tasks, not emails.",
    "delete_task never deletes by itself: it asks the user to confirm. Never claim something was deleted. If the user is just chatting or asking a question, answer briefly without calling a tool.",
    "If the user corrects themselves mid-sentence ('no wait', 'scratch that', 'I mean', 'sorry, make that'), act on the corrected version only.",
    session.pendingAction ? `There is an unconfirmed request waiting for the user: delete the task "${session.pendingAction.title}". Do not repeat it.` : "",
    "Never send an email automatically; only prepare or revise the draft. You have no tool that sends. If the user asks to send, tell them to press Confirm & Send on the draft card or say \"yes, send it\".",
    "If the active draft's status is sent, it can no longer be revised; use draft_email for any new email.",
    session.activeEmailDraft
      ? [
          // Plain text, not JSON: JSON escapes newlines as \n and the model copies them back literally.
          "Current activeEmailDraft in session:",
          `To: ${session.activeEmailDraft.to.join(", ")}`,
          `Cc: ${session.activeEmailDraft.cc.join(", ") || "(none)"}`,
          `Subject: ${session.activeEmailDraft.subject}`,
          `Revision: ${session.activeEmailDraft.revisionCount}`,
          `Status: ${session.activeEmailDraft.status}`,
          "Body:",
          "<<<",
          session.activeEmailDraft.body,
          ">>>",
          "When revising, write the body with real line breaks, never escaped \\n sequences.",
        ].join("\n")
      : "Current activeEmailDraft in session: none",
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
      tools: [{ functionDeclarations: [draftEmailDeclaration, reviseEmailDeclaration, ...taskDeclarations] }],
    },
  });

  const functionCalls = response.functionCalls ?? [];
  const toolResults: Array<{ tool: string; result: unknown }> = [];

  for (const call of functionCalls) {
    if (call.name === "draft_email") {
      toolResults.push({
        tool: call.name,
        result: executeDraftEmail(sessionId, call.args),
      });
    } else if (call.name === "revise_email") {
      toolResults.push({
        tool: call.name,
        result: executeReviseEmail(sessionId, call.args),
      });
    } else if (call.name && TASK_TOOL_NAMES.has(call.name)) {
      toolResults.push({
        tool: call.name,
        result: await executeTaskTool(sessionId, call.name, call.args, tasksApi),
      });
    }
  }

  const emailTools = new Set(["draft_email", "revise_email"]);
  const draftChanged = toolResults.some((r) => emailTools.has(r.tool) && (r.result as { ok?: boolean })?.ok);
  const gmailSync = draftChanged ? await syncActiveDraftToGmail(sessionId) : null;

  const updatedDraft = sessionStore.getActiveEmailDraft(sessionId);

  return {
    sessionId,
    replyText: buildReplyText(response.text, toolResults, updatedDraft),
    toolResults,
    activeEmailDraft: updatedDraft,
    gmailSync,
    pendingAction: sessionStore.getPendingAction(sessionId),
  };
}