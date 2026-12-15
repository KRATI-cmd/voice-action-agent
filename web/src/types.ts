// Mirrors the server's SessionState (server/src/agent/sessionManager.ts).
export type Phase =
  | "idle"
  | "drafting"
  | "awaiting_send_approval"
  | "sending"
  | "sent"
  | "awaiting_action_confirmation";

export interface EmailDraft {
  id: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  status: "draft" | "approved_for_send" | "sent";
  revisionCount: number;
  gmailDraftId?: string;
  recoveryNote?: string;
  awaitingSendApproval?: boolean;
}

export interface PendingAction {
  id: string;
  kind: "delete_task";
  title: string;
}

export interface SessionState {
  success: boolean;
  sessionId: string;
  phase: Phase;
  activeDraft: EmailDraft | null;
  pendingAction: PendingAction | null;
  spokenResponse: string;
  naukriOutput: unknown | null;
  code?: string;
}
