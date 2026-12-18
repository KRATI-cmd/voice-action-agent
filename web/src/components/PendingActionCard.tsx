import type { PendingAction } from "../types";

export function PendingActionCard({ action, busy, onResolve }: { action: PendingAction; busy: boolean; onResolve: (approve: boolean) => void }) {
  const apply = action.kind === "apply_job";
  return (
    <section className="card approval" role="alertdialog" aria-label="Confirm action">
      {apply ? (
        <>
          <strong>Apply to {action.title} on Naukri?</strong>
          <small className="muted">This submits your Naukri profile to the employer and can't be undone. Chrome opens on the computer running the server. Say “yes, apply” or tap Confirm.</small>
        </>
      ) : (
        <strong>Delete the task “{action.title}”?</strong>
      )}
      <div className="row actions">
        <button onClick={() => onResolve(false)} disabled={busy}>Cancel</button>
        <button className="primary" onClick={() => onResolve(true)} disabled={busy}>{apply ? "Confirm apply" : "Yes, delete"}</button>
      </div>
    </section>
  );
}
