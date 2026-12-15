// End-to-end smoke check against the REAL Gmail account. Run: npm run smoke:gmail
//
//   1. creates a test draft in Gmail           (also forces an OAuth token refresh, see below)
//   2. edits its subject and body twice        (must update the same Gmail draft in place)
//   3. requests approval once and cancels      (nothing is sent; the draft stays editable)
//   4. deletes the test draft                  (always, even if a step above failed)
//
// It NEVER sends an email. The token file is copied to a temp file with an expired access token, so
// the first Gmail call must refresh it; the script then checks the refreshed token was written back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const realTokenPath = path.resolve(process.cwd(), process.env.GOOGLE_TOKEN_PATH ?? "./src/config/google-token.json");
if (!fs.existsSync(realTokenPath)) {
  console.error(`No token at ${realTokenPath}. Connect Gmail first (http://localhost:3001/auth/google).`);
  process.exit(1);
}

// Work on a copy so the real token file is never touched by this test.
const tmpToken = path.join(os.tmpdir(), `smoke-token-${Date.now()}.json`);
const original = JSON.parse(fs.readFileSync(realTokenPath, "utf8"));
fs.writeFileSync(tmpToken, JSON.stringify({ ...original, access_token: "expired-on-purpose", expiry_date: 1 }));
process.env.GOOGLE_TOKEN_PATH = tmpToken; // must be set before the app modules read their env

const { executeDraftEmail, executeReviseEmail } = await import("../src/agent/emailTools.js");
const { sessionStore } = await import("../src/agent/sessionStore.js");
const { approveAndSend } = await import("../src/agent/approvalGuard.js");
const { syncGmailDraft, deleteGmailDraft, getGmailDraft, listGmailDraftIds } = await import("../src/services/gmailService.js");

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

const sid = `smoke-${Date.now()}`;
const stamp = new Date().toISOString();
let gmailDraftId: string | undefined;
const idsBefore = new Set(await listGmailDraftIds()); // inbox baseline, to prove no duplicates / full cleanup

try {
  // 1. create
  executeDraftEmail(sid, {
    to: ["smoke-test@example.com"],
    subject: `[SMOKE TEST] ${stamp}`,
    body: "Automated smoke test draft. Safe to delete.",
  });
  gmailDraftId = await syncGmailDraft(sessionStore.getActiveEmailDraft(sid)!);
  sessionStore.setActiveEmailDraft(sid, { ...sessionStore.getActiveEmailDraft(sid)!, gmailDraftId });
  check("created Gmail draft", Boolean(gmailDraftId), gmailDraftId);

  // read it back from Gmail: what's stored is what we meant to create
  const created = await getGmailDraft(gmailDraftId);
  check("fetched draft matches (subject/body/recipient)",
    created?.subject === `[SMOKE TEST] ${stamp}` && created.body.trim() === "Automated smoke test draft. Safe to delete." && created.to.includes("smoke-test@example.com"),
    JSON.stringify(created));
  const afterCreate = (await listGmailDraftIds()).filter((id) => !idsBefore.has(id));
  check("exactly one new draft after create", afterCreate.length === 1 && afterCreate[0] === gmailDraftId, `${afterCreate.length} new`);

  // token refresh persisted
  const refreshed = JSON.parse(fs.readFileSync(tmpToken, "utf8"));
  check("expired access token was refreshed and saved", refreshed.access_token !== "expired-on-purpose" && refreshed.expiry_date > Date.now(),
    `expires in ${Math.round((refreshed.expiry_date - Date.now()) / 60000)} min`);
  check("refresh_token preserved", refreshed.refresh_token === original.refresh_token);

  // 2. edit twice
  executeReviseEmail(sid, { subject: `[SMOKE TEST] edited ${stamp}`, changeSummary: "subject" });
  let d = sessionStore.getActiveEmailDraft(sid)!;
  const id2 = await syncGmailDraft(d);
  check("subject edit updated the same Gmail draft", id2 === gmailDraftId, id2);

  executeReviseEmail(sid, { body: "Edited body from the smoke test.\n\nStill safe to delete.", changeSummary: "body" });
  d = sessionStore.getActiveEmailDraft(sid)!;
  const id3 = await syncGmailDraft(d);
  check("body edit updated the same Gmail draft", id3 === gmailDraftId && d.revisionCount === 2, `rev ${d.revisionCount}`);

  // no duplicate was created by the updates, and Gmail holds the latest content
  const afterEdits = (await listGmailDraftIds()).filter((id) => !idsBefore.has(id));
  check("still exactly one new draft after two edits (no duplicates)", afterEdits.length === 1 && afterEdits[0] === gmailDraftId, `${afterEdits.length} new`);
  const edited = await getGmailDraft(gmailDraftId);
  check("fetched draft shows the edited subject and body",
    edited?.subject === `[SMOKE TEST] edited ${stamp}` && edited.body.includes("Edited body from the smoke test.") && edited.body.includes("\n\n"),
    JSON.stringify(edited));

  // 3. request approval, then cancel (the UI never calls the server on cancel, so just verify the state)
  let sent = false;
  const stale = await approveAndSend(sid, { draftId: d.id, revisionCount: 0 }, { send: async () => { sent = true; return "x"; } });
  check("stale approval is refused", stale.status === 409 && !sent);
  check("after cancel: draft still editable, nothing sent", sessionStore.getActiveEmailDraft(sid)!.status === "draft" && !sent);
} catch (error) {
  failures++;
  console.error("FAIL  unexpected error:", error instanceof Error ? error.message : error);
} finally {
  // 4. always clean up
  if (gmailDraftId) {
    try {
      await deleteGmailDraft(gmailDraftId);
      console.log(`CLEAN deleted test draft ${gmailDraftId}`);
      check("draft is gone after delete", (await getGmailDraft(gmailDraftId)) === null);
      const left = (await listGmailDraftIds()).filter((id) => !idsBefore.has(id));
      check("Drafts folder is back to its original state", left.length === 0, `${left.length} leftover`);
    } catch (e) {
      failures++;
      console.error(`FAIL  could not delete test draft ${gmailDraftId}: ${e instanceof Error ? e.message : e}. Delete it manually in Gmail > Drafts.`);
    }
  }
  fs.rmSync(tmpToken, { force: true });
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nSMOKE TEST PASSED (nothing was sent)");
process.exit(failures ? 1 : 0);
