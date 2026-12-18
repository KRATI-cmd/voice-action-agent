import express from "express";
import cors from "cors";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import { env } from "./config/env.js";
import crypto from "node:crypto";
import { runAgentTurn, syncActiveDraftToGmail } from "./agent/router.js";
import { executeReviseEmail, invalidRecipients, isValidEmail } from "./agent/emailTools.js";
import { contactStore } from "./agent/contacts.js";
import { criteriaStore } from "./jobs/criteriaStore.js";
import { criteriaPatchSchema, JobSiteError } from "./jobs/types.js";
import { activeSiteId, sites } from "./jobs/jobService.js";
import { runJobSearch, runCheckApply, runCheckAll, prepareApply, executeApply } from "./agent/jobActions.js";
import { approveAndSend } from "./agent/approvalGuard.js";
import { withSessionLock } from "./agent/sessionLock.js";
import { friendlyError } from "./agent/userErrors.js";
import { log } from "./logger.js";
import { confirmPendingAction, cancelPendingAction } from "./agent/taskTools.js";
import { googleTasksApi } from "./services/tasksService.js";
import { sessionStore } from "./agent/sessionStore.js";
import { handleTurn, handleConfirm, requestSendApproval, sessionState } from "./agent/sessionManager.js";
import {
  gmailStatus,
  getAuthUrl,
  handleAuthCallback,
  sendApprovedEmail,
  GmailNotConfiguredError,
} from "./services/gmailService.js";

const app = express();
app.use(cors());
app.use(express.json());

// Request logging: one structured line per request. Uses req.path, never the query string:
// the page's first visit carries ?key=<access key>, which must not end up in logs.
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    if (req.path === "/favicon.ico") return;
    log.info("http", {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - start,
      ip: req.ip?.replace("::ffff:", ""),
    });
  });
  next();
});

// ---- Access control ----
// Through the tunnel or LAN, anyone with the URL could otherwise draft and SEND mail from your Gmail.
// Direct requests from this PC are trusted; everything else needs APP_ACCESS_KEY (x-access-key header).
function isDirectLocal(req: express.Request): boolean {
  const addr = req.socket.remoteAddress ?? "";
  const loopback = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  // cloudflared connects from localhost too, but adds these headers.
  const proxied = Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"]);
  return loopback && !proxied;
}

function hasValidKey(req: express.Request): boolean {
  const expected = env.APP_ACCESS_KEY;
  const given = req.header("x-access-key");
  if (!expected || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const isTrusted = (req: express.Request) => isDirectLocal(req) || hasValidKey(req);

const denied = (res: express.Response) =>
  res.status(401).json({
    success: false,
    message: "Access key required. Open the page once with ?key=<APP_ACCESS_KEY> from server/.env.",
  });

if (env.APP_ACCESS_KEY) {
  app.use("/api", (req, res, next) => (isTrusted(req) ? next() : denied(res)));
} else {
  log.warn("no_access_key", { note: "APP_ACCESS_KEY is not set: remote clients can draft, but sending is allowed only from this PC." });
}

const turnRequestSchema = z.object({
  sessionId: z.string().min(1).default("default-session"),
  prompt: z.string().trim().min(1, "prompt is required").max(4000, "prompt is too long"),
});

// Serve the web client (../client relative to the server folder) at /
// The built React app (web/dist) wins; the old single-file client is the fallback.
const clientDir = [
  path.resolve(process.cwd(), "../web/dist"),
  path.resolve(process.cwd(), "web/dist"),
  path.resolve(process.cwd(), "../client"),
  path.resolve(process.cwd(), "client"),
].find(
  (p) => fs.existsSync(path.join(p, "index.html"))
);
if (clientDir) {
  log.info("client_dir", { clientDir });
  app.use(express.static(clientDir));
} else {
  log.warn("client_missing", { note: "GET / will return JSON status instead." });
  app.get("/", (_req, res) => {
    res.json({
      status: "ok",
      service: "voice-action-agent",
      model: process.env.MODEL_NAME || "gemini-3.5-flash",
    });
  });
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "voice-action-agent",
    timestamp: new Date().toISOString(),
  });
});

app.post("/api/agent/turn", async (req, res) => {
  const parsed = turnRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: "Invalid request body",
      issues: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const result = await runAgentTurn(parsed.data.sessionId, parsed.data.prompt);
    res.json({ success: true, ...result });
  } catch (error) {
    // Raw error (with stack) goes to the log; the user gets one short, safe sentence.
    log.error("turn_failed", { sessionId: parsed.data.sessionId, error });
    const friendly = friendlyError(error);
    res.status(friendly.code === "busy" || friendly.code === "timeout" || friendly.code === "network" ? 503 : 500).json({
      success: false,
      code: friendly.code,
      message: friendly.message,
    });
  }
});

// ---- Gmail connection ----

app.get("/api/gmail/status", (req, res) => {
  res.json({ success: true, ...gmailStatus(), canConnectHere: isDirectLocal(req) });
});

// OAuth sign-in: only from this PC (the redirect goes to localhost anyway).
const oauthStates = new Set<string>();

app.get("/auth/google", (req, res) => {
  if (!isDirectLocal(req)) {
    res.status(403).send("Connect Gmail from the server PC: open http://localhost:" + env.PORT + "/auth/google there.");
    return;
  }
  try {
    const state = crypto.randomBytes(16).toString("hex");
    oauthStates.add(state);
    setTimeout(() => oauthStates.delete(state), 10 * 60_000);
    res.redirect(getAuthUrl(state));
  } catch (error) {
    res.status(500).send(error instanceof Error ? error.message : String(error));
  }
});

app.get("/auth/google/callback", async (req, res) => {
  const { code, state, error } = req.query as Record<string, string | undefined>;
  if (!isDirectLocal(req)) {
    res.status(403).send("Forbidden");
    return;
  }
  if (error) {
    res.status(400).send(`Google sign-in was cancelled or failed: ${error}`);
    return;
  }
  if (!code || !state || !oauthStates.delete(state)) {
    res.status(400).send("Invalid or expired sign-in attempt. Start again at /auth/google.");
    return;
  }
  try {
    await handleAuthCallback(code);
    log.info("gmail_connected");
    res.send(`<p>Gmail connected. You can close this tab and go back to <a href="/">the agent</a>.</p>`);
  } catch (e) {
    log.error("gmail_token_exchange_failed", { error: e });
    res.status(500).send("Google sign-in failed. Start again at /auth/google. Details are in the server log.");
  }
});

// ---- Approval gate ----

const approveSendSchema = z.object({
  sessionId: z.string().min(1),
  confirm: z.literal(true, { message: "Explicit confirmation (confirm: true) is required" }),
  // The exact draft version the user looked at; a revision in between blocks the send.
  draftId: z.string().min(1),
  revisionCount: z.number().int().min(0),
});

// Direct edit from the draft card: no model involved, so typed addresses can't be misheard.
const updateDraftSchema = z.object({
  sessionId: z.string().min(1),
  draftId: z.string().min(1),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
});

app.post("/api/email/update", async (req, res) => {
  const parsed = updateDraftSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid request", issues: parsed.error.flatten().fieldErrors });
    return;
  }
  const { sessionId, draftId, ...fields } = parsed.data;
  await withSessionLock(sessionId, async () => {
  const draft = sessionStore.getActiveEmailDraft(sessionId);
  if (!draft || draft.id !== draftId) {
    res.status(404).json({ success: false, message: "That draft is no longer active", activeEmailDraft: draft });
    return;
  }
  const clean = (list?: string[]) => list?.map((s) => s.trim()).filter(Boolean);
  const result = executeReviseEmail(sessionId, {
    to: clean(fields.to),
    cc: clean(fields.cc),
    subject: fields.subject?.trim() || undefined,
    body: fields.body?.trim() || undefined,
    changeSummary: "edited by hand",
  });
  if (!result.ok) {
    res.status(400).json({ success: false, message: result.error, activeEmailDraft: draft });
    return;
  }
  const gmailSync = await syncActiveDraftToGmail(sessionId);
  const bad = invalidRecipients(result.draft);
  res.json({
    success: true,
    activeEmailDraft: sessionStore.getActiveEmailDraft(sessionId),
    gmailSync,
    warning: bad.length ? `Not a valid email address: ${bad.join(", ")}` : undefined,
  });
  });
});

// ---- Confirmation for other side-effecting actions (e.g. deleting a task) ----

const confirmActionSchema = z.object({
  sessionId: z.string().min(1),
  actionId: z.string().min(1),
  confirm: z.literal(true, { message: "Explicit confirmation (confirm: true) is required" }),
});

app.post("/api/action/confirm", async (req, res) => {
  const parsed = confirmActionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid request", issues: parsed.error.flatten().fieldErrors });
    return;
  }
  const result = await withSessionLock(parsed.data.sessionId, () =>
    confirmPendingAction(parsed.data.sessionId, parsed.data.actionId, googleTasksApi, (sid, p) => executeApply(sid, p))
  );
  log.info("action_confirm", { sessionId: parsed.data.sessionId, actionId: parsed.data.actionId, status: result.status });
  res.status(result.status).json(result.body);
});

app.post("/api/action/cancel", async (req, res) => {
  const sessionId = z.string().min(1).safeParse(req.body?.sessionId);
  if (!sessionId.success) {
    res.status(400).json({ success: false, message: "sessionId is required" });
    return;
  }
  const result = await withSessionLock(sessionId.data, async () => cancelPendingAction(sessionId.data));
  res.status(result.status).json(result.body);
});

// Lets the page restore its draft card / pending confirmation after a reload or a server restart.
app.get("/api/session/state", (req, res) => {
  const sessionId = z.string().min(1).safeParse(req.query.sessionId);
  if (!sessionId.success) {
    res.status(400).json({ success: false, message: "sessionId is required" });
    return;
  }
  res.json({
    success: true,
    activeEmailDraft: sessionStore.getActiveEmailDraft(sessionId.data),
    pendingAction: sessionStore.getPendingAction(sessionId.data),
  });
});

// ---- Contacts: spoken names -> saved addresses ----

const contactSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80),
  email: z.string().trim().toLowerCase().refine(isValidEmail, "Not a valid email address"),
  aliases: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
});

app.get("/api/contacts", (_req, res) => {
  res.json({ success: true, contacts: contactStore.list() });
});

app.post("/api/contacts", (req, res) => {
  const parsed = contactSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid contact", issues: parsed.error.flatten().fieldErrors });
    return;
  }
  const contact = contactStore.add(parsed.data);
  log.info("contact_saved", { contactId: contact.id }); // never log the name or address
  res.json({ success: true, contact, contacts: contactStore.list() });
});

app.delete("/api/contacts/:id", (req, res) => {
  const removed = contactStore.remove(req.params.id);
  res.status(removed ? 200 : 404).json({ success: removed, contacts: contactStore.list() });
});

// ---- Jobs (read-only): criteria, site sign-in, search ----

const jobErrorStatus: Record<JobSiteError["code"], number> = {
  busy: 409, not_logged_in: 409, blocked: 503, timeout: 504, unexpected_page: 502, not_enabled: 501,
};

app.get("/api/jobs/criteria", (_req, res) => {
  res.json({ success: true, criteria: criteriaStore.get() });
});

app.put("/api/jobs/criteria", (req, res) => {
  const parsed = criteriaPatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid criteria", issues: parsed.error.flatten().fieldErrors });
    return;
  }
  res.json({ success: true, criteria: criteriaStore.update(parsed.data) });
});

app.get("/api/jobs/status", async (req, res) => {
  const source = activeSiteId();
  const naukri = await (sites[source] ?? sites.naukri!).status();
  res.json({ success: true, naukri, source, canConnectHere: canStartNaukriLogin(req) });
});

// Opens a real Chrome window on THIS PC for the user to sign in. Only from the PC itself, like /auth/google.
// The sign-in window opens on the machine running the server. A PC can start it itself; a cloud VM (where nobody
// sits at the machine) lets a caller holding the access key start it, because the window is watched through noVNC.
const canStartNaukriLogin = (req: express.Request) => isDirectLocal(req) || (process.env.NAUKRI_REMOTE_LOGIN === "1" && hasValidKey(req));

app.post("/api/jobs/naukri/login", (req, res) => {
  if (!canStartNaukriLogin(req)) {
    res.status(403).json({ success: false, message: "Connect Naukri from the server PC: the sign-in window opens there." });
    return;
  }
  sites.naukri!.login().then(
    () => log.info("naukri_connected"),
    (error) => log.warn("naukri_login_failed", { error })
  );
  res.status(202).json({ success: true, message: process.env.NAUKRI_REMOTE_LOGIN === "1" ? "A sign-in window is opening on the server. Open the remote screen link to sign in to Naukri there." : "A Chrome window is opening on the PC. Sign in to Naukri there." });
});

const jobsError = (res: express.Response, sessionId: string, error: unknown) => {
  if (error instanceof JobSiteError) {
    res.status(jobErrorStatus[error.code]).json(sessionState(sessionId, error.message, { success: false, code: error.code }));
    return;
  }
  log.error("jobs_failed", { sessionId, error });
  res.status(500).json(sessionState(sessionId, friendlyError(error).message, { success: false, code: "error" }));
};

app.post("/api/session/:id/jobs/search", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  if (!id.success) { res.status(400).json({ success: false, message: "Invalid session id" }); return; }
  try {
    const { message } = await withSessionLock(id.data, () => runJobSearch(id.data, undefined, undefined, { autoCheck: true }));
    res.json(sessionState(id.data, message));
  } catch (error) {
    jobsError(res, id.data, error);
  }
});

// "Apply" on a job card: only ASKS for confirmation (the approval card then appears); nothing is applied here.
app.post("/api/session/:id/jobs/apply", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = z.object({ jobId: z.string().min(1) }).safeParse(req.body);
  if (!id.success || !body.success) { res.status(400).json({ success: false, message: "Invalid request" }); return; }
  try {
    const r = await withSessionLock(id.data, () => prepareApply(id.data, body.data.jobId));
    res.status(r.ok ? 200 : 409).json(sessionState(id.data, r.message, { success: r.ok, ...(r.ok ? {} : { code: "cannot_apply" }) }));
  } catch (error) {
    log.error("apply_prepare_failed", { sessionId: id.data, error });
    res.status(500).json(sessionState(id.data, friendlyError(error).message, { success: false, code: "unknown" }));
  }
});

app.post("/api/session/:id/jobs/check-all", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  if (!id.success) { res.status(400).json({ success: false, message: "Invalid session id" }); return; }
  try {
    const { checked, remaining } = await withSessionLock(id.data, () => runCheckAll(id.data));
    const msg = checked === 0 ? "All jobs in the list are already checked." : `Checked ${checked} job${checked === 1 ? "" : "s"}.${remaining ? ` ${remaining} still unchecked: tap Check all again.` : ""}`;
    res.json(sessionState(id.data, msg));
  } catch (error) {
    jobsError(res, id.data, error);
  }
});

app.post("/api/session/:id/jobs/check-apply", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = z.object({ jobId: z.string().min(1) }).safeParse(req.body);
  if (!id.success || !body.success) { res.status(400).json({ success: false, message: "Invalid request" }); return; }
  try {
    const updated = await withSessionLock(id.data, () => runCheckApply(id.data, body.data.jobId));
    if (!updated) { res.status(404).json(sessionState(id.data, "That job isn't in the current list.", { success: false, code: "no_such_job" })); return; }
    const label = updated.applyType === "direct" ? "has Naukri's own Apply button" : updated.applyType === "company_site" ? "sends you to the company's website" : "has no Apply button I could identify";
    res.json(sessionState(id.data, `${updated.title} at ${updated.company} ${label}.`));
  } catch (error) {
    jobsError(res, id.data, error);
  }
});

// ---- Session endpoints (Day 6): every response carries { sessionId, phase, activeDraft, spokenResponse, ... } ----

const managerDeps = { sender: { send: sendApprovedEmail, isConfigError: (e: unknown) => e instanceof GmailNotConfiguredError } };
const sessionIdParam = z.string().min(1).max(100);

app.get("/api/session/:id", (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  if (!id.success) { res.status(400).json({ success: false, message: "Invalid session id" }); return; }
  res.json(sessionState(id.data));
});

app.post("/api/session/:id/turn", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = z.object({ prompt: z.string().trim().min(1, "prompt is required").max(4000, "prompt is too long") }).safeParse(req.body);
  if (!id.success || !body.success) {
    res.status(400).json({ success: false, message: "Invalid request", issues: body.success ? undefined : body.error.flatten().fieldErrors });
    return;
  }
  try {
    const result = await handleTurn(id.data, body.data.prompt, managerDeps);
    res.status(result.status).json(result.body);
  } catch (error) {
    log.error("turn_failed", { sessionId: id.data, error });
    const friendly = friendlyError(error);
    res
      .status(friendly.code === "busy" || friendly.code === "timeout" || friendly.code === "network" ? 503 : 500)
      .json(sessionState(id.data, friendly.message, { success: false, code: friendly.code }));
  }
});

const sessionConfirmSchema = z.object({
  decision: z.enum(["approve", "cancel"]),
  target: z.enum(["send", "action"]).optional(),
  draftId: z.string().min(1).optional(),
  revisionCount: z.number().int().min(0).optional(),
  actionId: z.string().min(1).optional(),
  // Approving needs an explicit true, like /api/email/approve-send.
  confirm: z.boolean().optional(),
});

app.post("/api/session/:id/confirm", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = sessionConfirmSchema.safeParse(req.body);
  if (!id.success || !body.success) {
    res.status(400).json({ success: false, message: "Invalid request", issues: body.success ? undefined : body.error.flatten().fieldErrors });
    return;
  }
  if (body.data.decision === "approve" && body.data.confirm !== true) {
    res.status(400).json({ success: false, message: "Explicit confirmation (confirm: true) is required" });
    return;
  }
  try {
    log.info("session_confirm", { sessionId: id.data, decision: body.data.decision, target: body.data.target });
    const result = await handleConfirm(id.data, body.data, managerDeps);
    res.status(result.status).json(result.body);
  } catch (error) {
    log.error("confirm_failed", { sessionId: id.data, error });
    res.status(500).json(sessionState(id.data, friendlyError(error).message, { success: false, code: "error" }));
  }
});

// Typed edit from the draft card (no model, so addresses can't be misheard). Any edit cancels a pending approval.
app.post("/api/session/:id/edit", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = updateDraftSchema.omit({ sessionId: true }).safeParse(req.body);
  if (!id.success || !body.success) { res.status(400).json({ success: false, message: "Invalid request" }); return; }
  const sessionId = id.data;
  const { draftId, ...fields } = body.data;
  const clean = (list?: string[]) => list?.map((s) => s.trim()).filter(Boolean);
  await withSessionLock(sessionId, async () => {
    const draft = sessionStore.getActiveEmailDraft(sessionId);
    if (!draft || draft.id !== draftId) {
      res.status(404).json(sessionState(sessionId, "That draft is no longer active.", { success: false, code: "stale_draft" }));
      return;
    }
    const result = executeReviseEmail(sessionId, {
      to: clean(fields.to), cc: clean(fields.cc),
      subject: fields.subject?.trim() || undefined, body: fields.body?.trim() || undefined,
      changeSummary: "edited by hand",
    });
    if (!result.ok) {
      res.status(400).json(sessionState(sessionId, result.error, { success: false, code: "edit_refused" }));
      return;
    }
    const gmailSync = await syncActiveDraftToGmail(sessionId);
    const bad = invalidRecipients(result.draft);
    res.json(sessionState(sessionId, bad.length ? `Saved, but this isn't a valid email address: ${bad.join(", ")}` : "Draft updated.", { gmailSync }));
  });
});

// Send-approval step on its own (button "Send" before the card exists): body { draftId, revisionCount }.
app.post("/api/session/:id/request-send", async (req, res) => {
  const id = sessionIdParam.safeParse(req.params.id);
  const body = z.object({ draftId: z.string().min(1), revisionCount: z.number().int().min(0) }).safeParse(req.body);
  if (!id.success || !body.success) { res.status(400).json({ success: false, message: "Invalid request" }); return; }
  const result = await requestSendApproval(id.data, body.data.draftId, body.data.revisionCount);
  res.status(result.status).json(result.body);
});

app.post("/api/email/approve-send", async (req, res) => {
  if (!isTrusted(req)) {
    denied(res);
    return;
  }
  const parsed = approveSendSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid request", issues: parsed.error.flatten().fieldErrors });
    return;
  }
  const { sessionId, draftId, revisionCount } = parsed.data;
  log.info("send_requested", { sessionId, draftId, revisionCount });

  const result = await approveAndSend(
    sessionId,
    { draftId, revisionCount },
    { send: sendApprovedEmail, isConfigError: (e) => e instanceof GmailNotConfiguredError }
  );
  log.info("send_result", { sessionId, draftId, status: result.status, sent: result.status === 200 });
  res.status(result.status).json(result.body);
});

app.listen(Number(env.PORT), () => {
  log.info("listening", { port: env.PORT, local: `http://localhost:${env.PORT}` });
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) {
        log.info("network_address", { url: `http://${a.address}:${env.PORT}` });
      }
    }
  }
});