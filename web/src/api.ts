import type { SessionState } from "./types";

// Remote (tunnel) access: the page is opened once with ?key=<APP_ACCESS_KEY>; keep it and strip it from the URL.
const params = new URLSearchParams(location.search);
if (params.has("key")) {
  localStorage.setItem("accessKey", params.get("key")!);
  params.delete("key");
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : ""));
}

async function call(path: string, method: "GET" | "POST", body?: unknown): Promise<SessionState> {
  const key = localStorage.getItem("accessKey");
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { "content-type": "application/json", ...(key ? { "x-access-key": key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // A dropped connection surfaces as a bare TypeError ("Failed to fetch"): say what it means instead.
    throw new Error("I can't reach the server. Check your connection, then try again. Nothing was sent.");
  }
  const data = (await res.json().catch(() => null)) as SessionState | { message?: string } | null;
  if (data && "phase" in data) return data; // success OR a structured failure: the UI renders either from state
  throw new Error((data as { message?: string } | null)?.message ?? `Request failed (${res.status})`);
}

const enc = encodeURIComponent;

export const api = {
  state: (id: string) => call(`/api/session/${enc(id)}`, "GET"),
  turn: (id: string, prompt: string) => call(`/api/session/${enc(id)}/turn`, "POST", { prompt }),
  edit: (id: string, draftId: string, fields: { to: string[]; cc: string[]; subject: string; body: string }) =>
    call(`/api/session/${enc(id)}/edit`, "POST", { draftId, ...fields }),
  jobSearch: (id: string) => call(`/api/session/${enc(id)}/jobs/search`, "POST", {}),
  checkAll: (id: string) => call(`/api/session/${enc(id)}/jobs/check-all`, "POST", {}),
  jobApply: (id: string, jobId: string) => call(`/api/session/${enc(id)}/jobs/apply`, "POST", { jobId }),
  checkApply: (id: string, jobId: string) => call(`/api/session/${enc(id)}/jobs/check-apply`, "POST", { jobId }),
  requestSend: (id: string, draftId: string, revisionCount: number) =>
    call(`/api/session/${enc(id)}/request-send`, "POST", { draftId, revisionCount }),
  approveSend: (id: string, draftId: string, revisionCount: number) =>
    call(`/api/session/${enc(id)}/confirm`, "POST", { decision: "approve", target: "send", confirm: true, draftId, revisionCount }),
  cancelSend: (id: string) => call(`/api/session/${enc(id)}/confirm`, "POST", { decision: "cancel", target: "send" }),
  resolveAction: (id: string, actionId: string, approve: boolean) =>
    call(`/api/session/${enc(id)}/confirm`, "POST", { decision: approve ? "approve" : "cancel", target: "action", actionId, confirm: approve }),
};

// ---- Contacts ----
export interface Contact { id: string; name: string; email: string; aliases: string[] }

async function contactsCall(method: "GET" | "POST" | "DELETE", path = "", body?: unknown): Promise<Contact[]> {
  const key = localStorage.getItem("accessKey");
  const res = await fetch("/api/contacts" + path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "x-access-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as { contacts?: Contact[]; message?: string; issues?: Record<string, string[]> } | null;
  if (!res.ok || !data?.contacts) {
    const issue = data?.issues && Object.values(data.issues).flat()[0];
    throw new Error(issue ?? data?.message ?? `Request failed (${res.status})`);
  }
  return data.contacts;
}

export const contactsApi = {
  list: () => contactsCall("GET"),
  add: (c: { name: string; email: string; aliases: string[] }) => contactsCall("POST", "", c),
  remove: (id: string) => contactsCall("DELETE", `/${encodeURIComponent(id)}`),
};

// ---- Jobs ----
export interface NaukriStatus { loggedIn: boolean; loginInProgress: boolean }

async function jobsCall<T>(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<T> {
  const key = localStorage.getItem("accessKey");
  const res = await fetch("/api/jobs" + path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "x-access-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as (T & { success?: boolean; message?: string; issues?: Record<string, string[]> }) | null;
  if (!res.ok || !data) {
    const issue = data?.issues && Object.values(data.issues).flat()[0];
    throw new Error(issue ?? data?.message ?? `Request failed (${res.status})`);
  }
  return data;
}

export const jobsApi = {
  status: () => jobsCall<{ naukri: NaukriStatus; canConnectHere: boolean; source?: "naukri" | "adzuna" }>("GET", "/status"),
  connectNaukri: () => jobsCall<{ message: string }>("POST", "/naukri/login", {}),
  saveCriteria: (c: Partial<import("./types").JobCriteria>) => jobsCall<{ criteria: import("./types").JobCriteria }>("PUT", "/criteria", c),
};
