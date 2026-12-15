import type { Phase } from "../types";

const LABELS: Record<Phase, string> = {
  idle: "Ready",
  drafting: "Drafting",
  awaiting_send_approval: "Awaiting approval",
  sending: "Sending…",
  sent: "Sent ✓",
  awaiting_action_confirmation: "Confirm action",
};

export function PhaseBadge({ phase }: { phase: Phase }) {
  return (
    <span className={`badge phase-${phase}`} data-testid="phase-badge">
      {LABELS[phase]}
    </span>
  );
}
