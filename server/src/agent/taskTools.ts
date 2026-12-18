import { randomUUID } from "node:crypto";
import { Type, type FunctionDeclaration } from "@google/genai";
import { sessionStore } from "./sessionStore.js";
import type { PendingAction } from "./types.js";
import type { TaskItem, TasksApi } from "../services/tasksService.js";
import { reminderArgs, taskTitleArgs } from "./actionSchemas.js";

// Confirmation policy
//   create_task, list_tasks : run immediately (create is trivial to undo; list is read-only)
//   complete_task           : runs immediately (reversible in the Tasks app)
//   delete_task             : NEVER runs from voice alone. It only prepares a pending action;
//                             confirmPendingAction() runs it after an explicit confirm.

export const PENDING_TTL_MS = 5 * 60_000;

export const createTaskDeclaration: FunctionDeclaration = {
  name: "create_task",
  description: "Add a to-do or reminder to the user's Google Tasks. Use for 'remind me to…', 'add a task…', 'remember to…'.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING, description: "Short task title, e.g. 'Call the bank'." },
      notes: { type: Type.STRING, description: "Optional extra details." },
      due: { type: Type.STRING, description: "Optional due DATE as YYYY-MM-DD (resolve 'tomorrow', 'Friday' using today's date)." },
      time: { type: Type.STRING, description: "Optional time of day as 24-hour HH:MM, e.g. 15:30. Google Tasks keeps the date only, so this is stored in the notes." },
    },
    required: ["title"],
  },
};

export const listTasksDeclaration: FunctionDeclaration = {
  name: "list_tasks",
  description: "Read the user's open tasks. Use for 'what's on my list', 'what do I have to do'. Read-only.",
  parameters: { type: Type.OBJECT, properties: {} },
};

export const completeTaskDeclaration: FunctionDeclaration = {
  name: "complete_task",
  description: "Mark an open task as done. Use for 'I finished…', 'mark … as done', 'tick off…'.",
  parameters: {
    type: Type.OBJECT,
    properties: { title: { type: Type.STRING, description: "Words from the task's title, as the user said them." } },
    required: ["title"],
  },
};

export const deleteTaskDeclaration: FunctionDeclaration = {
  name: "delete_task",
  description:
    "Ask to delete a task. This does NOT delete anything: it prepares the deletion and the user must confirm it separately.",
  parameters: {
    type: Type.OBJECT,
    properties: { title: { type: Type.STRING, description: "Words from the task's title, as the user said them." } },
    required: ["title"],
  },
};

export const taskDeclarations = [createTaskDeclaration, listTasksDeclaration, completeTaskDeclaration, deleteTaskDeclaration];
export const TASK_TOOL_NAMES = new Set(taskDeclarations.map((d) => d.name));

// ---- matching "the dentist one" to a real task ----

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export type TaskMatch =
  | { kind: "one"; task: TaskItem }
  | { kind: "many"; tasks: TaskItem[] }
  | { kind: "none" };

export function resolveTask(query: string, tasks: TaskItem[]): TaskMatch {
  const q = norm(query);
  if (!q) return { kind: "none" };
  const exact = tasks.filter((t) => norm(t.title) === q);
  if (exact.length === 1) return { kind: "one", task: exact[0] };
  const words = q.split(" ");
  const partial = tasks.filter((t) => {
    const title = norm(t.title);
    return title.includes(q) || words.every((w) => title.includes(w));
  });
  if (partial.length === 1) return { kind: "one", task: partial[0] };
  if (partial.length > 1) return { kind: "many", tasks: partial };
  return { kind: "none" };
}

const describe = (t: TaskItem) => (t.due ? `${t.title} (due ${t.due})` : t.title);

export interface TaskToolResult {
  ok: boolean;
  message: string;
  error?: string;
  task?: TaskItem;
  tasks?: TaskItem[];
  pendingAction?: PendingAction;
}

const fail = (message: string): TaskToolResult => ({ ok: false, message, error: message });

async function resolveOrExplain(query: string, api: TasksApi, verb: string): Promise<{ task: TaskItem } | { failure: TaskToolResult }> {
  const open = await api.listOpen(100);
  const m = resolveTask(query, open);
  if (m.kind === "one") return { task: m.task };
  if (m.kind === "many") {
    return { failure: fail(`Which one do you want to ${verb}? ${m.tasks.slice(0, 5).map((t) => `"${t.title}"`).join(", ")}.`) };
  }
  return { failure: fail(`I couldn't find an open task matching "${query}".`) };
}

export async function executeTaskTool(sessionId: string, name: string, rawArgs: unknown, api: TasksApi): Promise<TaskToolResult> {
  try {
    switch (name) {
      case "create_task": {
        const parsed = reminderArgs.safeParse(rawArgs);
        if (!parsed.success) return fail("I need a title for the task" + (rawArgs && (rawArgs as any).due ? " and a valid date." : "."));
        const { time, ...rest } = parsed.data;
        const notes = time ? [rest.notes, `Time: ${time}`].filter(Boolean).join("\n") : rest.notes;
        const task = await api.create({ ...rest, ...(notes ? { notes } : {}) });
        return { ok: true, task, message: `Added task: ${describe(task)}${time ? ` at ${time}` : ""}.` };
      }
      case "list_tasks": {
        const tasks = await api.listOpen(20);
        return {
          ok: true,
          tasks,
          message: tasks.length ? `You have ${tasks.length} open task${tasks.length > 1 ? "s" : ""}: ${tasks.map(describe).join("; ")}.` : "You have no open tasks.",
        };
      }
      case "complete_task": {
        const parsed = taskTitleArgs.safeParse(rawArgs);
        if (!parsed.success) return fail("Which task did you finish?");
        const found = await resolveOrExplain(parsed.data.title, api, "mark as done");
        if ("failure" in found) return found.failure;
        await api.complete(found.task.id);
        return { ok: true, task: found.task, message: `Marked done: ${found.task.title}.` };
      }
      case "delete_task": {
        const parsed = taskTitleArgs.safeParse(rawArgs);
        if (!parsed.success) return fail("Which task should I delete?");
        const found = await resolveOrExplain(parsed.data.title, api, "delete");
        if ("failure" in found) return found.failure;
        const pending: PendingAction = {
          id: randomUUID(),
          kind: "delete_task",
          taskId: found.task.id,
          title: found.task.title,
          createdAt: new Date().toISOString(),
        };
        sessionStore.setPendingAction(sessionId, pending); // replaces any earlier unconfirmed request
        return { ok: true, pendingAction: pending, message: `Delete the task "${found.task.title}"? Say confirm or cancel.` };
      }
      default:
        return fail(`Unknown task action: ${name}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(message);
  }
}

// ---- confirmation gate for pending actions ----

export interface ConfirmResult {
  status: number;
  body: Record<string, unknown>;
}

/** Runs the prepared action only if the user's confirmation names exactly that pending action and it is fresh. */
export type JobApplier = (sessionId: string, pending: PendingAction) => Promise<{ applied: boolean; message: string }>;

export async function confirmPendingAction(sessionId: string, actionId: string, api: TasksApi, applier?: JobApplier): Promise<ConfirmResult> {
  const pending = sessionStore.getPendingAction(sessionId);
  if (!pending) return { status: 404, body: { success: false, message: "Nothing is waiting for confirmation." } };
  if (pending.id !== actionId) {
    return { status: 409, body: { success: false, message: "That request was replaced by a newer one. Check the latest and confirm again.", pendingAction: pending } };
  }
  if (Date.now() - Date.parse(pending.createdAt) > PENDING_TTL_MS) {
    sessionStore.setPendingAction(sessionId, null);
    return { status: 410, body: { success: false, message: "That confirmation expired. Ask again." } };
  }
  // Clear first so a double tap can't run it twice.
  sessionStore.setPendingAction(sessionId, null);
  if (pending.kind === "apply_job") {
    if (!applier) return { status: 501, body: { success: false, message: "Applying isn't available here." } };
    try {
      const r = await applier(sessionId, pending);
      return { status: r.applied ? 200 : 422, body: { success: r.applied, message: r.message } };
    } catch (error) {
      // The outcome is unknown, so never put it back for a retry: a second click could apply twice.
      return { status: 502, body: { success: false, message: error instanceof Error && error.name === "JobSiteError" ? error.message : "I couldn't finish applying, and I can't tell whether Naukri got it. Check your Applied list on Naukri before trying again." } };
    }
  }
  try {
    if (pending.kind === "delete_task") await api.remove(pending.taskId!);
    return { status: 200, body: { success: true, message: `Deleted the task "${pending.title}".` } };
  } catch (error) {
    sessionStore.setPendingAction(sessionId, pending); // let the user retry
    return { status: 502, body: { success: false, message: "The action failed and nothing was changed.", details: error instanceof Error ? error.message : String(error) } };
  }
}

export function cancelPendingAction(sessionId: string): ConfirmResult {
  const pending = sessionStore.getPendingAction(sessionId);
  sessionStore.setPendingAction(sessionId, null);
  return { status: 200, body: { success: true, message: pending ? `Okay, I won't ${pending.kind === "apply_job" ? "apply to" : "delete"} "${pending.title}".` : "Nothing to cancel." } };
}
