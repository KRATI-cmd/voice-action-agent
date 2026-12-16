import { beforeEach, describe, expect, it, vi } from "vitest";

// Scripted stand-in for Gemini: each test decides what the "model" answers on each call.
const generateContent = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent };
  },
  Type: { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY" },
}));
vi.mock("../services/gmailService.js", () => ({
  syncGmailDraft: vi.fn(async (d: { gmailDraftId?: string }) => d.gmailDraftId ?? "gmail-draft-1"),
  GmailNotConfiguredError: class GmailNotConfiguredError extends Error {},
}));
vi.mock("../services/tasksService.js", () => ({ googleTasksApi: {} }));

import { runAgentTurn } from "./router";
import { approveAndSend } from "./approvalGuard";
import { cancelPendingAction, confirmPendingAction } from "./taskTools";
import { sessionStore } from "./sessionStore";
import type { TaskItem, TasksApi } from "../services/tasksService";

const call = (name: string, args: Record<string, unknown>) => ({ text: "", functionCalls: [{ name, args }] });
const say = (text: string) => ({ text, functionCalls: [] });

let n = 0;
const sid = () => `mt-${Date.now()}-${n++}`;
const draft = (s: string) => sessionStore.getActiveEmailDraft(s)!;
const review = (s: string) => ({ draftId: draft(s).id, revisionCount: draft(s).revisionCount });

function fakeTasks(initial: string[] = []) {
  let seq = 0;
  const tasks: TaskItem[] = initial.map((title) => ({ id: `t${++seq}`, title }));
  const api = {
    create: vi.fn(async (i: { title: string; due?: string }) => { const t = { id: `t${++seq}`, ...i }; tasks.push(t); return t; }),
    listOpen: vi.fn(async () => [...tasks]),
    complete: vi.fn(async () => {}),
    remove: vi.fn(async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); }),
  };
  return { api: api as TasksApi & typeof api, tasks };
}

beforeEach(() => generateContent.mockReset());

describe("multi-turn sessions through the router", () => {
  it("recovers from a transient 503 mid-conversation without losing or duplicating the edit", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["rahul@example.com"], subject: "Sync", body: "Monday 3 PM?" }));
    await runAgentTurn(s, "draft an email to rahul about a sync");
    expect(draft(s).revisionCount).toBe(0);

    generateContent
      .mockRejectedValueOnce({ status: 503, message: "This model is currently experiencing high demand" })
      .mockResolvedValueOnce(call("revise_email", { body: "Monday 4:30 PM?", changeSummary: "moved to 4:30" }));
    const r = await runAgentTurn(s, "make it 4:30");

    expect(generateContent).toHaveBeenCalledTimes(3); // 1 + failed + retry
    expect(draft(s)).toMatchObject({ body: "Monday 4:30 PM?", revisionCount: 1 }); // applied exactly once
    expect(r.replyText).toContain("moved to 4:30");
  }, 15000);

  it("does not retry a non-transient model error", async () => {
    generateContent.mockRejectedValueOnce({ status: 400, message: "bad request" });
    await expect(runAgentTurn(sid(), "hi")).rejects.toMatchObject({ status: 400 });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("an unusable recipient is flagged, blocks sending, and can be fixed in a later turn", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["Rahul"], subject: "Hi", body: "Hello" }));
    const first = await runAgentTurn(s, "email Rahul hello");
    expect(first.replyText).toMatch(/valid email address for: Rahul/);

    const send = vi.fn().mockResolvedValue("m1");
    expect((await approveAndSend(s, review(s), { send })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();

    generateContent.mockResolvedValueOnce(call("revise_email", { to: ["rahul at example dot com"], changeSummary: "set address" }));
    await runAgentTurn(s, "his address is rahul at example dot com");
    expect(draft(s).to).toEqual(["rahul@example.com"]);
    expect((await approveAndSend(s, review(s), { send })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("changing your mind after reviewing: approving the old revision is refused", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "B" }));
    await runAgentTurn(s, "draft");
    const reviewed = review(s); // the user looked at this version and is about to confirm...

    generateContent.mockResolvedValueOnce(call("revise_email", { subject: "S2", changeSummary: "subject" }));
    await runAgentTurn(s, "actually change the subject"); // ...but changes their mind

    const send = vi.fn();
    expect((await approveAndSend(s, reviewed, { send })).status).toBe(409);
    expect(send).not.toHaveBeenCalled();
    expect(draft(s).status).toBe("draft");

    send.mockResolvedValue("m1");
    expect((await approveAndSend(s, review(s), { send })).status).toBe(200);
  });

  it("the model cannot send: even a 'send' request leaves the draft unsent", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "B" }));
    await runAgentTurn(s, "draft");
    generateContent.mockResolvedValueOnce(say("Press Confirm & Send on the draft card."));
    const r = await runAgentTurn(s, "send it now");
    expect(draft(s).status).toBe("draft");
    expect(r.replyText).toMatch(/Confirm & Send/);
  });

  it("filler words are stripped before the model sees the prompt", async () => {
    generateContent.mockResolvedValueOnce(say("ok"));
    await runAgentTurn(sid(), "um, uh, remind me to to call the bank");
    const sent = generateContent.mock.calls[0][0].contents[0].parts[0].text;
    expect(sent).toBe("remind me to call the bank");
  });
});

describe("overlapping voice transcripts", () => {
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("two transcripts arriving together run in order: the edit lands on the draft, not on nothing", async () => {
    const s = sid();
    generateContent
      .mockImplementationOnce(async () => { await tick(40); return call("draft_email", { to: ["a@example.com"], subject: "S", body: "Long body" }); })
      .mockResolvedValueOnce(call("revise_email", { body: "Short", changeSummary: "shortened" }));

    // "shorten it" is spoken while the first turn is still waiting on the model
    const [first, second] = await Promise.all([runAgentTurn(s, "draft an email to a"), runAgentTurn(s, "shorten it")]);

    expect(first.activeEmailDraft?.revisionCount).toBe(0);
    expect(second.replyText).toContain("shortened");
    expect(draft(s)).toMatchObject({ body: "Short", revisionCount: 1 });
  });

  it("many rapid transcripts apply exactly once each, in order", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "v0" }));
    await runAgentTurn(s, "draft");
    for (let i = 1; i <= 5; i++) {
      generateContent.mockImplementationOnce(async () => { await tick(5 * (6 - i)); return call("revise_email", { body: `v${i}`, changeSummary: `v${i}` }); });
    }
    await Promise.all([1, 2, 3, 4, 5].map((i) => runAgentTurn(s, `edit ${i}`)));
    expect(draft(s)).toMatchObject({ body: "v5", revisionCount: 5 }); // never out of order, never lost
  });

  it("an edit that arrives while a send is in flight is refused and cannot change what is sent", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Approved text" }));
    await runAgentTurn(s, "draft");

    let release!: (id: string) => void;
    const sentBodies: string[] = [];
    const send = vi.fn((d: { body: string }) => new Promise<string>((res) => { sentBodies.push(d.body); release = res; }));
    const sending = approveAndSend(s, review(s), { send });

    generateContent.mockResolvedValueOnce(call("revise_email", { body: "Sneaky change", changeSummary: "x" }));
    const late = await runAgentTurn(s, "actually change it");
    expect(late.replyText).toMatch(/being sent right now/);

    release("m1");
    expect((await sending).status).toBe(200);
    expect(sentBodies).toEqual(["Approved text"]);
    expect(draft(s)).toMatchObject({ status: "sent", body: "Approved text" });
  });
});

describe("task actions through the router", () => {
  it("routes a reminder to create_task and leaves email untouched", async () => {
    const s = sid();
    const { api } = fakeTasks();
    generateContent.mockResolvedValueOnce(call("create_task", { title: "Call the bank", due: "2026-12-15" }));
    const r = await runAgentTurn(s, "remind me to call the bank tomorrow", api);

    expect(api.create).toHaveBeenCalledWith({ title: "Call the bank", due: "2026-12-15" });
    expect(r.replyText).toContain("Added task: Call the bank");
    expect(r.activeEmailDraft).toBeNull();
    expect(r.gmailSync).toBeNull(); // no Gmail traffic for a task
  });

  it("a delete request only asks; changing your mind cancels it; a later confirm deletes exactly once", async () => {
    const s = sid();
    const { api, tasks } = fakeTasks(["Dentist appointment", "Buy milk"]);

    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    const ask = await runAgentTurn(s, "delete the dentist task", api);
    expect(ask.pendingAction?.title).toBe("Dentist appointment");
    expect(ask.replyText).toMatch(/confirm/i);
    expect(api.remove).not.toHaveBeenCalled();

    // changes mind
    cancelPendingAction(s);
    expect(api.remove).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(2);

    // asks again, this time confirms
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    const again = await runAgentTurn(s, "ok delete the dentist task", api);
    expect((await confirmPendingAction(s, again.pendingAction!.id, api)).status).toBe(200);
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(tasks.map((t) => t.title)).toEqual(["Buy milk"]);
  });

  it("email and task work in the same session without interfering", async () => {
    const s = sid();
    const { api } = fakeTasks();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "B" }));
    await runAgentTurn(s, "draft an email", api);
    generateContent.mockResolvedValueOnce(call("create_task", { title: "Follow up" }));
    const t = await runAgentTurn(s, "remind me to follow up", api);

    expect(t.activeEmailDraft).toMatchObject({ subject: "S", revisionCount: 0 });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("a task backend failure is reported in the reply, not thrown, and leaves nothing pending", async () => {
    const s = sid();
    const { api } = fakeTasks(["Dentist appointment"]);
    api.listOpen.mockRejectedValueOnce(new Error("Google Tasks permission hasn't been granted yet."));
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    const r = await runAgentTurn(s, "delete the dentist task", api);

    expect(r.replyText).toMatch(/permission/);
    expect(r.pendingAction).toBeNull();
  });
});
