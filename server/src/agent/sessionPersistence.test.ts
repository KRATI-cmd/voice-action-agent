import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "./sessionStore";
import type { EmailDraft } from "./types";

const dirs: string[] = [];
const tmpFile = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-"));
  dirs.push(d);
  return path.join(d, "sessions.json");
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const draft = (over: Partial<EmailDraft> = {}): EmailDraft => ({
  id: "d1", to: ["a@example.com"], cc: [], subject: "Hello", body: "Hi there", status: "draft",
  revisionCount: 2, updatedAt: new Date().toISOString(), gmailDraftId: "g1", ...over,
});

describe("session persistence", () => {
  it("restores an in-progress draft and a pending confirmation after a restart", () => {
    const file = tmpFile();
    const before = new SessionStore(file);
    before.setActiveEmailDraft("s1", draft());
    before.setPendingAction("s1", { id: "p1", kind: "delete_task", taskId: "t1", title: "Dentist", createdAt: new Date().toISOString() });

    const after = new SessionStore(file); // "restart"
    expect(after.getActiveEmailDraft("s1")).toMatchObject({ id: "d1", subject: "Hello", revisionCount: 2, gmailDraftId: "g1" });
    expect(after.getPendingAction("s1")?.title).toBe("Dentist");
  });

  it("never resends silently: a send that was in flight comes back as a draft with a warning", () => {
    const file = tmpFile();
    new SessionStore(file).setActiveEmailDraft("s1", draft({ status: "approved_for_send" }));

    const restored = new SessionStore(file).getActiveEmailDraft("s1")!;
    expect(restored.status).toBe("draft");
    expect(restored.recoveryNote).toMatch(/Sent folder/);
  });

  it("keeps sent emails marked as sent", () => {
    const file = tmpFile();
    new SessionStore(file).setActiveEmailDraft("s1", draft({ status: "sent", sentMessageId: "m1" }));
    expect(new SessionStore(file).getActiveEmailDraft("s1")).toMatchObject({ status: "sent", sentMessageId: "m1" });
  });

  it("drops sessions older than the TTL and caps how many are kept", () => {
    const file = tmpFile();
    const old = new SessionStore(file);
    old.setActiveEmailDraft("old", draft());
    old.getOrCreate("old").updatedAt = new Date(Date.now() - 48 * 3600_000).toISOString();
    old.setPendingAction("old", null); // forces a save with the aged timestamp... re-aged below
    const snap = JSON.parse(fs.readFileSync(file, "utf8"));
    snap.sessions.find((s: any) => s.sessionId === "old").updatedAt = new Date(Date.now() - 48 * 3600_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(snap));

    const fresh = new SessionStore(file, { ttlMs: 24 * 3600_000, maxSessions: 2 });
    expect(fresh.getActiveEmailDraft("old")).toBeNull();

    const capped = new SessionStore(tmpFile(), { ttlMs: 24 * 3600_000, maxSessions: 2 });
    for (const id of ["a", "b", "c"]) capped.setActiveEmailDraft(id, draft({ id }));
    const file2 = (capped as any).file as string;
    expect(JSON.parse(fs.readFileSync(file2, "utf8")).sessions).toHaveLength(2);
  });

  it("stores only session data: no tokens or secrets", () => {
    const file = tmpFile();
    new SessionStore(file).setActiveEmailDraft("s1", draft());
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toMatch(/access_token|refresh_token|client_secret|GEMINI|x-access-key/i);
  });

  it("starts empty and doesn't crash on a missing or corrupt file", () => {
    expect(new SessionStore(path.join(os.tmpdir(), "does-not-exist-" + Date.now() + ".json")).getActiveEmailDraft("x")).toBeNull();
    const file = tmpFile();
    fs.writeFileSync(file, "{ not json");
    expect(new SessionStore(file).getActiveEmailDraft("x")).toBeNull();
  });

  it("leaves no temp files behind", () => {
    const file = tmpFile();
    new SessionStore(file).setActiveEmailDraft("s1", draft());
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
