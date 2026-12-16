import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import type { EmailDraft, PendingAction, Phase, SessionState } from "./types";

const NO_CRITERIA = { keywords: "", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true };

// A stand-in server with the same rules as the real one: drafts, a delete confirmation, and a network that can drop.
function server() {
  let draft: EmailDraft | null = null;
  let pending: PendingAction | null = null;
  let down = false;
  const phase = (): Phase => (pending ? "awaiting_action_confirmation" : draft ? "drafting" : "idle");
  const snap = (spoken = ""): SessionState => ({ success: true, sessionId: "s1", phase: phase(), activeDraft: draft, pendingAction: pending, spokenResponse: spoken, naukriOutput: null, jobCriteria: NO_CRITERIA });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (down) throw new TypeError("Failed to fetch");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    let out = snap();
    if (url.endsWith("/turn")) {
      const p: string = body.prompt;
      if (/draft/i.test(p)) { draft = { id: "d1", to: ["a@example.com"], cc: [], subject: "Leave", body: "Leave tomorrow.", status: "draft", revisionCount: 0 }; out = snap("Draft ready."); }
      else if (/friday/i.test(p) && draft) { draft = { ...draft, body: "Leave on Friday.", revisionCount: draft.revisionCount + 1 }; out = snap("Updated: moved to Friday."); }
      else if (/delete/i.test(p)) { pending = { id: "p1", kind: "delete_task", title: "Dentist" }; out = snap('Delete the task "Dentist"? Say confirm or cancel.'); }
      else if (/^(no|cancel)/i.test(p) && pending) { pending = null; out = snap("Okay, I won't delete it."); }
    }
    return new Response(JSON.stringify(out), { status: 200 });
  });
  return { fetchMock, drop: () => { down = true; }, restore: () => { down = false; } };
}

const badge = () => screen.getByTestId("phase-badge");

describe("multi-turn conversation in the browser", () => {
  it("draft, revise, a mid-flow delete prompt and its cancellation: the screen follows the server each time", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="s1" speakReplies={false} />);
    const say = (t: string) => user.type(screen.getByPlaceholderText(/type or tap/i), `${t}{enter}`);

    await say("draft an email to a@example.com");
    await waitFor(() => expect(screen.getAllByText("Leave tomorrow.")[0]).toBeInTheDocument());
    await say("make it friday");
    await waitFor(() => expect(screen.getAllByText("Leave on Friday.")[0]).toBeInTheDocument());

    await say("delete the dentist task");
    await waitFor(() => expect(screen.getAllByText(/Say confirm or cancel/).length).toBeGreaterThan(0));
    expect(badge()).not.toHaveTextContent("Drafting");

    await say("no");
    await waitFor(() => expect(badge()).toHaveTextContent("Drafting"));
    expect(screen.getAllByText("Leave on Friday.")[0]).toBeInTheDocument(); // the draft survived the cancelled action
  });

  it("a dropped connection shows a plain message, re-enables input, and the next turn works", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="s1" speakReplies={false} />);
    const box = () => screen.getByPlaceholderText(/type or tap/i);

    s.drop();
    await user.type(box(), "draft an email{enter}");
    await waitFor(() => expect(screen.getAllByText(/can.t reach the server/i).length).toBeGreaterThan(0));
    expect(badge()).toHaveTextContent("Ready");
    await waitFor(() => expect(box()).not.toBeDisabled());

    s.restore();
    await user.type(box(), "draft an email{enter}");
    await waitFor(() => expect(badge()).toHaveTextContent("Drafting"));
  });
});
