import { z } from "zod";
import type { gmail_v1 } from "googleapis";
import { toRawMessage } from "./services/gmailService.js";

// Small, dependency-injected building blocks: retry with backoff, Gmail draft sync, and the
// human-in-the-loop send guard. They take the Gmail client as a parameter so they can be unit tested.

export const EmailDraftSchema = z.object({
  to: z.string().min(1),
  subject: z.string().min(1),
  body: z.string().min(1),
  draftId: z.string().optional(),
  threadId: z.string().optional(),
});
export type EmailDraft = z.infer<typeof EmailDraftSchema>;

export type GmailClient = gmail_v1.Gmail;

// ---- Retry with exponential backoff ----

const TRANSIENT_STATUSES = new Set([429, 500, 503]);

function isTransient(error: unknown): boolean {
  const e = error as { status?: number; code?: number } | null;
  const status = e?.status ?? e?.code;
  return typeof status === "number" && TRANSIENT_STATUSES.has(status);
}

/**
 * Runs `fn`; on a transient error (429/500/503) waits baseMs * 2^attempt (+ up to 100ms jitter)
 * and retries, up to `maxRetries` retries after the first attempt. Other errors are thrown at once.
 */
export async function withBackoff<T>(fn: () => Promise<T>, maxRetries = 3, baseMs = 500): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isTransient(error) || attempt >= maxRetries) throw error;
      const delay = baseMs * 2 ** attempt + Math.random() * 100;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// ---- Draft sync ----

function rawFor(draft: EmailDraft): string {
  return toRawMessage({
    id: draft.draftId ?? "new",
    to: [draft.to],
    cc: [],
    subject: draft.subject,
    body: draft.body,
    status: "draft",
    revisionCount: 0,
    updatedAt: new Date().toISOString(),
  });
}

/** Creates the Gmail draft, or updates it in place when the draft already has a draftId. */
export async function syncGmailDraft(gmail: GmailClient, draft: EmailDraft): Promise<EmailDraft> {
  const message = { raw: rawFor(draft), ...(draft.threadId ? { threadId: draft.threadId } : {}) };

  const res = draft.draftId
    ? await withBackoff(() =>
        gmail.users.drafts.update({ userId: "me", id: draft.draftId!, requestBody: { message } })
      )
    : await withBackoff(() => gmail.users.drafts.create({ userId: "me", requestBody: { message } }));

  return {
    ...draft,
    draftId: res.data.id ?? draft.draftId,
    threadId: res.data.message?.threadId ?? draft.threadId,
  };
}

// ---- Approval gate ----

export type SendGuardResult =
  | { status: "awaiting_confirmation"; draftId: string; to: string; subject: string }
  | { status: "sent"; messageId: string; to: string }
  | { status: "error"; message: string };

/** Never sends unless `confirmed` is exactly true and there is a synced draft to send. */
export async function executeSendWithGuard(
  gmail: GmailClient,
  draft: EmailDraft | undefined,
  confirmed: boolean
): Promise<SendGuardResult> {
  if (!draft) return { status: "error", message: "No active draft to send." };
  if (!draft.draftId) return { status: "error", message: "Draft has not been synced to Gmail yet." };
  if (confirmed !== true) {
    return { status: "awaiting_confirmation", draftId: draft.draftId, to: draft.to, subject: draft.subject };
  }

  const res = await gmail.users.drafts.send({ userId: "me", requestBody: { id: draft.draftId } });
  if (!res.data.id) return { status: "error", message: "Gmail did not return a message id." };
  return { status: "sent", messageId: res.data.id, to: draft.to };
}
