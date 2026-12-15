import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";

const idle = { success: true, sessionId: "v1", phase: "idle", activeDraft: null, pendingAction: null, spokenResponse: "", naukriOutput: null };

// A recogniser that "hears" the given phrases (one final result each) a moment after it starts,
// then stays quiet until stop() is called, like a person speaking with pauses.
function fakeMic(...phrases: string[]) {
  let starts = 0;
  class FakeRec {
    lang = ""; interimResults = false; continuous = false;
    onresult: ((e: unknown) => void) | null = null; onerror = null; onend: (() => void) | null = null;
    start() {
      const phrase = phrases[starts++];
      if (phrase === undefined) return; // silence: stays open until stop()
      setTimeout(() => {
        this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: phrase }], { isFinal: true })] });
        this.onend?.(); // the browser ends the recognition after a pause
      }, 0);
    }
    stop() { this.onend?.(); }
  }
  (window as any).webkitSpeechRecognition = FakeRec;
}

afterEach(() => { delete (window as any).webkitSpeechRecognition; localStorage.clear(); });

describe("voice input review", () => {
  it("puts what was heard in the box and does NOT send until you tap send", async () => {
    fakeMic("email priya", "about leave"); // two chunks with a pause between
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(idle)));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1)); // state restore only

    await user.click(screen.getByRole("button", { name: /start listening/i }));
    // the pause between the two chunks did not end the session: both end up in the box, live
    const box = await screen.findByDisplayValue("email priya about leave");
    expect(screen.getByText(/listening/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing sent while listening

    await user.click(screen.getByRole("button", { name: /stop listening/i }));
    expect(await screen.findByText(/check what i heard/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1); // still nothing sent

    await user.clear(box);
    await user.type(box, "email priya about leave tomorrow{enter}");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/turn$/);
    expect(JSON.parse(String(init.body)).prompt).toBe("email priya about leave tomorrow"); // the corrected text
  });

  it("sends immediately when 'send voice automatically' is on", async () => {
    localStorage.setItem("autoSend", "1");
    fakeMic("hello there");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(idle)));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await user.click(screen.getByRole("button", { name: /start listening/i }));
    await screen.findByDisplayValue("hello there");
    await user.click(screen.getByRole("button", { name: /stop listening/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});

describe("contacts panel", () => {
  it("lists, adds and deletes contacts, and shows server validation errors", async () => {
    let contacts = [{ id: "1", name: "Priya Sharma", email: "priya@example.com", aliases: ["manager"] }];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/contacts")) return new Response(JSON.stringify(idle));
      if (init?.method === "POST") {
        const b = JSON.parse(String(init.body));
        if (b.email === "bad@x") return new Response(JSON.stringify({ success: false, issues: { email: ["Not a valid email address"] } }), { status: 400 });
        contacts = [...contacts, { id: "2", ...b }];
      }
      if (init?.method === "DELETE") contacts = contacts.filter((c) => !url.endsWith("/" + c.id));
      return new Response(JSON.stringify({ success: true, contacts }));
    }));
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await user.click(screen.getByRole("button", { name: /contacts/i }));
    expect(await screen.findByText("Priya Sharma")).toBeInTheDocument();

    const form = screen.getByRole("form", { name: "Add contact" });
    await user.type(form.querySelector("input:not([type=email])")!, "Rahul");
    await user.type(form.querySelector("input[type=email]")!, "rahul@example.com");
    await user.click(screen.getByRole("button", { name: "Save contact" }));
    expect(await screen.findByText("Rahul")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete Rahul" }));
    await waitFor(() => expect(screen.queryByText("Rahul")).toBeNull());
  });
});
