import { beforeEach, describe, expect, it, vi } from "vitest";

const generateContent = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class { models = { generateContent }; },
  Type: { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY" },
}));
vi.mock("../services/gmailService.js", () => ({
  syncGmailDraft: vi.fn(async () => "gmail-draft-1"),
  GmailNotConfiguredError: class extends Error {},
}));
vi.mock("../services/tasksService.js", () => ({ googleTasksApi: {} }));

import { handleTurn, handleConfirm, sessionState, type ManagerDeps } from "./sessionManager";
import { sessionStore } from "./sessionStore";
import type { TaskItem, TasksApi } from "../services/tasksService";

const call = (name: string, args: Record<string, unknown>) => ({ text: "", functionCalls: [{ name, args }] });
let n = 0;
const sid = () => `spoken-${Date.now()}-${n++}`;

function setup(titles: string[]) {
  let seq = 0;
  const tasks: TaskItem[] = titles.map((title) => ({ id: `t${++seq}`, title }));
  const api = {
    create: vi.fn(async (i: { title: string }) => { const t = { id: `t${++seq}`, ...i }; tasks.push(t); return t; }),
    listOpen: vi.fn(async () => [...tasks]),
    complete: vi.fn(async () => {}),
    remove: vi.fn(async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); }),
  };
  const send = vi.fn(async () => "msg-1");
  const deps: ManagerDeps = { sender: { send }, tasksApi: api as unknown as TasksApi };
  return { api, tasks, send, deps };
}

/** What the browser would hold after a turn must equal what a fresh reload would fetch (minus the spoken line). */
const synced = (id: string, body: ReturnType<typeof sessionState>) => {
  const { spokenResponse: _a, toolResults: _b, gmailSync: _c, success: _s1, code: _c1, ...turn } = body;
  const { spokenResponse: _d, success: _s2, code: _c2, ...reload } = sessionState(id);
  expect(turn).toEqual(reload);
};

beforeEach(() => generateContent.mockReset());

describe("spoken delete confirmation", () => {
  it("asks aloud, deletes only after a spoken yes, and state stays in sync at each step", async () => {
    const id = sid(); const { api, deps } = setup(["Call the dentist", "Buy milk"]);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));

    const ask = await handleTurn(id, "delete the dentist task", deps);
    expect(ask.body.phase).toBe("awaiting_action_confirmation");
    expect(ask.body.spokenResponse).toMatch(/Say confirm or cancel/);
    expect(api.remove).not.toHaveBeenCalled();
    synced(id, ask.body);

    const yes = await handleTurn(id, "yes, delete it", deps);
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(yes.body.phase).toBe("idle");
    expect(yes.body.pendingAction).toBeNull();
    synced(id, yes.body);
    expect(generateContent).toHaveBeenCalledTimes(1); // the confirmation never reached the model
  });

  it("a spoken cancel leaves the task alone", async () => {
    const id = sid(); const { api, deps } = setup(["Call the dentist"]);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    await handleTurn(id, "delete the dentist task", deps);
    const no = await handleTurn(id, "cancel", deps);
    expect(api.remove).not.toHaveBeenCalled();
    expect(no.body.phase).toBe("idle");
    synced(id, no.body);
  });

  it("a second yes after the action ran does not delete anything else", async () => {
    const id = sid(); const { api, deps } = setup(["Call the dentist", "Buy milk"]);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    await handleTurn(id, "delete the dentist task", deps);
    await handleTurn(id, "yes", deps);
    generateContent.mockResolvedValueOnce({ text: "Okay.", functionCalls: [] });
    await handleTurn(id, "yes", deps); // goes to the model as ordinary chat
    expect(api.remove).toHaveBeenCalledTimes(1);
  });

  it("an expired confirmation is refused and clears the pending state", async () => {
    const id = sid(); const { api, deps } = setup(["Call the dentist"]);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    await handleTurn(id, "delete the dentist task", deps);
    const p = sessionStore.getPendingAction(id)!;
    sessionStore.setPendingAction(id, { ...p, createdAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    const late = await handleTurn(id, "yes", deps);
    expect(api.remove).not.toHaveBeenCalled();
    expect(late.status).toBe(410);
    expect(late.body.phase).toBe("idle");
    synced(id, late.body);
  });

  it("a newer request replaces the older one: yes deletes only the latest", async () => {
    const id = sid(); const { api, deps } = setup(["Call the dentist", "Buy milk"]);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    await handleTurn(id, "delete dentist", deps);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "milk" }));
    await handleTurn(id, "no wait, delete milk instead", deps);
    await handleTurn(id, "yes", deps);
    expect(api.remove).toHaveBeenCalledWith("t2");
    expect(api.remove).toHaveBeenCalledTimes(1);
  });
});

describe("spoken email send confirmation", () => {
  const draftIt = (id: string, deps: ManagerDeps) => {
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "Leave", body: "Taking leave tomorrow." }));
    return handleTurn(id, "email a@example.com about leave", deps);
  };

  it("'yes send it' straight after drafting only opens the approval step", async () => {
    const id = sid(); const { send, deps } = setup([]);
    await draftIt(id, deps);
    const r = await handleTurn(id, "yes, send it", deps);
    expect(send).not.toHaveBeenCalled();
    expect(r.body.phase).toBe("awaiting_send_approval");
    synced(id, r.body);
  });

  it("sends only on the second spoken confirmation, exactly once", async () => {
    const id = sid(); const { send, deps } = setup([]);
    await draftIt(id, deps);
    await handleTurn(id, "send it", deps);
    const done = await handleTurn(id, "yes, send it", deps);
    expect(send).toHaveBeenCalledTimes(1);
    expect(done.body.phase).toBe("sent");
    synced(id, done.body);
    const again = await handleTurn(id, "yes, send it", deps);
    expect(again.status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("editing after the card opens withdraws the approval, so an old 'yes send it' cannot send the new text", async () => {
    const id = sid(); const { send, deps } = setup([]);
    await draftIt(id, deps);
    await handleTurn(id, "send it", deps);
    generateContent.mockResolvedValueOnce(call("revise_email", { body: "Taking leave on Friday.", changeSummary: "changed day" }));
    const edited = await handleTurn(id, "make it Friday", deps);
    expect(edited.body.phase).toBe("drafting");
    await handleTurn(id, "yes, send it", deps);
    expect(send).not.toHaveBeenCalled();
  });

  it("a spoken cancel closes the approval", async () => {
    const id = sid(); const { send, deps } = setup([]);
    await draftIt(id, deps);
    await handleTurn(id, "send it", deps);
    const r = await handleTurn(id, "no, cancel", deps);
    expect(r.body.phase).toBe("drafting");
    expect(send).not.toHaveBeenCalled();
    synced(id, r.body);
  });

  it("button confirmation without the approval step is refused", async () => {
    const id = sid(); const { send, deps } = setup([]);
    await draftIt(id, deps);
    const d = sessionStore.getActiveEmailDraft(id)!;
    const r = await handleConfirm(id, { decision: "approve", target: "send", draftId: d.id, revisionCount: d.revisionCount }, deps);
    expect(r.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("secondary actions keep state in sync", () => {
  it("a reminder with a time is created once, and a bad date is rejected without creating anything", async () => {
    const id = sid(); const { api, deps } = setup([]);
    generateContent.mockResolvedValueOnce(call("create_task", { title: "Call bank", due: "2026-12-18", time: "15:30" }));
    const ok = await handleTurn(id, "remind me to call the bank Friday at 3:30", deps);
    expect(api.create).toHaveBeenCalledWith({ title: "Call bank", due: "2026-12-18", notes: "Time: 15:30" });
    expect(ok.body.spokenResponse).toMatch(/15:30/);

    generateContent.mockResolvedValueOnce(call("create_task", { title: "Call bank", due: "2026-02-31" }));
    await handleTurn(id, "remind me on the 31st of February", deps);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("job application prep is stored in the session, survives in state, and applies to nothing", async () => {
    const id = sid(); const { deps } = setup([]);
    sessionStore.setJobSearch(id, {
      site: "naukri", searchedAt: "2026-12-16T00:00:00Z", filteredBySalary: 0,
      criteria: { keywords: "react", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true },
      jobs: [{ id: "j1", site: "naukri", title: "React Developer", company: "Acme", location: "Pune", experience: "3-5 Yrs", salary: "Not disclosed", url: "https://x/j1", applyType: "direct" }],
    });
    generateContent.mockResolvedValueOnce(call("prepare_job_application", { job: "first" }));
    const r = await handleTurn(id, "help me apply to the first one", deps);
    expect(r.body.jobPrep).toMatchObject({ jobId: "j1", company: "Acme" });
    expect(r.body.spokenResponse).toMatch(/not applied/i);
    synced(id, r.body);
  });
});
