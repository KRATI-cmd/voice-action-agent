import type { PendingAction } from "../types";

export function PendingActionCard({ action, busy, onResolve }: { action: PendingAction; busy: boolean; onResolve: (approve: boolean) => void }) {
  return (
    <section className="card approval" role="alertdialog" aria-label="Confirm action">
      <strong>Delete the task “{action.title}”?</strong>
      <div className="row actions">
        <button onClick={() => onResolve(false)} disabled={busy}>Cancel</button>
        <button className="primary" onClick={() => onResolve(true)} disabled={busy}>Yes, delete</button>
      </div>
    </section>
  );
}
