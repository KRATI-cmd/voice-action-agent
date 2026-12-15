import express from "express";
import cors from "cors";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import { env } from "./config/env.js";
import crypto from "node:crypto";
import { runAgentTurn, syncActiveDraftToGmail } from "./agent/router.js";
import { executeReviseEmail, invalidRecipients } from "./agent/emailTools.js";
import { approveAndSend } from "./agent/approvalGuard.js";
import { withSessionLock } from "./agent/sessionLock.js";
import { friendlyError } from "./agent/userErrors.js";
import { log } from "./logger.js";
import { confirmPendingAction, cancelPendingAction } from "./agent/taskTools.js";
import { googleTasksApi } from "./services/tasksService.js";
import { sessionStore } from "./agent/sessionStore.js";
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
  prompt: z.string().min(1, "prompt is required"),
});

// Serve the web client (../client relative to the server folder) at /
const clientDir = [path.resolve(process.cwd(), "../client"), path.resolve(process.cwd(), "client")].find(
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
    res.status(friendly.code === "busy" || friendly.code === "timeout" ? 503 : 500).json({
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
    confirmPendingAction(parsed.data.sessionId, parsed.data.actionId, googleTasksApi)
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