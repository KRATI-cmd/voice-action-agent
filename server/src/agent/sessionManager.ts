import { sessionStore } from "./sessionStore.js";
import { runAgentTurn } from "./router.js";
import { approveAndSend, type ApproveOptions } from "./approvalGuard.js";
import { confirmPendingAction, cancelPendingAction, type JobApplier } from "./taskTools.js";
import { executeApply } from "./jobActions.js";
import { withSessionLock } from "./sessionLock.js";
import { invalidRecipients } from "./emailTools.js";
import { googleTasksApi, type TasksApi } from "../services/tasksService.js";
import type { AgentSession, EmailDraft, PendingAction } from "./types.js";
import { criteriaStore } from "../jobs/criteriaStore.js";
import type { JobCriteria, JobSearchResult } from "../jobs/types.js";
import type { JobPrep } from "./actionSchemas.js";

/**
 * Where a session is in its lifecycle. Derived from the stored draft / pending action, so it can
 * never disagree with them (and survives restarts for free).
 */
export type Phase =
  | "idle" //                       nothing in progress
  | "drafting" //                   a draft exists and can be revised
  | "awaiting_send_approval" //     the user asked to send; waiting for Confirm / Cancel
  | "sending" //                    send in flight (draft locked)
  | "sent" //                       delivered
  | "awaiting_action_confirmation"; // e.g. deleting a task

export function derivePhase(session: Pick<AgentSession, "activeEmailDraft" | "pendingAction">): Phase {
  if (session.pendingAction) return "awaiting_action_confirmation";
  const draft = session.activeEmailDraft;
  if (!draft) return "idle";
  if (draft.status === "sent") return "sent";
  if (draft.status === "approved_for_send") return "sending";
  return draft.awaitingSendApproval ? "awaiting_send_approval" : "drafting";
}

/** What every session endpoint returns: the spoken reply plus the state the UI should render. */
export interface SessionState {
  success: boolean;
  sessionId: string;
  phase: Phase;
  activeDraft: EmailDraft | null;
  pendingAction: PendingAction | null;
  spokenResponse: string;
  /** The latest job search (read-only listings), or null. */
  naukriOutput: JobSearchResult | null;
  /** The latest application checklist, or null. */
  jobPrep: JobPrep | null;
  /** The saved search criteria, so the form always shows what the agent will use. */
  jobCriteria: JobCriteria;
  /** Extra detail for the turn (tool results, Gmail sync) — informational. */
  toolResults?: unknown;
  gmailSync?: unknown;
  /** Present on failures. */
  code?: string;
}

export function sessionState(sessionId: string, spokenResponse = "", extra: Partial<SessionState> = {}): SessionState {
  const session = sessionStore.getOrCreate(sessionId);
  return {
    success: true,
    sessionId,
    phase: derivePhase(session),
    activeDraft: session.activeEmailDraft,
    pendingAction: session.pendingAction,
    spokenResponse,
    naukriOutput: session.jobSearch ?? null,
    jobPrep: session.jobPrep ?? null,
    jobCriteria: criteriaStore.get(),
    ...extra,
  };
}

// Spoken intents handled here (not by the model) so "send" can never be reinterpreted or hallucinated.
const YES_SEND = /^\s*(yes|yeah|yep|confirm(ed)?)\b[\s,.!]*(please\s+)?(send|go ahead)(\s+(it|the email|now|it now))?[\s.!]*$/i;
const SEND_ONLY = /^\s*(please\s+)?send(\s+(it|the email|it now|now))?[\s.!]*$/i;
const YES_APPLY = /^\s*(?:(?:yes|yeah|yep|confirm(?:ed)?|go ahead)[\s,.!]+)?apply(?:\s+(?:now|to it|for it|please))?[\s.!]*$/i;
const YES_WORD = "yes|yeah|yep|yup|sure|ok|okay|confirm(?:ed)?|do it|go ahead|delete it|remove it";
const YES_PENDING = new RegExp(`^\\s*(?:${YES_WORD})(?:[\\s,.!]+(?:${YES_WORD}|please|that))*[\\s.!]*$`, "i");
// Only a bare "no" / "cancel" counts. "No wait, delete milk instead" is a correction and must reach the model.
const NO_WORD = "no|nope|cancel|stop|wait|never ?mind|don'?t(?: (?:send|delete|do) (?:it|that))?";
const CANCEL = new RegExp(`^\\s*(?:${NO_WORD})(?:[\\s,.!]+(?:${NO_WORD}|please|thanks|thank you|it|that))*[\\s.!]*$`, "i");

export interface ManagerDeps {
  sender: ApproveOptions;
  tasksApi?: TasksApi;
  /** Runs a confirmed job application. Defaults to the real one; tests inject a fake. */
  jobApplier?: JobApplier;
}

/** A tiny result carrier so each branch can return a status alongside the state. */
export interface ManagerResult {
  status: number;
  body: SessionState;
}

const ok = (body: SessionState): ManagerResult => ({ status: 200, body });
const fail = (status: number, sessionId: string, message: string, code: string): ManagerResult => ({
  status,
  body: sessionState(sessionId, message, { success: false, code }),
});

function reviewKey(draft: EmailDraft) {
  return { draftId: draft.id, revisionCount: draft.revisionCount };
}

async function sendDraft(sessionId: string, review: { draftId: string; revisionCount: number }, deps: ManagerDeps): Promise<ManagerResult> {
  const result = await approveAndSend(sessionId, review, deps.sender);
  const body = result.body as { success?: boolean; message?: string; details?: string };
  if (result.status === 200) return ok(sessionState(sessionId, "Sent."));
  const message = [body.message, body.details].filter(Boolean).join(" ");
  return { status: result.status, body: sessionState(sessionId, message || "Send failed.", { success: false, code: "send_failed" }) };
}

/** One spoken / typed turn. Handles send intents itself; everything else goes to the model. */
export async function handleTurn(sessionId: string, prompt: string, deps: ManagerDeps): Promise<ManagerResult> {
  const text = prompt.trim();

  // 1) A pending non-email action ("delete task X?") consumes yes / no first.
  const pending = sessionStore.getPendingAction(sessionId);
  if (pending) {
    if (pending.kind === "apply_job") {
      // Applying can't be undone, so a bare "yes" (which background speech or an echo can produce) is not enough.
      if (YES_APPLY.test(text)) return resolveAction(sessionId, pending.id, true, deps);
      if (YES_PENDING.test(text)) {
        return ok(sessionState(sessionId, `To apply to ${pending.title}, say "yes, apply" or tap Confirm. Say cancel to stop.`));
      }
    } else if (YES_PENDING.test(text)) return resolveAction(sessionId, pending.id, true, deps);
    if (CANCEL.test(text)) return resolveAction(sessionId, pending.id, false, deps);
  }

  // 2) Send intents operate on the current draft and never reach the model.
  const draft = sessionStore.getActiveEmailDraft(sessionId);
  if (draft && draft.status === "draft") {
    // "yes, send it" only sends once the approval card is open. Said any earlier (or picked up from
    // background speech or the speaker), it just opens the card, so no single utterance can send mail.
    if (YES_SEND.test(text)) {
      return draft.awaitingSendApproval ? sendDraft(sessionId, reviewKey(draft), deps) : requestSendApproval(sessionId, draft.id, draft.revisionCount);
    }
    if (SEND_ONLY.test(text)) return requestSendApproval(sessionId, draft.id, draft.revisionCount);
    if (draft.awaitingSendApproval && CANCEL.test(text)) return cancelSendApproval(sessionId);
  }

  // A send phrase after the email is already out is answered here, never by the model.
  if (draft?.status === "sent" && (YES_SEND.test(text) || SEND_ONLY.test(text))) {
    return fail(409, sessionId, "That email was already sent. Say \"new email\" to start another.", "already_sent");
  }

  // 3) Anything else: the model. Revising the draft clears a pending approval (see executeReviseEmail).
  const result = await runAgentTurn(sessionId, text, deps.tasksApi ?? googleTasksApi);
  return ok(sessionState(sessionId, result.replyText, { toolResults: result.toolResults, gmailSync: result.gmailSync }));
}

/** "Send it" opens the approval card; it does not send. */
export function requestSendApproval(sessionId: string, draftId: string, revisionCount: number): Promise<ManagerResult> {
  return withSessionLock(sessionId, async () => {
    const draft = sessionStore.getActiveEmailDraft(sessionId);
    if (!draft || draft.id !== draftId || draft.revisionCount !== revisionCount) {
      return fail(409, sessionId, "That draft changed. Check the latest version first.", "stale_draft");
    }
    if (draft.status !== "draft") return fail(409, sessionId, "This email can't be sent from its current state.", "bad_state");
    const bad = invalidRecipients(draft);
    if (bad.length) return fail(400, sessionId, `Not a valid email address: ${bad.join(", ")}. Fix the recipients first.`, "invalid_recipients");
    if (!draft.to.length) return fail(400, sessionId, "Who should I send this to?", "no_recipients");

    sessionStore.setActiveEmailDraft(sessionId, { ...draft, awaitingSendApproval: true });
    return ok(sessionState(sessionId, `Send "${draft.subject}" to ${draft.to.join(", ")}? Say yes, send it, or tap Confirm Send.`));
  });
}

export function cancelSendApproval(sessionId: string): Promise<ManagerResult> {
  return withSessionLock(sessionId, async () => {
    const draft = sessionStore.getActiveEmailDraft(sessionId);
    if (draft && draft.status === "draft" && draft.awaitingSendApproval) {
      sessionStore.setActiveEmailDraft(sessionId, { ...draft, awaitingSendApproval: false });
    }
    return ok(sessionState(sessionId, "Okay, not sending."));
  });
}

async function resolveAction(sessionId: string, actionId: string, approve: boolean, deps: ManagerDeps): Promise<ManagerResult> {
  const result = await withSessionLock(sessionId, async () =>
    approve ? confirmPendingAction(sessionId, actionId, deps.tasksApi ?? googleTasksApi, deps.jobApplier ?? ((sid, p) => executeApply(sid, p))) : cancelPendingAction(sessionId)
  );
  const body = result.body as { success?: boolean; message?: string; replyText?: string };
  const message = body.message ?? body.replyText ?? (approve ? "Done." : "Okay, cancelled.");
  return { status: result.status, body: sessionState(sessionId, message, { success: result.status < 400 }) };
}

export interface ConfirmInput {
  decision: "approve" | "cancel";
  /** Required to approve a send: the exact version the user reviewed. */
  draftId?: string;
  revisionCount?: number;
  /** Which pending item is being answered. */
  target?: "send" | "action";
  actionId?: string;
}

/** Button path: Confirm Send / Cancel on the approval card, or confirm/cancel of a pending action. */
export async function handleConfirm(sessionId: string, input: ConfirmInput, deps: ManagerDeps): Promise<ManagerResult> {
  const session = sessionStore.getOrCreate(sessionId);
  const target = input.target ?? (session.pendingAction ? "action" : "send");

  if (target === "action") {
    const pending = session.pendingAction;
    if (!pending) return fail(404, sessionId, "There's nothing waiting for confirmation.", "no_pending");
    if (input.actionId && input.actionId !== pending.id) return fail(409, sessionId, "That request has expired.", "stale_action");
    return resolveAction(sessionId, pending.id, input.decision === "approve", deps);
  }

  if (input.decision === "cancel") return cancelSendApproval(sessionId);

  const draft = session.activeEmailDraft;
  if (!draft) return fail(404, sessionId, "No active draft to send.", "no_draft");
  if (!input.draftId || input.revisionCount === undefined) {
    return fail(400, sessionId, "draftId and revisionCount are required to send.", "bad_request");
  }
  // The send button only exists in awaiting_send_approval; refuse a send that skipped the approval step.
  if (draft.status === "draft" && !draft.awaitingSendApproval) {
    return fail(409, sessionId, "Open the approval card first (say \"send it\").", "not_awaiting_approval");
  }
  return sendDraft(sessionId, { draftId: input.draftId, revisionCount: input.revisionCount }, deps);
}
