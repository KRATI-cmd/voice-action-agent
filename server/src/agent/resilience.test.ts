import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { generateWithRetry } from "./modelClient";
import { handleTurn, type ManagerDeps } from "./sessionManager";
import { friendlyError } from "./userErrors";
import { isNetworkError } from "./networkError";
import { sessionStore } from "./sessionStore";
import type { TasksApi } from "../services/tasksService";

const call = (name: string, args: unknown) => ({ text: "", functionCalls: [{ name, args }] });
const overloaded = () => ({ status: 503, message: '{"error":{"code":503,"status":"UNAVAILABLE"}}' });
let n = 0;
const sid = () => `res-${Date.now()}-${n++}`;

const tasksApi = () => ({
  create: vi.fn(async () => { throw new Error("boom"); }),
  listOpen: vi.fn(async () => []),
  complete: vi.fn(), remove: vi.fn(),
});
const mk = (over: Partial<ManagerDeps> = {}) => {
  const send = vi.fn(async () => "m1");
  const tasks = tasksApi();
  return { send, tasks, deps: { sender: { send }, tasksApi: tasks as unknown as TasksApi, ...over } as ManagerDeps };
};

beforeEach(() => { generateContent.mockReset(); vi.useFakeTimers(); delete process.env.FALLBACK_MODEL_NAME; });
afterEach(() => { vi.useRealTimers(); delete process.env.FALLBACK_MODEL_NAME; });

const settle = async <T,>(p: Promise<T>) => { const r = p.then((v) => ({ v }), (e) => ({ e })); await vi.runAllTimersAsync(); return r; };

describe("retry with exponential backoff", () => {
  it("retries transient 503s with growing waits, then succeeds", async () => {
    const stamps: number[] = [];
    generateContent
      .mockImplementationOnce(async () => { stamps.push(Date.now()); throw overloaded(); })
      .mockImplementationOnce(async () => { stamps.push(Date.now()); throw overloaded(); })
      .mockImplementationOnce(async () => { stamps.push(Date.now()); throw overloaded(); })
      .mockImplementationOnce(async () => { stamps.push(Date.now()); return { text: "ok" }; });
    const r = await settle(generateWithRetry({ contents: [] }));
    expect(r).toMatchObject({ v: { text: "ok" } });
    expect(generateContent).toHaveBeenCalledTimes(4);
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(1000); expect(gaps[0]).toBeLessThan(1400);
    expect(gaps[1]).toBeGreaterThanOrEqual(2000); expect(gaps[1]).toBeLessThan(2400);
    expect(gaps[2]).toBeGreaterThanOrEqual(4000); expect(gaps[2]).toBeLessThan(4400);
  });

  it("gives up after four attempts and surfaces the error", async () => {
    generateContent.mockRejectedValue(overloaded());
    const r = await settle(generateWithRetry({ contents: [] }));
    expect(r).toMatchObject({ e: { status: 503 } });
    expect(generateContent).toHaveBeenCalledTimes(4);
  });

  it("treats a dropped connection as transient, including the cause nested by fetch", async () => {
    const dropped = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    generateContent.mockRejectedValueOnce(dropped).mockResolvedValueOnce({ text: "back" });
    const r = await settle(generateWithRetry({ contents: [] }));
    expect(r).toMatchObject({ v: { text: "back" } });
    expect(isNetworkError(dropped)).toBe(true);
  });

  it("does not retry a request error (bad key, bad request)", async () => {
    generateContent.mockRejectedValue({ status: 400, message: "invalid" });
    await settle(generateWithRetry({ contents: [] }));
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("a hung call is cut off by the timeout and retried", async () => {
    process.env.MODEL_TIMEOUT_MS = "1000";
    generateContent.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce({ text: "ok" });
    const r = await settle(generateWithRetry({ contents: [] }));
    delete process.env.MODEL_TIMEOUT_MS;
    expect(r).toMatchObject({ v: { text: "ok" } });
  });

  it("switches to the fallback model after the primary keeps failing", async () => {
    process.env.FALLBACK_MODEL_NAME = "backup-model";
    generateContent.mockRejectedValueOnce(overloaded()).mockRejectedValueOnce(overloaded()).mockResolvedValueOnce({ text: "ok" });
    await settle(generateWithRetry({ contents: [] }));
    expect(generateContent.mock.calls.at(-1)![0].model).toBe("backup-model");
  });
});

describe("failures never corrupt or send", () => {
  it("a model outage during revision leaves the draft and the open approval exactly as they were", async () => {
    const id = sid(); const { deps, send } = mk();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    await handleTurn(id, "send it", deps);
    const before = structuredClone(sessionStore.getActiveEmailDraft(id));

    generateContent.mockRejectedValue(overloaded());
    const r = await settle(handleTurn(id, "change it to goodbye", deps));
    expect(r).toHaveProperty("e");
    expect(friendlyError((r as { e: unknown }).e).message).toMatch(/draft is safe/i);
    expect(sessionStore.getActiveEmailDraft(id)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it("a network drop during the send puts the draft back, sends nothing twice, and a retry needs a fresh approval", async () => {
    const id = sid();
    const send = vi.fn().mockRejectedValueOnce(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })).mockResolvedValue("m1");
    const { deps } = mk({ sender: { send } });
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    await handleTurn(id, "send it", deps);
    const failed = await handleTurn(id, "yes send it", deps);
    expect(failed.body.success).toBe(false);
    expect(sessionStore.getActiveEmailDraft(id)?.status).toBe("draft");
    expect(send).toHaveBeenCalledTimes(1);

    const reopen = await handleTurn(id, "yes send it", deps); // opens the card again, does not send
    expect(reopen.body.phase).toBe("awaiting_send_approval");
    expect(send).toHaveBeenCalledTimes(1);
    const done = await handleTurn(id, "yes send it", deps);
    expect(done.body.phase).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("the model saying 'I sent it' changes nothing", async () => {
    const id = sid(); const { deps, send } = mk();
    generateContent.mockResolvedValueOnce(call("draft_email", { to: ["a@example.com"], subject: "S", body: "Hello" }));
    await handleTurn(id, "email a@example.com hello", deps);
    generateContent.mockResolvedValueOnce({ text: "Done, I've sent it!", functionCalls: [] });
    await handleTurn(id, "ok go for it", deps);
    expect(send).not.toHaveBeenCalled();
    expect(sessionStore.getActiveEmailDraft(id)?.status).toBe("draft");
  });

  it("a tool that throws becomes a spoken failure; the turn survives and other state is untouched", async () => {
    const id = sid(); const { deps, tasks } = mk();
    generateContent.mockResolvedValueOnce(call("create_task", { title: "Call bank" }));
    const r = await handleTurn(id, "remind me to call the bank", deps);
    expect(tasks.create).toHaveBeenCalled();
    expect(r.status).toBe(200);
    expect(r.body.spokenResponse).toMatch(/boom|couldn't|wrong/i);
    expect(r.body.phase).toBe("idle");
  });
});

describe("malformed or ambiguous input", () => {
  it.each([
    ["draft_email", null],
    ["draft_email", "just a string"],
    ["draft_email", { to: "not-a-list", subject: 5 }],
    ["draft_email", { to: ["a@example.com"], subject: "S", body: "B", cc_everyone: true }],
    ["revise_email", {}],
    ["create_task", { title: "" }],
    ["create_task", { title: "x", due: "next week" }],
    ["create_task", { title: "x", extra: 1 }],
    ["delete_task", {}],
    ["prepare_job_application", { job: "" }],
    ["prepare_job_application", { job: "first", submit: true }],
    ["set_job_criteria", { minSalaryLakhs: "lots" }],
  ])("%s with %j is rejected without changing anything", async (tool, args) => {
    const id = sid(); const { deps, tasks, send } = mk();
    generateContent.mockResolvedValueOnce(call(tool, args));
    const r = await handleTurn(id, "do something", deps);
    expect(r.status).toBe(200);
    expect(r.body.phase).toBe("idle");
    expect(r.body.activeDraft).toBeNull();
    expect(r.body.pendingAction).toBeNull();
    expect(tasks.create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(r.body.spokenResponse.length).toBeGreaterThan(0);
  });

  it("an invented tool name is ignored", async () => {
    const id = sid(); const { deps } = mk();
    generateContent.mockResolvedValueOnce({ text: "Okay.", functionCalls: [{ name: "send_email_now", args: {} }] });
    const r = await handleTurn(id, "send it everywhere", deps);
    expect(r.body.phase).toBe("idle");
  });

  it.each(["um", "uh, um", "...", "?!", "   ,  "])("noise-only input %j asks again without calling the model", async (say) => {
    const id = sid(); const { deps } = mk();
    const r = await handleTurn(id, say, deps);
    expect(generateContent).not.toHaveBeenCalled();
    expect(r.body.spokenResponse).toMatch(/didn't catch/i);
  });

  it("ambiguous 'yes' with nothing pending never sends or deletes", async () => {
    const id = sid(); const { deps, send, tasks } = mk();
    generateContent.mockResolvedValueOnce({ text: "What would you like me to do?", functionCalls: [] });
    await handleTurn(id, "yes", deps);
    expect(send).not.toHaveBeenCalled();
    expect(tasks.remove).not.toHaveBeenCalled();
  });
});

describe("friendly messages", () => {
  it("names a connection problem plainly", () => {
    const f = friendlyError(Object.assign(new Error("getaddrinfo ENOTFOUND generativelanguage.googleapis.com"), { code: "ENOTFOUND" }));
    expect(f.code).toBe("network");
    expect(f.message).not.toMatch(/googleapis|ENOTFOUND/);
  });
});
