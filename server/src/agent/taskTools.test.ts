import { describe, expect, it, vi } from "vitest";
import { cancelPendingAction, confirmPendingAction, executeTaskTool, PENDING_TTL_MS, resolveTask } from "./taskTools";
import { sessionStore } from "./sessionStore";
import type { TaskItem, TasksApi } from "../services/tasksService";

function fakeApi(initial: Array<Pick<TaskItem, "title"> & Partial<TaskItem>> = []) {
  let seq = 0;
  const tasks: TaskItem[] = initial.map((t) => ({ id: `t${++seq}`, ...t }));
  const api = {
    create: vi.fn(async (i: { title: string; notes?: string; due?: string }) => {
      const t = { id: `t${++seq}`, ...i };
      tasks.push(t);
      return t;
    }),
    listOpen: vi.fn(async () => [...tasks]),
    complete: vi.fn(async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); }),
    remove: vi.fn(async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); }),
  };
  return { api: api as TasksApi & typeof api, tasks };
}
let n = 0;
const sid = () => `task-${Date.now()}-${n++}`;

describe("resolveTask", () => {
  const tasks: TaskItem[] = [
    { id: "1", title: "Call the bank" },
    { id: "2", title: "Dentist appointment" },
    { id: "3", title: "Call the dentist" },
  ];
  it("exact and partial matches, case/punctuation-insensitive", () => {
    expect(resolveTask("call the bank!", tasks)).toMatchObject({ kind: "one", task: { id: "1" } });
    expect(resolveTask("appointment", tasks)).toMatchObject({ kind: "one", task: { id: "2" } });
  });
  it("reports ambiguity instead of guessing", () => {
    const r = resolveTask("dentist", tasks);
    expect(r.kind).toBe("many");
  });
  it("reports no match", () => {
    expect(resolveTask("groceries", tasks).kind).toBe("none");
    expect(resolveTask("   ", tasks).kind).toBe("none");
  });
});

describe("task tools: policies", () => {
  it("create_task runs immediately and validates the due date", async () => {
    const { api } = fakeApi();
    const ok = await executeTaskTool(sid(), "create_task", { title: "Call the bank", due: "2026-12-15" }, api);
    expect(ok.ok).toBe(true);
    expect(api.create).toHaveBeenCalledWith({ title: "Call the bank", due: "2026-12-15" });

    const bad = await executeTaskTool(sid(), "create_task", { title: "x", due: "tomorrow" }, api);
    expect(bad.ok).toBe(false);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("list_tasks reads without changing anything", async () => {
    const { api } = fakeApi([{ title: "A" }, { title: "B", due: "2026-12-20" }]);
    const r = await executeTaskTool(sid(), "list_tasks", {}, api);
    expect(r.message).toContain("2 open tasks");
    expect(api.create).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("complete_task asks which one when ambiguous and completes nothing", async () => {
    const { api } = fakeApi([{ title: "Call the bank" }, { title: "Call mom" }]);
    const r = await executeTaskTool(sid(), "complete_task", { title: "call" }, api);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Which one/);
    expect(api.complete).not.toHaveBeenCalled();
  });

  it("complete_task completes the matching task", async () => {
    const { api, tasks } = fakeApi([{ title: "Call the bank" }, { title: "Buy milk" }]);
    const r = await executeTaskTool(sid(), "complete_task", { title: "milk" }, api);
    expect(r.ok).toBe(true);
    expect(tasks.map((t) => t.title)).toEqual(["Call the bank"]);
  });
});

describe("delete_task: confirmation gate", () => {
  it("only prepares the deletion; nothing is deleted until confirmed", async () => {
    const s = sid();
    const { api, tasks } = fakeApi([{ title: "Dentist appointment" }]);
    const r = await executeTaskTool(s, "delete_task", { title: "dentist" }, api);

    expect(r.pendingAction?.title).toBe("Dentist appointment");
    expect(api.remove).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
    expect(sessionStore.getPendingAction(s)).toEqual(r.pendingAction);
  });

  it("deletes after an explicit confirmation naming that action, once", async () => {
    const s = sid();
    const { api, tasks } = fakeApi([{ title: "Dentist appointment" }]);
    const { pendingAction } = await executeTaskTool(s, "delete_task", { title: "dentist" }, api);

    const first = await confirmPendingAction(s, pendingAction!.id, api);
    expect(first.status).toBe(200);
    expect(tasks).toHaveLength(0);
    expect((await confirmPendingAction(s, pendingAction!.id, api)).status).toBe(404); // double tap: nothing left
    expect(api.remove).toHaveBeenCalledTimes(1);
  });

  it("cancelling clears it and deletes nothing", async () => {
    const s = sid();
    const { api, tasks } = fakeApi([{ title: "Dentist appointment" }]);
    const { pendingAction } = await executeTaskTool(s, "delete_task", { title: "dentist" }, api);

    cancelPendingAction(s);
    expect(sessionStore.getPendingAction(s)).toBeNull();
    expect((await confirmPendingAction(s, pendingAction!.id, api)).status).toBe(404);
    expect(api.remove).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
  });

  it("a newer request replaces the older one; the old confirmation is rejected", async () => {
    const s = sid();
    const { api } = fakeApi([{ title: "Dentist appointment" }, { title: "Buy milk" }]);
    const a = (await executeTaskTool(s, "delete_task", { title: "dentist" }, api)).pendingAction!;
    const b = (await executeTaskTool(s, "delete_task", { title: "milk" }, api)).pendingAction!;

    expect((await confirmPendingAction(s, a.id, api)).status).toBe(409);
    expect(api.remove).not.toHaveBeenCalled();
    expect((await confirmPendingAction(s, b.id, api)).status).toBe(200);
    expect(api.remove).toHaveBeenCalledWith(b.taskId);
  });

  it("an old confirmation expires", async () => {
    const s = sid();
    const { api } = fakeApi([{ title: "Dentist appointment" }]);
    const { pendingAction } = await executeTaskTool(s, "delete_task", { title: "dentist" }, api);
    sessionStore.setPendingAction(s, { ...pendingAction!, createdAt: new Date(Date.now() - PENDING_TTL_MS - 1000).toISOString() });

    expect((await confirmPendingAction(s, pendingAction!.id, api)).status).toBe(410);
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("a failed delete keeps the request so the user can retry", async () => {
    const s = sid();
    const { api } = fakeApi([{ title: "Dentist appointment" }]);
    const { pendingAction } = await executeTaskTool(s, "delete_task", { title: "dentist" }, api);
    api.remove.mockRejectedValueOnce(new Error("network"));

    expect((await confirmPendingAction(s, pendingAction!.id, api)).status).toBe(502);
    expect(sessionStore.getPendingAction(s)).not.toBeNull();
    expect((await confirmPendingAction(s, pendingAction!.id, api)).status).toBe(200);
  });
});
