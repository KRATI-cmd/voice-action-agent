import fs from "node:fs";
import path from "node:path";
import { google } from "googleapis";
import { env } from "../config/env.js";
import { EmailDraft } from "../agent/types.js";

// gmail.compose = create/update drafts and send. Nothing that can read the inbox.
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
export const TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";
const SCOPES = [GMAIL_SCOPE, TASKS_SCOPE];

type OAuthClient = InstanceType<typeof google.auth.OAuth2>;

export class GmailNotConfiguredError extends Error {
  override name = "GmailNotConfiguredError";
}

function redirectUri(): string {
  return env.GMAIL_REDIRECT_URI || `http://localhost:${env.PORT}/auth/google/callback`;
}

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function gmailStatus() {
  const creds = readJson(env.GOOGLE_CREDENTIALS_PATH);
  const token = readJson(env.GOOGLE_TOKEN_PATH);
  return {
    credentialsFound: Boolean(creds?.installed || creds?.web),
    authorized: Boolean(token?.refresh_token || token?.access_token),
    /** Whether the saved sign-in includes the Google Tasks permission. */
    tasksAuthorized: String(token?.scope ?? "").includes(TASKS_SCOPE),
    redirectUri: redirectUri(),
  };
}

function buildClient(): OAuthClient {
  const creds = readJson(env.GOOGLE_CREDENTIALS_PATH);
  const cfg = creds?.installed ?? creds?.web;
  if (!cfg?.client_id || !cfg?.client_secret) {
    throw new GmailNotConfiguredError(
      `Gmail is not set up: OAuth client file not found or invalid at ${env.GOOGLE_CREDENTIALS_PATH}`
    );
  }
  const client = new google.auth.OAuth2(cfg.client_id, cfg.client_secret, redirectUri());
  // Persist refreshed access tokens, keeping the original refresh_token.
  client.on("tokens", (tokens) => {
    const current = readJson(env.GOOGLE_TOKEN_PATH) ?? {};
    saveToken({ ...current, ...tokens });
  });
  return client;
}

/** Atomic: write a temp file, then rename over the real one, so a crash mid-write can't leave a truncated token. */
function saveToken(token: object) {
  fs.mkdirSync(path.dirname(env.GOOGLE_TOKEN_PATH), { recursive: true });
  const tmp = `${env.GOOGLE_TOKEN_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(token, null, 2));
  fs.renameSync(tmp, env.GOOGLE_TOKEN_PATH);
}

/**
 * A refresh token that Google no longer accepts (revoked, or expired: 7 days in Testing mode)
 * surfaces as `invalid_grant`. Turn it into an actionable "reconnect" error.
 */
export function toGmailError(error: unknown): unknown {
  const e = error as { message?: string; response?: { data?: { error?: string } } };
  if (e?.response?.data?.error === "invalid_grant" || /invalid_grant/.test(e?.message ?? "")) {
    return new GmailNotConfiguredError(
      "Gmail sign-in expired or was revoked. Reconnect: open http://localhost:" + env.PORT + "/auth/google on the server PC."
    );
  }
  return error;
}

async function withAuthErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toGmailError(error);
  }
}

/** The signed-in Google client, shared with the Tasks service. */
export function getAuthorizedClient(): OAuthClient {
  return authorizedClient();
}

function authorizedClient(): OAuthClient {
  const client = buildClient();
  const token = readJson(env.GOOGLE_TOKEN_PATH);
  if (!token) {
    throw new GmailNotConfiguredError("Gmail is not connected yet: open /auth/google on this PC to sign in.");
  }
  client.setCredentials(token);
  return client;
}

export function getAuthUrl(state: string): string {
  return buildClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent", // always returns a refresh_token
    scope: SCOPES,
    state,
  });
}

export async function handleAuthCallback(code: string) {
  const client = buildClient();
  const { tokens } = await client.getToken(code);
  saveToken(tokens);
}

// ---- MIME encoding ----

/** Header values must be one line: dropping CR/LF blocks header injection from model output. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

/** RFC 2047 encoded-word so non-ASCII subjects (Hindi, emoji, accents) survive. */
function encodeHeader(value: string): string {
  const v = oneLine(value);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

export function toRawMessage(draft: EmailDraft): string {
  const headers = [
    `To: ${draft.to.map(oneLine).join(", ")}`,
    ...(draft.cc.length ? [`Cc: ${draft.cc.map(oneLine).join(", ")}`] : []),
    `Subject: ${encodeHeader(draft.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(draft.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64");
  // Blank line separates headers from body.
  const mime = `${headers.join("\r\n")}\r\n\r\n${body.replace(/.{76}/g, "$&\r\n")}`;
  return Buffer.from(mime, "utf8").toString("base64url");
}

// ---- Gmail operations ----

/** Creates the Gmail draft, or updates it if it already exists. Returns the Gmail draft id. */
export async function syncGmailDraft(draft: EmailDraft): Promise<string> {
  return withAuthErrors(() => syncGmailDraftInner(draft));
}

async function syncGmailDraftInner(draft: EmailDraft): Promise<string> {
  const gmail = google.gmail({ version: "v1", auth: authorizedClient() });
  const raw = toRawMessage(draft);

  if (draft.gmailDraftId) {
    try {
      const res = await gmail.users.drafts.update({
        userId: "me",
        id: draft.gmailDraftId,
        requestBody: { message: { raw } },
      });
      return res.data.id ?? draft.gmailDraftId;
    } catch (error: any) {
      // Deleted or sent from Gmail directly: fall through and create a fresh one.
      if (error?.code !== 404 && error?.status !== 404) throw error;
    }
  }

  const res = await gmail.users.drafts.create({ userId: "me", requestBody: { message: { raw } } });
  if (!res.data.id) throw new Error("Gmail did not return a draft id");
  return res.data.id;
}

/** Ids of the drafts currently in Gmail (first 500). Used to detect duplicates. */
export async function listGmailDraftIds(): Promise<string[]> {
  return withAuthErrors(async () => {
    const gmail = google.gmail({ version: "v1", auth: authorizedClient() });
    const res = await gmail.users.drafts.list({ userId: "me", maxResults: 500 });
    return (res.data.drafts ?? []).map((d) => d.id!).filter(Boolean);
  });
}

/** Reads a Gmail draft back (subject, recipients, text body). Returns null if it doesn't exist. */
export async function getGmailDraft(
  gmailDraftId: string
): Promise<{ to: string; subject: string; body: string } | null> {
  return withAuthErrors(async () => {
    const gmail = google.gmail({ version: "v1", auth: authorizedClient() });
    try {
      const res = await gmail.users.drafts.get({ userId: "me", id: gmailDraftId, format: "full" });
      const payload = res.data.message?.payload;
      const header = (name: string) =>
        payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
      const textPart = payload?.mimeType === "text/plain" ? payload : payload?.parts?.find((p) => p.mimeType === "text/plain");
      const data = textPart?.body?.data ?? payload?.body?.data ?? "";
      return {
        to: header("To"),
        subject: header("Subject"),
        body: Buffer.from(data, "base64url").toString("utf8").replace(/\r\n/g, "\n"),
      };
    } catch (error: any) {
      if (error?.code === 404 || error?.status === 404) return null;
      throw error;
    }
  });
}

/** Deletes a Gmail draft (used to clean up test drafts). Succeeds quietly if it's already gone. */
export async function deleteGmailDraft(gmailDraftId: string): Promise<void> {
  return withAuthErrors(() => deleteGmailDraftInner(gmailDraftId));
}

async function deleteGmailDraftInner(gmailDraftId: string): Promise<void> {
  const gmail = google.gmail({ version: "v1", auth: authorizedClient() });
  try {
    await gmail.users.drafts.delete({ userId: "me", id: gmailDraftId });
  } catch (error: any) {
    if (error?.code !== 404 && error?.status !== 404) throw error;
  }
}

/**
 * Sends the draft. Refuses unless the draft was explicitly approved.
 * Sends the synced Gmail draft itself when there is one, so what's sent is what was shown in Gmail.
 */
export async function sendApprovedEmail(draft: EmailDraft): Promise<string> {
  return withAuthErrors(() => sendApprovedEmailInner(draft));
}

async function sendApprovedEmailInner(draft: EmailDraft): Promise<string> {
  if (draft.status !== "approved_for_send") {
    throw new Error("Send blocked: draft has not been explicitly approved by the user.");
  }
  const gmail = google.gmail({ version: "v1", auth: authorizedClient() });

  if (draft.gmailDraftId) {
    const id = await syncGmailDraft(draft); // make sure Gmail holds exactly the approved revision
    const res = await gmail.users.drafts.send({ userId: "me", requestBody: { id } });
    if (!res.data.id) throw new Error("Gmail did not return a message id");
    return res.data.id;
  }

  const res = await gmail.users.messages.send({ userId: "me", requestBody: { raw: toRawMessage(draft) } });
  if (!res.data.id) throw new Error("Gmail did not return a message id");
  return res.data.id;
}
