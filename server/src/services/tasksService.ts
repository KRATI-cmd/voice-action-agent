import { google } from "googleapis";
import { getAuthorizedClient, GmailNotConfiguredError } from "./gmailService.js";

export interface TaskItem {
  id: string;
  title: string;
  notes?: string;
  /** YYYY-MM-DD (Google Tasks stores a date only; the time part is ignored). */
  due?: string;
}

/** The operations the agent needs. A fake can be injected in tests. */
export interface TasksApi {
  create(input: { title: string; notes?: string; due?: string }): Promise<TaskItem>;
  listOpen(limit?: number): Promise<TaskItem[]>;
  complete(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Turns Google's "API not enabled" / "missing permission" errors into something actionable. */
export function toTasksError(error: unknown): unknown {
  const e = error as { code?: number; message?: string; response?: { data?: { error?: { message?: string } } } };
  const text = `${e?.message ?? ""} ${e?.response?.data?.error?.message ?? ""}`;
  if (/Tasks API has not been used|accessNotConfigured|SERVICE_DISABLED/i.test(text)) {
    return new GmailNotConfiguredError(
      "The Google Tasks API isn't enabled for your Google Cloud project. Enable it at " +
        "https://console.cloud.google.com/apis/library/tasks.googleapis.com and try again."
    );
  }
  if (e?.code === 403 && /insufficient|scope/i.test(text)) {
    return new GmailNotConfiguredError(
      "Google Tasks permission hasn't been granted yet. Reconnect Google at http://localhost:3001/auth/google on the server PC."
    );
  }
  if (/invalid_grant/.test(text)) {
    return new GmailNotConfiguredError(
      "Google sign-in expired or was revoked. Reconnect at http://localhost:3001/auth/google on the server PC."
    );
  }
  return error;
}

const LIST = "@default";
const client = () => google.tasks({ version: "v1", auth: getAuthorizedClient() });

const toItem = (t: { id?: string | null; title?: string | null; notes?: string | null; due?: string | null }): TaskItem => ({
  id: t.id ?? "",
  title: t.title ?? "(untitled)",
  ...(t.notes ? { notes: t.notes } : {}),
  ...(t.due ? { due: t.due.slice(0, 10) } : {}),
});

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toTasksError(error);
  }
}

export const googleTasksApi: TasksApi = {
  create: ({ title, notes, due }) =>
    wrap(async () => {
      const res = await client().tasks.insert({
        tasklist: LIST,
        requestBody: { title, ...(notes ? { notes } : {}), ...(due ? { due: `${due}T00:00:00.000Z` } : {}) },
      });
      return toItem(res.data);
    }),

  listOpen: (limit = 20) =>
    wrap(async () => {
      const res = await client().tasks.list({ tasklist: LIST, showCompleted: false, showHidden: false, maxResults: limit });
      return (res.data.items ?? []).map(toItem);
    }),

  complete: (id) =>
    wrap(async () => {
      await client().tasks.patch({ tasklist: LIST, task: id, requestBody: { status: "completed" } });
    }),

  remove: (id) =>
    wrap(async () => {
      await client().tasks.delete({ tasklist: LIST, task: id });
    }),
};
