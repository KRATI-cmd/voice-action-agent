import { describe, expect, it, vi } from "vitest";
import { approveAndSend } from "./approvalGuard";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";
import { sessionStore } from "./sessionStore";

// States: none -> draft -> approved_for_send -> sent   (approved_for_send -> draft if the send fails)
let n = 0;
const fresh = () => {
  const sid = `state-${Date.now()}-${n++}`;
  executeDraftEmail(sid, { to: ["a@example.com"], subject: "S", body: "B" });
  return sid;
};
const cur = (sid: string) => sessionStore.getActiveEmailDraft(sid)!;
const review = (sid: string) => ({ draftId: cur(sid).id, revisionCount: cur(sid).revisionCount });
const edit = (sid: string) => executeReviseEmail(sid, { body: `edit ${Math.random()}`, changeSummary: "edit" });

describe("session state transitions", () => {
  it("none -> draft", () => {
    const sid = `state-${Date.now()}-empty`;
    expect(sessionStore.getActiveEmailDraft(sid)).toBeNull();
    executeDraftEmail(sid, { to: ["a@example.com"], subject: "S", body: "B" });
    expect(cur(sid).status).toBe("draft");
  });

  it("draft -> draft on every edit, bumping the revision", () => {
    const sid = fresh();
    edit(sid); edit(sid);
    expect(cur(sid)).toMatchObject({ status: "draft", revisionCount: 2 });
  });

  it("draft -> approved_for_send -> sent", async () => {
    const sid = fresh();
    let during = "";
    const send = vi.fn(async () => { during = cur(sid).status; return "m1"; });
    await approveAndSend(sid, review(sid), { send });
    expect(during).toBe("approved_for_send");
    expect(cur(sid).status).toBe("sent");
  });

  it("approved_for_send -> draft when the send fails", async () => {
    const sid = fresh();
    await approveAndSend(sid, review(sid), { send: async () => { throw new Error("boom"); } });
    expect(cur(sid).status).toBe("draft");
  });

  it("sent is terminal: no edits, no second approval", async () => {
    const sid = fresh();
    const r = review(sid);
    await approveAndSend(sid, r, { send: async () => "m1" });

    expect(edit(sid).ok).toBe(false);
    const again = vi.fn();
    expect((await approveAndSend(sid, r, { send: again })).status).toBe(409);
    expect(again).not.toHaveBeenCalled();
    expect(cur(sid).status).toBe("sent");
  });

  it("editing while a send is in flight must not reopen the draft or allow a second send", async () => {
    const sid = fresh();
    const r = review(sid);
    let release!: (id: string) => void;
    const send = vi.fn(() => new Promise<string>((res) => (release = res)));

    const inFlight = approveAndSend(sid, r, { send });
    expect(cur(sid).status).toBe("approved_for_send");

    const edited = edit(sid); // user (or a voice turn) edits mid-send
    expect(edited.ok).toBe(false); // must be refused
    expect(cur(sid).status).toBe("approved_for_send");

    const second = await approveAndSend(sid, review(sid), { send });
    expect(second.status).toBe(409);

    release("m1");
    expect((await inFlight).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(cur(sid).status).toBe("sent");
  });
});
