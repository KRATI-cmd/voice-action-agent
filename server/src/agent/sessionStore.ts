import fs from "node:fs";
import path from "node:path";
import { AgentSession, EmailDraft, PendingAction } from "./types.js";
import type { JobSearchResult } from "../jobs/types.js";
import type { JobPrep } from "./actionSchemas.js";
import { log } from "../logger.js";

const DAY_MS = 24 * 60 * 60_000;

interface Snapshot {
  version: 1;
  sessions: AgentSession[];
}

/**
 * In-memory sessions, mirrored to a JSON file after every change so a restart or dropped connection
 * doesn't lose an in-progress draft or pending confirmation. Only session metadata is stored
 * (draft fields, pending action, timestamps): never OAuth tokens or API keys.
 */
export class SessionStore {
  private sessions = new Map<string, AgentSession>();

  constructor(
    private readonly file?: string,
    private readonly opts: { ttlMs: number; maxSessions: number } = { ttlMs: DAY_MS, maxSessions: 200 }
  ) {
    if (file) this.load();
  }

  getOrCreate(sessionId: string): AgentSession {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const fresh: AgentSession = { sessionId, activeEmailDraft: null, pendingAction: null, updatedAt: new Date().toISOString() };
    this.sessions.set(sessionId, fresh);
    return fresh;
  }

  setActiveEmailDraft(sessionId: string, draft: EmailDraft): AgentSession {
    const session = this.getOrCreate(sessionId);
    const from = session.activeEmailDraft?.status ?? "none";
    if (from !== draft.status || session.activeEmailDraft?.id !== draft.id) {
      log.info("phase", { sessionId, draftId: draft.id, from, to: draft.status, revisionCount: draft.revisionCount });
    }
    session.activeEmailDraft = draft;
    session.updatedAt = new Date().toISOString();
    this.persist();
    return session;
  }

  getActiveEmailDraft(sessionId: string): EmailDraft | null {
    return this.getOrCreate(sessionId).activeEmailDraft;
  }

  getPendingAction(sessionId: string): PendingAction | null {
    return this.getOrCreate(sessionId).pendingAction;
  }

  getJobSearch(sessionId: string): JobSearchResult | null {
    return this.getOrCreate(sessionId).jobSearch ?? null;
  }

  setJobSearch(sessionId: string, result: JobSearchResult | null): void {
    const session = this.getOrCreate(sessionId);
    session.jobSearch = result;
    session.updatedAt = new Date().toISOString();
    this.persist();
  }

  getJobPrep(sessionId: string) {
    return this.getOrCreate(sessionId).jobPrep ?? null;
  }

  setJobPrep(sessionId: string, prep: JobPrep | null): void {
    const session = this.getOrCreate(sessionId);
    session.jobPrep = prep;
    session.updatedAt = new Date().toISOString();
    this.persist();
  }

  setPendingAction(sessionId: string, action: PendingAction | null): void {
    const session = this.getOrCreate(sessionId);
    session.pendingAction = action;
    session.updatedAt = new Date().toISOString();
    this.persist();
  }

  // ---- persistence ----

  private load() {
    try {
      const snap = JSON.parse(fs.readFileSync(this.file!, "utf8")) as Snapshot;
      if (snap.version !== 1 || !Array.isArray(snap.sessions)) throw new Error("unrecognised snapshot format");
      const cutoff = Date.now() - this.opts.ttlMs;
      let restored = 0;
      for (const s of snap.sessions) {
        if (!s?.sessionId || Date.parse(s.updatedAt) < cutoff) continue;
        const draft = s.activeEmailDraft ? this.recover(s.activeEmailDraft) : null;
        this.sessions.set(s.sessionId, {
          sessionId: s.sessionId,
          activeEmailDraft: draft,
          pendingAction: s.pendingAction ?? null,
          jobSearch: s.jobSearch ?? null,
          jobPrep: s.jobPrep ?? null,
          updatedAt: s.updatedAt,
        });
        restored++;
      }
      log.info("sessions_restored", { restored, file: path.basename(this.file!) });
    } catch (error: any) {
      if (error?.code !== "ENOENT") log.warn("sessions_restore_failed", { error }); // a missing file is normal on first run
    }
  }

  /** A send that was in flight when the process died has an unknown outcome: never silently resend. */
  private recover(draft: EmailDraft): EmailDraft {
    if (draft.status !== "approved_for_send") return draft;
    log.warn("send_interrupted", { draftId: draft.id });
    return {
      ...draft,
      status: "draft",
      recoveryNote: "The server restarted while this email was being sent. Check your Sent folder before sending it again.",
    };
  }

  private persist() {
    if (!this.file) return;
    try {
      const sessions = [...this.sessions.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, this.opts.maxSessions);
      const snap: Snapshot = { version: 1, sessions };
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snap)); // atomic: write aside, then rename over the real file
      fs.renameSync(tmp, this.file);
    } catch (error) {
      log.warn("sessions_persist_failed", { error }); // never fail a user's turn because the disk write failed
    }
  }
}

// Default store. Set SESSION_STORE_PATH="" to keep sessions in memory only (tests do this).
const configured = process.env.SESSION_STORE_PATH;
const file = configured === undefined ? "./data/sessions.json" : configured;
export const sessionStore = new SessionStore(file ? path.resolve(process.cwd(), file) : undefined);
