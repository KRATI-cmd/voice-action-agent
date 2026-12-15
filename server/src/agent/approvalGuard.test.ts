import { describe, expect, it, vi } from "vitest";
import { approveAndSend } from "./approvalGuard";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";
import { sessionStore } from "./sessionStore";

let n = 0;
function sessionWithDraft(to = ["manager@example.com"]) {
  const sid = `guard-${Date.now()}-${n++}`;
  executeDraftEmail(sid, { to, subject: "Leave Request", body: "Requesting leave for tomorrow." });
  const d = sessionStore.getActiveEmailDraft(sid)!;
  return { sid, review: { draftId: d.id, revisionCount: d.revisionCount } };
}
const status = (sid: string) => sessionStore.getActiveEmailDraft(sid)!.status;

describe("approveAndSend (human-in-the-loop gate)", () => {
  it("sends the reviewed revision and records it as sent", async () => {
    const { sid, review } = sessionWithDraft();
    const send = vi.fn().mockResolvedValue("msg_1");

    const r = await approveAndSend(sid, review, { send });

    expect(r.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].status).toBe("approved_for_send"); // sender only ever sees an approved draft
    expect(sessionStore.getActiveEmailDraft(sid)).toMatchObject({ status: "sent", sentMessageId: "msg_1" });
  });

  it("cancelling (never approving) leaves the draft editable and nothing sent", async () => {
    const { sid, review } = sessionWithDraft();
    const send = vi.fn();

    // The user opened the confirm box and cancelled: the UI never calls the server, so state is untouched.
    expect(status(sid)).toBe("draft");
    executeReviseEmail(sid, { body: "Shorter note.", changeSummary: "shorter" });
    expect(sessionStore.getActiveEmailDraft(sid)!.revisionCount).toBe(1);
    expect(send).not.toHaveBeenCalled();

    // ...and the approval they cancelled can no longer be replayed against the edited draft.
    const stale = await approveAndSend(sid, review, { send });
    expect(stale.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
    expect(status(sid)).toBe("draft");

    // Approving the new revision works.
    const d = sessionStore.getActiveEmailDraft(sid)!;
    send.mockResolvedValue("msg_2");
    expect((await approveAndSend(sid, { draftId: d.id, revisionCount: d.revisionCount }, { send })).status).toBe(200);
  });

  it("blocks when there is no draft", async () => {
    const send = vi.fn();
    expect((await approveAndSend("no-such-session", { draftId: "x", revisionCount: 0 }, { send })).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  it("blocks a different draft id", async () => {
    const { sid } = sessionWithDraft();
    const send = vi.fn();
    expect((await approveAndSend(sid, { draftId: "other", revisionCount: 0 }, { send })).status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it("blocks invalid recipients", async () => {
    const { sid, review } = sessionWithDraft(["Rahul Sharma"]);
    const send = vi.fn();
    const r = await approveAndSend(sid, review, { send });
    expect(r.status).toBe(400);
    expect(String(r.body.message)).toContain("Rahul Sharma");
    expect(send).not.toHaveBeenCalled();
  });

  it("a double tap sends exactly once", async () => {
    const { sid, review } = sessionWithDraft();
    let release!: (id: string) => void;
    const send = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));

    const first = approveAndSend(sid, review, { send });
    const second = await approveAndSend(sid, review, { send }); // arrives while the first is in flight
    expect(second.status).toBe(409);
    release("msg_3");
    expect((await first).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses a second send of the same email", async () => {
    const { sid, review } = sessionWithDraft();
    const send = vi.fn().mockResolvedValue("msg_4");
    await approveAndSend(sid, review, { send });
    expect((await approveAndSend(sid, review, { send })).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("unlocks the draft when sending fails so the user can retry", async () => {
    const { sid, review } = sessionWithDraft();
    const send = vi.fn().mockRejectedValueOnce(new Error("Gmail down")).mockResolvedValueOnce("msg_5");

    const failed = await approveAndSend(sid, review, { send });
    expect(failed.status).toBe(502);
    expect(status(sid)).toBe("draft");

    expect((await approveAndSend(sid, review, { send })).status).toBe(200);
  });

  it("reports a missing Gmail setup as 503", async () => {
    const { sid, review } = sessionWithDraft();
    class NotConfigured extends Error {}
    const r = await approveAndSend(sid, review, {
      send: async () => { throw new NotConfigured("no creds"); },
      isConfigError: (e) => e instanceof NotConfigured,
    });
    expect(r.status).toBe(503);
    expect(status(sid)).toBe("draft");
  });
});
