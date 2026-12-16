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
      <dl>
        <dt>To</dt><dd>{draft.to.join(", ")}</dd>
        {draft.cc.length > 0 && (<><dt>Cc</dt><dd>{draft.cc.join(", ")}</dd></>)}
        <dt>Subject</dt><dd>{draft.subject}</dd>
      </dl>
      <pre className="body" aria-label="Email body preview">{draft.body}</pre>
      <small className="muted">This sends revision {draft.revisionCount} from your Gmail. Say “yes, send it”, or tap a button.</small>
      <div className="row actions">
        <button onClick={onCancel} disabled={busy}>Keep Editing</button>
        <button className="primary" onClick={onConfirm} disabled={busy}>Confirm Send</button>
      </div>
    </section>
  );
}
