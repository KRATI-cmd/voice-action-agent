import { describe, expect, it, vi } from "vitest";
import { derivePhase, handleConfirm, handleTurn, requestSendApproval, sessionState } from "./sessionManager";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";
import { sessionStore } from "./sessionStore";

let n = 0;
function setup(to = ["boss@example.com"]) {
  const sid = `mgr-${Date.now()}-${n++}`;
  executeDraftEmail(sid, { to, subject: "Leave", body: "Leave tomorrow." });
  const d = sessionStore.getActiveEmailDraft(sid)!;
  const send = vi.fn().mockResolvedValue("msg_1");
  return { sid, d, send, deps: { sender: { send } } };
}
const phase = (sid: string) => sessionState(sid).phase;

describe("phase machine", () => {
  it("idle -> drafting -> awaiting_send_approval -> sending -> sent", async () => {
    const { sid, d, send, deps } = setup();
    expect(derivePhase({ activeEmailDraft: null, pendingAction: null })).toBe("idle");
    expect(phase(sid)).toBe("drafting");

    const r = await handleTurn(sid, "send it", deps);
    expect(r.body.phase).toBe("awaiting_send_approval");
    expect(send).not.toHaveBeenCalled(); // "send it" only opens the card

    let seen = "";
    send.mockImplementation(async () => { seen = phase(sid); return "msg_9"; });
    const done = await handleConfirm(sid, { decision: "approve", draftId: d.id, revisionCount: d.revisionCount }, deps);
    expect(seen).toBe("sending");
    expect(done.body.phase).toBe("sent");
    expect(done.body.activeDraft?.sentMessageId).toBe("msg_9");
  });

  it("button Confirm without opening the approval card is refused", async () => {
    const { sid, d, send, deps } = setup();
    const r = await handleConfirm(sid, { decision: "approve", draftId: d.id, revisionCount: d.revisionCount }, deps);
    expect(r.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it("cancel returns to drafting and nothing is sent", async () => {
    const { sid, d, send, deps } = setup();
    await requestSendApproval(sid, d.id, d.revisionCount);
    const r = await handleConfirm(sid, { decision: "cancel" }, deps);
    expect(r.body.phase).toBe("drafting");
    expect(send).not.toHaveBeenCalled();
  });

  it("an edit while awaiting approval cancels the approval and blocks the stale confirm", async () => {
    const { sid, d, send, deps } = setup();
    await requestSendApproval(sid, d.id, d.revisionCount);
    executeReviseEmail(sid, { body: "Different text.", changeSummary: "x" });
    expect(phase(sid)).toBe("drafting");
    const r = await handleConfirm(sid, { decision: "approve", draftId: d.id, revisionCount: d.revisionCount }, deps);
    expect(r.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it("spoken 'yes, send it' sends the current draft; a failed send returns to drafting with the reason", async () => {
    const { sid, send, deps } = setup();
    send.mockRejectedValueOnce(new Error("boom"));
    const r = await handleTurn(sid, "yes, send it", deps);
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ success: false, phase: "drafting" });
    expect(r.body.spokenResponse).toMatch(/not sent/i);
  });

  it("refuses to open approval for an invalid recipient", async () => {
    const { sid, d } = setup(["not-an-email"]);
    const r = await requestSendApproval(sid, d.id, d.revisionCount);
    expect(r.status).toBe(400);
    expect(r.body.phase).toBe("drafting");
  });

  it("every response carries the full contract", async () => {
    const { sid, deps } = setup();
    const r = await handleTurn(sid, "send it", deps);
    expect(Object.keys(r.body)).toEqual(
      expect.arrayContaining(["sessionId", "phase", "activeDraft", "pendingAction", "spokenResponse", "naukriOutput"])
    );
  });
});
