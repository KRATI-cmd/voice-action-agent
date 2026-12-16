import { describe, expect, it, vi } from "vitest";

// Never reach the real model from these tests: anything that isn't a send/cancel phrase lands here.
vi.mock("./router", () => ({
  runAgentTurn: vi.fn(async () => ({ replyText: "(model reply)", toolResults: [], gmailSync: null })),
}));
import { derivePhase, handleConfirm, handleTurn, requestSendApproval, sessionState } from "./sessionManager";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";
import { sessionStore } from "./sessionStore";
import { runAgentTurn } from "./router";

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

  it("'yes, send it' on its own never sends: it only opens the approval card", async () => {
    const { sid, send, deps } = setup();
    const r = await handleTurn(sid, "yes, send it", deps);
    expect(r.body.phase).toBe("awaiting_send_approval");
    expect(send).not.toHaveBeenCalled();
  });

  it("spoken 'yes, send it' with the card open sends; a failed send returns to drafting with the reason", async () => {
    const { sid, send, deps } = setup();
    await handleTurn(sid, "send it", deps);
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

describe("full sequence (voice and buttons share one state machine)", () => {
  it("draft -> revise -> approval -> keep editing -> approval -> confirm send", async () => {
    const { sid, d, send, deps } = setup();
    expect(phase(sid)).toBe("drafting");

    executeReviseEmail(sid, { body: "Leave tomorrow, please.", changeSummary: "polite" }); // a revise turn
    const rev1 = sessionStore.getActiveEmailDraft(sid)!;
    expect(rev1.revisionCount).toBe(d.revisionCount + 1);

    await handleTurn(sid, "send it", deps); // voice opens the card
    expect(phase(sid)).toBe("awaiting_send_approval");

    const back = await handleConfirm(sid, { decision: "cancel" }, deps); // button: Keep Editing
    expect(back.body.phase).toBe("drafting");
    expect(send).not.toHaveBeenCalled();

    await requestSendApproval(sid, rev1.id, rev1.revisionCount); // button path to the same state
    expect(phase(sid)).toBe("awaiting_send_approval");

    const done = await handleConfirm(sid, { decision: "approve", draftId: rev1.id, revisionCount: rev1.revisionCount }, deps);
    expect(done.body.phase).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].body).toBe("Leave tomorrow, please."); // the revised text, not the original
  });
});

describe("spoken confirmation and cancellation during awaiting_send_approval", () => {
  it("'no, cancel' by voice returns to drafting and sends nothing", async () => {
    const { sid, send, deps } = setup();
    await handleTurn(sid, "send it", deps);
    const r = await handleTurn(sid, "no, cancel", deps);
    expect(r.body.phase).toBe("drafting");
    expect(send).not.toHaveBeenCalled();
  });

  it("a bare 'yes' or stray words with the card open never send", async () => {
    const { sid, send, deps } = setup();
    await handleTurn(sid, "send it", deps);
    // Anything that isn't an explicit send phrase goes to the model, which has no send tool.
    for (const phrase of ["yes", "okay", "uh huh", "sounds good"]) await handleTurn(sid, phrase, deps);
    expect(runAgentTurn).toHaveBeenCalledTimes(4);
    expect(send).not.toHaveBeenCalled();
    expect(sessionStore.getActiveEmailDraft(sid)!.status).toBe("draft");
  });

  it("saying 'yes, send it' twice sends exactly once", async () => {
    const { sid, send, deps } = setup();
    await handleTurn(sid, "send it", deps);
    const first = await handleTurn(sid, "yes, send it", deps);
    const second = await handleTurn(sid, "yes, send it", deps);
    expect(first.body.phase).toBe("sent");
    expect(second.status).toBe(409);
    expect(second.body.spokenResponse).toMatch(/already sent/i);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the button and the voice phrase go through the same gate", async () => {
    const a = setup(); const b = setup();
    await handleTurn(a.sid, "send it", a.deps);
    await handleTurn(a.sid, "yes, send it", a.deps);
    await handleTurn(b.sid, "send it", b.deps);
    await handleConfirm(b.sid, { decision: "approve", draftId: b.d.id, revisionCount: 0 }, b.deps);
    expect(a.send.mock.calls[0][0].status).toBe("approved_for_send");
    expect(b.send.mock.calls[0][0].status).toBe("approved_for_send");
    expect(phase(a.sid)).toBe(phase(b.sid));
  });
});
