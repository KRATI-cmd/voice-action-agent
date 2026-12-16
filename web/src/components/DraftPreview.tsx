import { useState } from "react";
import type { EmailDraft } from "../types";

export interface DraftFields { to: string[]; cc: string[]; subject: string; body: string }

const split = (s: string) => s.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

interface Props {
  draft: EmailDraft;
  /** Present only while editing is allowed (drafting / awaiting approval). */
  onSave?: (fields: DraftFields) => void;
  busy?: boolean;
}

export function DraftPreview({ draft, onSave, busy }: Props) {
  const [editing, setEditing] = useState(false);
  const [to, setTo] = useState("");
  const [cc, setCc] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  const start = () => {
    setTo(draft.to.join(", ")); setCc(draft.cc.join(", ")); setSubject(draft.subject); setBody(draft.body);
    setEditing(true);
  };

  if (editing && onSave) {
    return (
      <form
        className="card"
        aria-label="Edit draft"
        onSubmit={(e) => { e.preventDefault(); onSave({ to: split(to), cc: split(cc), subject, body }); setEditing(false); }}
      >
        <label>To<input value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label>Cc<input value={cc} onChange={(e) => setCc(e.target.value)} /></label>
        <label>Subject<input value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
        <label>Body<textarea rows={6} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        <div className="row">
          <button type="button" onClick={() => setEditing(false)}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>Save</button>
        </div>
      </form>
    );
  }

  return (
    <article className="card" aria-label="Email draft">
      <dl>
        <dt>To</dt>
        <dd>{draft.to.join(", ") || <em>nobody yet</em>}</dd>
        {draft.cc.length > 0 && (<><dt>Cc</dt><dd>{draft.cc.join(", ")}</dd></>)}
        <dt>Subject</dt>
        <dd>{draft.subject}</dd>
      </dl>
      <pre className="body">{draft.body}</pre>
      <div className="row between">
        <small className="muted">
          Draft {draft.id} · revision {draft.revisionCount}
          {draft.gmailDraftId ? " · saved in Gmail Drafts" : ""}
        </small>
        {onSave && <button onClick={start} disabled={busy}>✎ Edit</button>}
      </div>
      {draft.recoveryNote && <p className="warn">{draft.recoveryNote}</p>}
    </article>
  );
}
