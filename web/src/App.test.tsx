import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import type { EmailDraft, Phase, SessionState } from "./types";

const NO_CRITERIA = { keywords: "", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true };

// A stand-in server that follows the real contract: it owns the state, the UI only renders what it returns.
function fakeServer() {
  let draft: EmailDraft | null = null;
  let awaiting = false;
  let sent = false;
  const calls: string[] = [];
  const phase = (): Phase => (!draft ? "idle" : sent ? "sent" : awaiting ? "awaiting_send_approval" : "drafting");
  const snap = (spoken = ""): SessionState => ({
    success: true, sessionId: "s1", phase: phase(), activeDraft: draft && { ...draft, status: sent ? "sent" : "draft" },
    pendingAction: null, spokenResponse: spoken, naukriOutput: null, jobCriteria: NO_CRITERIA,
  });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${init?.method} ${url} ${JSON.stringify(body)}`);
    let out: SessionState;
    if (url.endsWith("/turn")) {
      if (/send it/i.test(body.prompt) && draft) { awaiting = true; out = snap("Send it?"); }
      else { draft = { id: "d1", to: ["boss@example.com"], cc: [], subject: "Leave", body: "Leave tomorrow.", status: "draft", revisionCount: 0 }; out = snap("Draft ready."); }
    } else if (url.endsWith("/request-send")) { awaiting = true; out = snap("Send it?"); }
    else if (url.endsWith("/confirm")) {
      if (body.decision === "cancel") { awaiting = false; out = snap("Okay, not sending."); }
      else { sent = true; awaiting = false; out = snap("Sent."); }
    } else out = snap();
    return new Response(JSON.stringify(out), { status: 200 });
  });
  return { fetchMock, calls };
}

const badge = () => screen.getByTestId("phase-badge");

describe("App <-> session state", () => {
  it("voice/typed turn and button turn land on the same server phase, and Confirm Send only appears in awaiting_send_approval", async () => {
    const { fetchMock, calls } = fakeServer();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="s1" speakReplies={false} />);
    await waitFor(() => expect(badge()).toHaveTextContent("Ready"));

    await user.type(screen.getByPlaceholderText(/type or tap/i), "draft an email to boss{enter}");
    await waitFor(() => expect(badge()).toHaveTextContent("Drafting"));
    expect(screen.getByText("Leave tomorrow.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm Send" })).toBeNull();

    // spoken "send it" (a turn) opens the card
    await user.type(screen.getByPlaceholderText(/type or tap/i), "send it{enter}");
    await waitFor(() => expect(badge()).toHaveTextContent("Awaiting approval"));
    expect(screen.getByRole("button", { name: "Confirm Send" })).toBeInTheDocument();

    // Cancel button returns to drafting; nothing sent
    expect(screen.getByLabelText("Email body preview")).toHaveTextContent("Leave tomorrow."); // the card shows the body to approve
    await user.click(screen.getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(badge()).toHaveTextContent("Drafting"));
    expect(calls.some((c) => c.includes('"decision":"approve"'))).toBe(false);

    // Send… button path -> approval card -> Confirm Send, with the reviewed version attached and confirm:true
    await user.click(screen.getByRole("button", { name: "Review & Send" }));
    await waitFor(() => expect(badge()).toHaveTextContent("Awaiting approval"));
    await user.click(screen.getByRole("button", { name: "Confirm Send" }));
    await waitFor(() => expect(badge()).toHaveTextContent("Sent"));
    const approve = calls.find((c) => c.includes('"decision":"approve"'))!;
    expect(approve).toContain('"confirm":true');
    expect(approve).toContain('"draftId":"d1"');
    expect(approve).toContain('"revisionCount":0');
    expect(screen.queryByRole("button", { name: "Confirm Send" })).toBeNull();
  });

  it("restores the approval card after a reload", async () => {
    const state: SessionState = {
      success: true, sessionId: "s2", phase: "awaiting_send_approval", pendingAction: null, spokenResponse: "", naukriOutput: null, jobCriteria: NO_CRITERIA,
      activeDraft: { id: "d9", to: ["a@b.co"], cc: [], subject: "Hi", body: "Body", status: "draft", revisionCount: 2 },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(state))));
    render(<App sessionId="s2" speakReplies={false} />);
    expect(await screen.findByRole("button", { name: "Confirm Send" })).toBeInTheDocument();
    expect(badge()).toHaveTextContent("Awaiting approval");
  });

  it("shows the server's message and re-syncs when a request fails", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/api/jobs")) return new Response("{}");
      n++;
      if (n === 1) return new Response(JSON.stringify({ success: true, sessionId: "s3", phase: "idle", activeDraft: null, pendingAction: null, spokenResponse: "", naukriOutput: null }));
      if (n === 2) return new Response(JSON.stringify({ success: false, message: "Server is busy" }), { status: 503 });
      return new Response(JSON.stringify({ success: true, sessionId: "s3", phase: "idle", activeDraft: null, pendingAction: null, spokenResponse: "", naukriOutput: null }));
    }));
    const user = userEvent.setup();
    render(<App sessionId="s3" speakReplies={false} />);
    await waitFor(() => expect(n).toBe(1));
    await user.type(screen.getByPlaceholderText(/type or tap/i), "hello{enter}");
    expect((await screen.findAllByText(/Server is busy/)).length).toBeGreaterThan(0); // in the log and the latest-reply banner
    await waitFor(() => expect(n).toBe(3)); // resynced
  });
});
