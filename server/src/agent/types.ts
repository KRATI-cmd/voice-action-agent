export interface EmailDraft {
  id: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  status: "draft" | "approved_for_send" | "sent";
  revisionCount: number;
  updatedAt: string;
  /** Id of the matching draft in Gmail, once synced. */
  gmailDraftId?: string;
  /** Gmail message id, once sent. */
  sentMessageId?: string;
  sentAt?: string;
  /** Set when a restart interrupted a send: the user must check Sent before sending again. */
  recoveryNote?: string;
  /** The user asked to send and the approval card is showing; cleared by any edit, cancel or send. */
  awaitingSendApproval?: boolean;
}

/** A side-effecting action the agent prepared but the user hasn't confirmed yet. */
export interface PendingAction {
  id: string;
  kind: "delete_task" | "apply_job";
  /** delete_task: the Google Task to remove. */
  taskId?: string;
  /** apply_job: the listing to apply to (from the latest search). */
  jobId?: string;
  /** What the user sees: the task title, or "Role at Company". */
  title: string;
  createdAt: string;
}

import type { JobSearchResult } from "../jobs/types.js";
import type { JobPrep } from "./actionSchemas.js";

export interface AgentSession {
  sessionId: string;
  activeEmailDraft: EmailDraft | null;
  pendingAction: PendingAction | null;
  /** The latest job search (read-only listings). */
  jobSearch?: JobSearchResult | null;
  /** The latest application-prep checklist (advice only; nothing was applied). */
  jobPrep?: JobPrep | null;
  updatedAt: string;
}
