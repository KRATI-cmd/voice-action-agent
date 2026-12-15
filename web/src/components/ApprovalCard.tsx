import type { EmailDraft } from "../types";

interface Props {
  draft: EmailDraft;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Shown only in awaiting_send_approval. Nothing is sent until Confirm Send is pressed (or "yes, send it" is said). */
export function ApprovalCard({ draft, busy, onConfirm, onCancel }: Props) {
  return (
    <section className="card approval" role="alertdialog" aria-label="Approve sending">
      <strong>Send “{draft.subject}” to {draft.to.join(", ")}?</strong>
      <small className="muted">This sends revision {draft.revisionCount} from your Gmail. Say “yes, send it” or tap a button.</small>
      <div className="row">
        <button onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="primary" onClick={onConfirm} disabled={busy}>Confirm Send</button>
      </div>
    </section>
  );
}
