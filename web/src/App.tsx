import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useSpeech } from "./useSpeech";
import type { SessionState } from "./types";
import { PhaseBadge } from "./components/PhaseBadge";
import { DraftPreview } from "./components/DraftPreview";
import { ApprovalCard } from "./components/ApprovalCard";
import { PendingActionCard } from "./components/PendingActionCard";
import { Contacts } from "./components/Contacts";
import { JobPrepCard } from "./components/JobPrepCard";
import { JobsPanel } from "./components/JobsPanel";
import { jobsApi } from "./api";
import { toSpeech } from "./toSpeech";

interface Msg { who: "You" | "Agent"; text: string }

function getSessionId() {
  let id = localStorage.getItem("sessionId");
  if (!id) { id = "web-" + Math.random().toString(36).slice(2, 10); localStorage.setItem("sessionId", id); }
  return id;
}

export function App({ sessionId = getSessionId(), speakReplies: speakAllowed = true }: { sessionId?: string; speakReplies?: boolean }) {
  // Speaker switch (remembered). The full reply is always shown on screen either way.
  const [speakOn, setSpeakOn] = useState(() => localStorage.getItem("speakOff") !== "1");
  const speakReplies = speakAllowed && speakOn;
  // The server's state is the single source of truth: every voice or button action replaces it wholesale.
  const [state, setState] = useState<SessionState | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const approvalRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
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
        if (speakReplies) speak(toSpeech(next.spokenResponse));
      } catch (e) {
        const message = e instanceof Error ? e.message : "Something went wrong.";
        add("Agent", message);
        if (speakReplies) speak(toSpeech(message));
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
    // While the approval card is open a spoken phrase is never sent on its own: you always see it first.
    // That keeps background speech, or the speaker's own voice, from confirming a send.
    if (autoSend && stateRef.current?.phase !== "awaiting_send_approval") return sendTurn(t);
    setText(t);
    setHeard(true);
    inputRef.current?.focus();
  };

  const { supported, listening, speaking, error, notice, toggle, speak, stopSpeaking } = useSpeech(onHeard, (live) => setText(live));

  // Barge-in from the keyboard: Escape cuts the agent off mid-sentence.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") stopSpeaking(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stopSpeaking]);

  const stateRef = useRef(state);
  stateRef.current = state;
  const micProblem = !supported
    ? "Voice input needs Chrome or Edge. You can still type."
    : !window.isSecureContext
      ? "The microphone only works on https:// or localhost. Open the https link."
      : "";
  const draft = state?.activeDraft ?? null;
  const latestReply = [...msgs].reverse().find((m) => m.who === "Agent")?.text;
  const phase = state?.phase ?? "idle";
  busyRef.current = busy;

  // While the server checks the jobs in the background, refresh by itself until it's done.
  const checking = Boolean(state?.naukriOutput?.checking);
  useEffect(() => {
    if (!checking) return;
    const t = setInterval(() => { if (!busyRef.current) api.state(sessionId).then(setState).catch(() => {}); }, 4000);
    return () => clearInterval(t);
  }, [checking, sessionId]);
  useEffect(() => {
    if (phase === "awaiting_send_approval") approvalRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }, [phase]);

  return (
    <main className="app">
      <header>
        <h1>Voice Action Agent</h1>
        <PhaseBadge phase={phase} />
      </header>

      <div className="scroll">
      <div className="log" aria-live="polite">
        {msgs.length === 0 && <p className="muted hint">Try: “Draft an email to boss@example.com asking for leave tomorrow.”</p>}
        {msgs.map((m, i) => (<p key={i} className={`msg ${m.who === "You" ? "me" : "agent"}`}><span className="who">{m.who}</span>{m.text}</p>))}
        <div ref={endRef} />
      </div>

      {latestReply && <p className="reply" aria-label="Latest reply">🔊 {latestReply}</p>}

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
          Review &amp; Send
        </button>
      )}

      {phase === "awaiting_send_approval" && draft && (
        <div ref={approvalRef}>
          <ApprovalCard
            draft={draft}
            busy={busy}
            onConfirm={() => run(null, () => api.approveSend(sessionId, draft.id, draft.revisionCount))}
            onCancel={() => run(null, () => api.cancelSend(sessionId))}
          />
        </div>
      )}

      {phase === "awaiting_action_confirmation" && state?.pendingAction && (
        <PendingActionCard action={state.pendingAction} busy={busy} onResolve={(ok) => run(null, () => api.resolveAction(sessionId, state.pendingAction!.id, ok))} />
      )}

      {state?.jobPrep && <JobPrepCard prep={state.jobPrep} />}

      <details className="settings">
        <summary>⚙ Settings</summary>
      <label className="toggle">
        <input
          type="checkbox"
          checked={speakOn}
          onChange={(e) => {
            setSpeakOn(e.target.checked);
            localStorage.setItem("speakOff", e.target.checked ? "0" : "1");
            if (!e.target.checked && "speechSynthesis" in window) speechSynthesis.cancel();
          }}
        />
        Speak replies aloud
      </label>
      <label className="toggle">
        <input
          type="checkbox"
          checked={autoSend}
          onChange={(e) => { setAutoSend(e.target.checked); localStorage.setItem("autoSend", e.target.checked ? "1" : "0"); }}
        />
        Send voice automatically (skip the check)
      </label>
      </details>

      <details className="settings jobs-fold" open={Boolean(state?.naukriOutput)}>
        <summary>💼 Jobs</summary>
        <JobsPanel
          criteria={state?.jobCriteria ?? { keywords: "", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true }}
          result={state?.naukriOutput ?? null}
          busy={busy}
          onSaveCriteria={(c) => run(null, async () => {
            await jobsApi.saveCriteria(c);
            return { ...(await api.state(sessionId)), spokenResponse: "Search criteria saved." };
          })}
          onApply={(jobId) => run(null, () => api.jobApply(sessionId, jobId))}
          onSaveAndSearch={(c) => run(null, async () => {
            await jobsApi.saveCriteria(c);
            return api.jobSearch(sessionId);
          })}
        />
      </details>

      <Contacts />
      </div>

      <div className="dock">
      {(error || micProblem || notice) && <p className="warn" role="status">{error || micProblem || notice}</p>}
      {speaking && <button type="button" className="stop" onClick={stopSpeaking}>■ Stop speaking</button>}
      {listening && <p className="heard">Listening… speak your whole message, then tap 🎤 again when you're done.</p>}
      {heard && !listening && <p className="heard">Check what I heard. Fix it if needed, then tap ➤.</p>}

      <form className="composer" onSubmit={(e) => { e.preventDefault(); sendTurn(text); }}>
        <button
          type="button"
          className={listening ? "mic on" : "mic"}
          onClick={toggle}
          disabled={Boolean(micProblem)}
          aria-label={listening ? "Stop listening" : "Start listening"}
        >🎤</button>
        <input ref={inputRef} value={text} onChange={(e) => { setText(e.target.value); setHeard(false); }} placeholder={listening ? "Listening…" : "Type or tap the mic"} disabled={busy} />
        <button type="submit" className="primary" disabled={busy || !text.trim()}>{busy ? "…" : "➤"}</button>
      </form>
      </div>

    </main>
  );
}
