import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useSpeech } from "./useSpeech";
import type { SessionState } from "./types";
import { PhaseBadge } from "./components/PhaseBadge";
import { DraftPreview } from "./components/DraftPreview";
import { ApprovalCard } from "./components/ApprovalCard";
import { PendingActionCard } from "./components/PendingActionCard";
import { Contacts } from "./components/Contacts";

interface Msg { who: "You" | "Agent"; text: string }

function getSessionId() {
  let id = localStorage.getItem("sessionId");
  if (!id) { id = "web-" + Math.random().toString(36).slice(2, 10); localStorage.setItem("sessionId", id); }
  return id;
}

export function App({ sessionId = getSessionId(), speakReplies = true }: { sessionId?: string; speakReplies?: boolean }) {
  // The server's state is the single source of truth: every voice or button action replaces it wholesale.
  const [state, setState] = useState<SessionState | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Voice lands in the box for a quick check before it is sent (misheard names and addresses are common).
  const [autoSend, setAutoSend] = useState(() => localStorage.getItem("autoSend") === "1");
  const [heard, setHeard] = useState(false);

  const add = (who: Msg["who"], t: string) => t && setMsgs((m) => [...m, { who, text: t }]);

  // Restore after reload / server restart.
  useEffect(() => { api.state(sessionId).then(setState).catch(() => {}); }, [sessionId]);
  useEffect(() => { endRef.current?.scrollIntoView?.({ behavior: "smooth" }); }, [msgs]);

  const run = useCallback(
    async (userText: string | null, action: () => Promise<SessionState>) => {
      if (busy) return;
      setBusy(true);
      if (userText) add("You", userText);
      try {
        const next = await action();
        setState(next);
        add("Agent", next.spokenResponse);
        if (speakReplies) speak(next.spokenResponse);
      } catch (e) {
        const message = e instanceof Error ? e.message : "Something went wrong.";
        add("Agent", message);
        if (speakReplies) speak(message);
        api.state(sessionId).then(setState).catch(() => {}); // resync: the server may have moved on
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busy, sessionId, speakReplies]
  );

  const sendTurn = (prompt: string) => {
    const p = prompt.trim();
    if (!p) return;
    setText("");
    setHeard(false);
    void run(p, () => api.turn(sessionId, p));
  };

  const onHeard = (t: string) => {
    if (autoSend) return sendTurn(t);
    setText(t);
    setHeard(true);
    inputRef.current?.focus();
  };

  const { supported, listening, error, toggle, speak } = useSpeech(onHeard, (live) => setText(live));

  const draft = state?.activeDraft ?? null;
  const phase = state?.phase ?? "idle";

  return (
    <main className="app">
      <header>
        <h1>Voice Action Agent</h1>
        <PhaseBadge phase={phase} />
      </header>

      <div className="log" aria-live="polite">
        {msgs.length === 0 && <p className="muted">Try: “Draft an email to boss@example.com asking for leave tomorrow.”</p>}
        {msgs.map((m, i) => (<p key={i} className={`msg ${m.who === "You" ? "me" : "agent"}`}><b>{m.who}:</b> {m.text}</p>))}
        <div ref={endRef} />
      </div>

      {draft && (
        <DraftPreview
          // key resets the edit form whenever the server hands back a new revision
          key={`${draft.id}-${draft.revisionCount}`}
          draft={draft}
          busy={busy}
          onSave={phase === "drafting" || phase === "awaiting_send_approval" ? (f) => run(null, () => api.edit(sessionId, draft.id, f)) : undefined}
        />
      )}

      {phase === "drafting" && draft && (
        <button className="primary wide" disabled={busy} onClick={() => run(null, () => api.requestSend(sessionId, draft.id, draft.revisionCount))}>
          Send…
        </button>
      )}

      {phase === "awaiting_send_approval" && draft && (
        <ApprovalCard
          draft={draft}
          busy={busy}
          onConfirm={() => run(null, () => api.approveSend(sessionId, draft.id, draft.revisionCount))}
          onCancel={() => run(null, () => api.cancelSend(sessionId))}
        />
      )}

      {phase === "awaiting_action_confirmation" && state?.pendingAction && (
        <PendingActionCard action={state.pendingAction} busy={busy} onResolve={(ok) => run(null, () => api.resolveAction(sessionId, state.pendingAction!.id, ok))} />
      )}

      {error && <p className="warn">{error}</p>}
      {listening && <p className="heard">Listening… speak your whole message, then tap 🎤 again when you're done.</p>}
      {heard && !listening && <p className="heard">Check what I heard. Fix it if needed, then tap ➤.</p>}

      <form className="composer" onSubmit={(e) => { e.preventDefault(); sendTurn(text); }}>
        {supported && (
          <button type="button" className={listening ? "mic on" : "mic"} onClick={toggle} aria-label={listening ? "Stop listening" : "Start listening"}>🎤</button>
        )}
        <input ref={inputRef} value={text} onChange={(e) => { setText(e.target.value); setHeard(false); }} placeholder={listening ? "Listening…" : "Type or tap the mic"} disabled={busy} />
        <button type="submit" className="primary" disabled={busy || !text.trim()}>{busy ? "…" : "➤"}</button>
      </form>

      <label className="toggle">
        <input
          type="checkbox"
          checked={autoSend}
          onChange={(e) => { setAutoSend(e.target.checked); localStorage.setItem("autoSend", e.target.checked ? "1" : "0"); }}
        />
        Send voice automatically (skip the check)
      </label>

      <Contacts />
    </main>
  );
}
