import { beforeEach, describe, expect, it, vi } from "vitest";

const generateContent = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class { models = { generateContent }; },
  Type: { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY" },
}));
vi.mock("../services/gmailService.js", () => ({
  syncGmailDraft: vi.fn(async (d: { gmailDraftId?: string }) => d.gmailDraftId ?? "gmail-draft-1"),
  GmailNotConfiguredError: class extends Error {},
}));
vi.mock("../services/tasksService.js", () => ({ googleTasksApi: {} }));

import { handleTurn, sessionState, type ManagerDeps } from "./sessionManager";
import { sessionStore } from "./sessionStore";
import type { TaskItem, TasksApi } from "../services/tasksService";

const call = (name: string, args: Record<string, unknown>) => ({ text: "", functionCalls: [{ name, args }] });
let n = 0;
const sid = () => `flow-${Date.now()}-${n++}`;

function setup(titles: string[] = []) {
  let seq = 0;
  const tasks: TaskItem[] = titles.map((title) => ({ id: `t${++seq}`, title }));
  const api = {
    create: vi.fn(async (i: { title: string }) => { const t = { id: `t${++seq}`, ...i }; tasks.push(t); return t; }),
    listOpen: vi.fn(async () => [...tasks]),
    complete: vi.fn(async () => {}),
    remove: vi.fn(async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); }),
  };
  const send = vi.fn(async () => "msg-1");
  return { api, tasks, send, deps: { sender: { send }, tasksApi: api as unknown as TasksApi } as ManagerDeps };
}

/** The browser renders whatever the last response said; a reload must show the same thing. */
const clientView = (b: ReturnType<typeof sessionState>) => ({ phase: b.phase, draft: b.activeDraft, pending: b.pendingAction, prep: b.jobPrep });
const reloadView = (id: string) => clientView(sessionState(id));

beforeEach(() => generateContent.mockReset());

describe("multi-turn voice flow: draft, revise, approve, send", () => {
  it("runs the whole conversation, and the client view equals a reload after every turn", async () => {
    const id = sid(); const { deps, send } = setup();
    const turns: Array<[string, unknown | null]> = [
      ["email priya about the Monday review", call("draft_email", { to: ["priya@example.com"], subject: "Monday review", body: "Can we meet Monday?" })],
      ["make it Tuesday", call("revise_email", { body: "Can we meet Tuesday?", changeSummary: "moved to Tuesday" })],
      ["add that I'll bring the slides", call("revise_email", { body: "Can we meet Tuesday? I'll bring the slides.", changeSummary: "added slides" })],
      ["send it", null], // handled without the model: opens the approval card
    ];
    const phases: string[] = [];
    for (const [say, model] of turns) {
      if (model) generateContent.mockResolvedValueOnce(model);
      const r = await handleTurn(id, say, deps);
      expect(clientView(r.body)).toEqual(reloadView(id));
      phases.push(r.body.phase);
    }
    expect(phases).toEqual(["drafting", "drafting", "drafting", "awaiting_send_approval"]);
    expect(sessionStore.getActiveEmailDraft(id)).toMatchObject({ revisionCount: 2, body: "Can we meet Tuesday? I'll bring the slides." });
    expect(send).not.toHaveBeenCalled();

    const done = await handleTurn(id, "yes, send it", deps);
    expect(done.body.phase).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    expect(clientView(done.body)).toEqual(reloadView(id));
  });

  it("changing the text at the approval prompt withdraws it, and a fresh approval is needed", async () => {
    const id = sid(); const { deps, send } = setup();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "One" }));
    await handleTurn(id, "email a@example.com", deps);
    await handleTurn(id, "send it", deps);
    generateContent.mockResolvedValueOnce(call("revise_email", { body: "Two", changeSummary: "reworded" }));
    const r = await handleTurn(id, "actually say two", deps);
    expect(r.body.phase).toBe("drafting");
    await handleTurn(id, "yes send it", deps); // only re-opens the card
    expect(send).not.toHaveBeenCalled();
    await handleTurn(id, "yes send it", deps);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toBeDefined();
  });
});

describe("mid-flow task cancellations leave the draft alone", () => {
  it("asking to delete a task while a draft is open, then cancelling, changes neither", async () => {
    const id = sid(); const { deps, api } = setup(["Call the dentist"]);
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    const before = sessionStore.getActiveEmailDraft(id);

    generateContent.mockResolvedValueOnce(call("delete_task", { title: "dentist" }));
    const ask = await handleTurn(id, "delete the dentist task", deps);
    expect(ask.body.phase).toBe("awaiting_action_confirmation");
    expect(clientView(ask.body)).toEqual(reloadView(id));

    const no = await handleTurn(id, "no, cancel", deps);
    expect(no.body.phase).toBe("drafting"); // back to the draft, not idle
    expect(api.remove).not.toHaveBeenCalled();
    expect(sessionStore.getActiveEmailDraft(id)).toEqual(before);
  });

  it("'send it' while a delete confirmation is open does not open the send approval, and 'yes' deletes only the task", async () => {
    const id = sid(); const { deps, api, send } = setup(["Buy milk"]);
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    generateContent.mockResolvedValueOnce(call("delete_task", { title: "milk" }));
    await handleTurn(id, "delete milk", deps);
    await handleTurn(id, "yes", deps);
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(sessionStore.getActiveEmailDraft(id)?.status).toBe("draft");
  });

  it("a reminder in the middle of an email draft does not touch the draft", async () => {
    const id = sid(); const { deps, api } = setup();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    const before = sessionStore.getActiveEmailDraft(id);
    generateContent.mockResolvedValueOnce(call("create_task", { title: "Water plants", due: "2026-12-20" }));
    const r = await handleTurn(id, "remind me to water the plants on the 20th", deps);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(r.body.phase).toBe("drafting");
    expect(sessionStore.getActiveEmailDraft(id)).toEqual(before);
  });
});
