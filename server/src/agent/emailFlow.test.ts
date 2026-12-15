import { describe, expect, it } from "vitest";
import { executeDraftEmail, executeReviseEmail, invalidRecipients, normalizeAddress } from "./emailTools";
import { sessionStore } from "./sessionStore";

let n = 0;
const newSession = () => `unit-${Date.now()}-${n++}`;

describe("normalizeAddress (spoken email cleanup)", () => {
  it.each([
    ["krati dot joshi at example dot com", "krati.joshi@example.com"],
    ["joshi kriti at the rate gmail dot com", "joshikriti@gmail.com"],
    ["J O S H I 0 3 @ gmail . com", "joshi03@gmail.com"],
    ["  Joshi.Kriti03@Gmail.com ", "joshi.kriti03@gmail.com"],
  ])("%s -> %s", (spoken, expected) => {
    expect(normalizeAddress(spoken)).toBe(expected);
  });

  it("leaves plain names alone instead of mangling them", () => {
    expect(normalizeAddress("Rahul Sharma")).toBe("Rahul Sharma");
    expect(normalizeAddress("the manager at home")).toBe("the manager at home");
  });

  it("still flags an address that can't be repaired", () => {
    expect(invalidRecipients({ to: [normalizeAddress("Rahul Sharma")], cc: [] })).toEqual(["Rahul Sharma"]);
    expect(invalidRecipients({ to: ["a@b.com"], cc: ["nope"] })).toEqual(["nope"]);
  });
});

describe("draft session: multi-turn updates", () => {
  it("revises one draft across turns without creating a new one", () => {
    const sid = newSession();
    const first = executeDraftEmail(sid, { to: ["rahul at example dot com"], subject: "Sync", body: "Hi\\n\\nMonday 3 PM?" });
    expect(first.ok).toBe(true);
    const id = sessionStore.getActiveEmailDraft(sid)!.id;

    executeReviseEmail(sid, { body: "Hey, Monday 4:30 PM?", changeSummary: "time" });
    executeReviseEmail(sid, { cc: ["priya@example.com"], changeSummary: "cc" });
    executeReviseEmail(sid, { subject: "Demo Sync", changeSummary: "subject" });

    const d = sessionStore.getActiveEmailDraft(sid)!;
    expect(d.id).toBe(id);
    expect(d.revisionCount).toBe(3);
    expect(d.to).toEqual(["rahul@example.com"]); // spoken address was normalised
    expect(d.cc).toEqual(["priya@example.com"]);
    expect(d.subject).toBe("Demo Sync");
    expect(d.body).toBe("Hey, Monday 4:30 PM?");
    expect(d.status).toBe("draft");
  });

  it("converts escaped newlines the model sometimes returns into real line breaks", () => {
    const sid = newSession();
    executeDraftEmail(sid, { to: ["a@b.com"], subject: "s", body: "Hi,\\n\\nBest" });
    expect(sessionStore.getActiveEmailDraft(sid)!.body).toBe("Hi,\n\nBest");
  });

  it("refuses to revise when there is no draft, and when it was already sent", () => {
    const sid = newSession();
    expect(executeReviseEmail(sid, { body: "x", changeSummary: "x" }).ok).toBe(false);

    executeDraftEmail(sid, { to: ["a@b.com"], subject: "s", body: "b" });
    const d = sessionStore.getActiveEmailDraft(sid)!;
    sessionStore.setActiveEmailDraft(sid, { ...d, status: "sent" });
    expect(executeReviseEmail(sid, { body: "changed", changeSummary: "x" }).ok).toBe(false);
    expect(sessionStore.getActiveEmailDraft(sid)!.body).toBe("b");
  });

  it("keeps sessions independent", () => {
    const a = newSession(), b = newSession();
    executeDraftEmail(a, { to: ["a@x.com"], subject: "A", body: "a" });
    executeDraftEmail(b, { to: ["b@x.com"], subject: "B", body: "b" });
    executeReviseEmail(a, { subject: "A2", changeSummary: "s" });
    expect(sessionStore.getActiveEmailDraft(b)!.subject).toBe("B");
  });
});
