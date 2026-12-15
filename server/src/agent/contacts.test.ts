import { beforeEach, describe, expect, it } from "vitest";
import { ContactStore } from "./contacts";
import { contactStore } from "./contacts";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";
import { sessionStore } from "./sessionStore";

describe("ContactStore.resolve", () => {
  const s = new ContactStore();
  s.add({ name: "Priya Sharma", email: "Priya.Sharma@Example.com", aliases: ["my manager", "boss"] });
  s.add({ name: "Priya Patel", email: "priya.patel@example.com" });
  s.add({ name: "Rahul Verma", email: "rahul@example.com", aliases: ["hr"] });

  it("matches exact names and aliases, ignoring case, 'my' and punctuation", () => {
    expect(s.resolve("My Manager")).toMatchObject({ status: "found", contact: { email: "priya.sharma@example.com" } });
    expect(s.resolve("HR.")).toMatchObject({ status: "found", contact: { name: "Rahul Verma" } });
    expect(s.resolve("priya sharma")).toMatchObject({ status: "found" });
  });

  it("matches a unique first name or surname", () => {
    expect(s.resolve("Rahul")).toMatchObject({ status: "found", contact: { name: "Rahul Verma" } });
    expect(s.resolve("Patel")).toMatchObject({ status: "found", contact: { name: "Priya Patel" } });
  });

  it("never guesses between two people", () => {
    const r = s.resolve("Priya");
    expect(r.status).toBe("ambiguous");
    if (r.status === "ambiguous") expect(r.matches).toHaveLength(2);
  });

  it("returns none for unknown names, and does not do fuzzy partial-letter matches", () => {
    expect(s.resolve("Sanjay").status).toBe("none");
    expect(s.resolve("Pri").status).toBe("none");
    expect(s.resolve("").status).toBe("none");
  });

  it("saving the same address updates the contact instead of duplicating", () => {
    const t = new ContactStore();
    t.add({ name: "A", email: "a@x.com" });
    t.add({ name: "A Two", email: "A@x.com", aliases: ["ay"] });
    expect(t.list()).toHaveLength(1);
    expect(t.resolve("ay").status).toBe("found");
  });
});

describe("contacts in drafts", () => {
  let n = 0;
  beforeEach(() => {
    for (const c of contactStore.list()) contactStore.remove(c.id);
    contactStore.add({ name: "Priya Sharma", email: "priya@example.com", aliases: ["manager"] });
    contactStore.add({ name: "Priya Patel", email: "patel@example.com" });
  });

  it("replaces a spoken name with the saved address and tells the model who was picked", () => {
    const sid = `c-${Date.now()}-${n++}`;
    const r = executeDraftEmail(sid, { to: ["manager"], subject: "Leave", body: "Leave tomorrow." });
    expect(r.ok && r.draft.to).toEqual(["priya@example.com"]);
    expect(r.ok && r.message).toMatch(/Priya Sharma/);
  });

  it("keeps an ambiguous name unresolved (so it is flagged) and says to ask", () => {
    const sid = `c-${Date.now()}-${n++}`;
    const r = executeDraftEmail(sid, { to: ["Priya"], subject: "Hi", body: "Hello." });
    expect(r.ok && r.draft.to).toEqual(["Priya"]);
    expect(r.ok && r.message).toMatch(/several contacts.*Ask the user which/);
  });

  it("does not touch dictated or real addresses", () => {
    const sid = `c-${Date.now()}-${n++}`;
    const r = executeDraftEmail(sid, { to: ["j o s h i at gmail dot com"], cc: ["x@y.com"], subject: "Hi", body: "Hello." });
    expect(r.ok && r.draft.to).toEqual(["joshi@gmail.com"]);
    expect(r.ok && r.draft.cc).toEqual(["x@y.com"]);
  });

  it("resolves names in revisions too", () => {
    const sid = `c-${Date.now()}-${n++}`;
    executeDraftEmail(sid, { to: ["a@b.com"], subject: "Hi", body: "Hello." });
    executeReviseEmail(sid, { cc: ["Patel"], changeSummary: "cc patel" });
    expect(sessionStore.getActiveEmailDraft(sid)!.cc).toEqual(["patel@example.com"]);
  });
});
