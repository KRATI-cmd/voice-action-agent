import { z } from "zod";
import { sessionStore } from "./sessionStore.js";
import { EmailDraft } from "./types.js";

// Models sometimes return escaped newlines ("\\n", even "\\\\n") as literal text; turn them into real ones.
const normalizeBody = (s: string) =>
  s.replace(/(?:\\+r)?\\+n/g, "\n").replace(/\\+t/g, "\t").trim();
const bodyField = z.string().min(1).transform(normalizeBody);

export const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/**
 * Cleans up dictated addresses: "J O S H I at gmail dot com" / "joshi 03 @ gmail . com" -> "joshi03@gmail.com".
 * Anything without an @ or " at " (a plain name) is left alone.
 */
export function normalizeAddress(raw: string): string {
  const s = raw.trim();
  const spokenAt = /\s+at\s+/i.test(s) && /\s+dot\s+/i.test(s);
  if (!s.includes("@") && !spokenAt) return s;
  return s
    .replace(/\s+at(\s+the\s+rate(\s+of)?)?\s+/gi, "@")
    .replace(/\s+dot\s+/gi, ".")
    .replace(/\s+/g, "")
    .replace(/^<|>$/g, "")
    .toLowerCase();
}

export const isValidEmail = (s: string) => EMAIL_RE.test(s.trim());

export const invalidRecipients = (d: { to: string[]; cc: string[] }) =>
  [...d.to, ...d.cc].filter((r) => !isValidEmail(r));

const addressList = z.array(z.string().min(1).transform(normalizeAddress));

export const draftEmailSchema = z.object({
  to: addressList.min(1, "At least one recipient is required"),
  cc: addressList.default([]),
  subject: z.string().min(1, "Subject is required"),
  body: z.string().min(1, "Body is required").transform(normalizeBody),
});

export const reviseEmailSchema = z.object({
  to: addressList.optional(),
  cc: addressList.optional(),
  subject: z.string().min(1).optional(),
  body: bodyField.optional(),
  changeSummary: z.string().min(1),
});

export type DraftEmailInput = z.infer<typeof draftEmailSchema>;
export type ReviseEmailInput = z.infer<typeof reviseEmailSchema>;

/** Partial or garbled voice input fails validation; answer with a question the user can respond to. */
function askForMissing(issues: Record<string, string[] | undefined>, fallback: string): string {
  const asks: string[] = [];
  if (issues.to) asks.push("who should it go to");
  if (issues.subject) asks.push("what the subject should be");
  if (issues.body) asks.push("what it should say");
  if (issues.changeSummary && !asks.length) asks.push("what you'd like to change");
  return asks.length ? `I didn't catch ${asks.join(", ")}. Could you tell me?` : fallback;
}

export function executeDraftEmail(sessionId: string, rawArgs: unknown) {
  const parsed = draftEmailSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false as const,
      error: askForMissing(parsed.error.flatten().fieldErrors, "I couldn't make sense of that email. Could you say it again?"),
      issues: parsed.error.flatten().fieldErrors,
    };
  }

  const now = new Date().toISOString();
  const draft: EmailDraft = {
    id: `draft_${Date.now()}`,
    to: parsed.data.to,
    cc: parsed.data.cc,
    subject: parsed.data.subject,
    body: parsed.data.body,
    status: "draft",
    revisionCount: 0,
    updatedAt: now,
  };

  sessionStore.setActiveEmailDraft(sessionId, draft);

  return {
    ok: true as const,
    draft,
    message: `Created new email draft (${draft.id}) for ${draft.to.join(", ")}.`,
  };
}

export function executeReviseEmail(sessionId: string, rawArgs: unknown) {
  const currentDraft = sessionStore.getActiveEmailDraft(sessionId);
  if (!currentDraft) {
    return {
      ok: false as const,
      error: "No active email draft exists in this session to revise. Call draft_email first.",
    };
  }
  if (currentDraft.status === "sent") {
    return {
      ok: false as const,
      error: "The active email was already sent and can't be revised. Use draft_email to start a new one.",
    };
  }
  if (currentDraft.status === "approved_for_send") {
    return {
      ok: false as const,
      error: "This email is being sent right now, so it can't be edited. Wait a moment and try again.",
    };
  }

  const parsed = reviseEmailSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false as const,
      error: askForMissing(parsed.error.flatten().fieldErrors, "I couldn't tell what to change. Could you say it again?"),
      issues: parsed.error.flatten().fieldErrors,
    };
  }

  const updatedDraft: EmailDraft = {
    ...currentDraft,
    to: parsed.data.to ?? currentDraft.to,
    cc: parsed.data.cc ?? currentDraft.cc,
    subject: parsed.data.subject ?? currentDraft.subject,
    body: parsed.data.body ?? currentDraft.body,
    status: "draft",
    revisionCount: currentDraft.revisionCount + 1,
    updatedAt: new Date().toISOString(),
  };

  sessionStore.setActiveEmailDraft(sessionId, updatedDraft);

  return {
    ok: true as const,
    draft: updatedDraft,
    changeSummary: parsed.data.changeSummary,
    message: `Updated email draft (${updatedDraft.id}) to revision #${updatedDraft.revisionCount}.`,
  };
}