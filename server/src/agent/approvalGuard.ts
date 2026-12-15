import { sessionStore } from "./sessionStore.js";
import { invalidRecipients } from "./emailTools.js";
import type { EmailDraft } from "./types.js";
import { friendlyError } from "./userErrors.js";
import { timed } from "../logger.js";

export interface ApproveResult {
  status: number;
  body: Record<string, unknown>;
}

export interface ApproveOptions {
  /** Actually sends the (already approved) draft and returns the Gmail message id. */
  send: (draft: EmailDraft) => Promise<string>;
  /** Marks errors that mean "Gmail isn't set up" (reported as 503 instead of 502). */
  isConfigError?: (error: unknown) => boolean;
}

/**
 * The human-in-the-loop gate. Only reached after the user explicitly confirmed (the route checks
 * `confirm: true`); this enforces everything else:
 *  - the draft exists, and is neither sent nor already being sent
 *  - the user is approving the exact revision they reviewed
 *  - every recipient is a real address
 * The draft is locked synchronously before the send, so a double tap can't send twice.
 */
export async function approveAndSend(
  sessionId: string,
  review: { draftId: string; revisionCount: number },
  { send, isConfigError }: ApproveOptions
): Promise<ApproveResult> {
  const draft = sessionStore.getActiveEmailDraft(sessionId);

  if (!draft) return { status: 404, body: { success: false, message: "No active draft to send" } };
  if (draft.status === "sent") {
    return { status: 409, body: { success: false, message: "This email was already sent", activeEmailDraft: draft } };
  }
  if (draft.status === "approved_for_send") {
    return { status: 409, body: { success: false, message: "A send is already in progress for this draft" } };
  }
  if (draft.id !== review.draftId || draft.revisionCount !== review.revisionCount) {
    return {
      status: 409,
      body: {
        success: false,
        message: "The draft changed since you reviewed it. Check the latest version and confirm again.",
        activeEmailDraft: draft,
      },
    };
  }
  const bad = invalidRecipients(draft);
  if (bad.length) {
    return {
      status: 400,
      body: {
        success: false,
        message: `Not a valid email address: ${bad.join(", ")}. Fix the recipients first.`,
      },
    };
  }

  const approved: EmailDraft = { ...draft, status: "approved_for_send", awaitingSendApproval: false };
  sessionStore.setActiveEmailDraft(sessionId, approved);
  try {
    const messageId = await timed("send", { sessionId, draftId: approved.id, revisionCount: approved.revisionCount }, () => send(approved));
    const sent: EmailDraft = { ...approved, status: "sent", sentMessageId: messageId, sentAt: new Date().toISOString() };
    sessionStore.setActiveEmailDraft(sessionId, sent);
    return { status: 200, body: { success: true, messageId, activeEmailDraft: sent } };
  } catch (error) {
    // Unlock so the user can fix the problem and retry.
    sessionStore.setActiveEmailDraft(sessionId, { ...draft, status: "draft", awaitingSendApproval: false });
    return {
      status: isConfigError?.(error) ? 503 : 502,
      body: {
        success: false,
        message: "Send failed; the draft was not sent.",
        details: friendlyError(error).message, // raw error stays in the server log only
      },
    };
  }
}
