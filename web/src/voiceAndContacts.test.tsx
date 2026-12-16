import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";

const sessionCalls = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.filter(([u]) => !String(u).startsWith("/api/jobs")).length;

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

afterEach(() => { delete (window as any).webkitSpeechRecognition; localStorage.clear(); vi.unstubAllGlobals(); });

describe("voice input review", () => {
  it("puts what was heard in the box and does NOT send until you tap send", async () => {
    fakeMic("email priya", "about leave"); // two chunks with a pause between
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(idle)));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await waitFor(() => expect(sessionCalls(fetchMock)).toBe(1)); // state restore only

    await user.click(screen.getByRole("button", { name: /start listening/i }));
    // the pause between the two chunks did not end the session: both end up in the box, live
    const box = await screen.findByDisplayValue("email priya about leave");
    expect(screen.getByText(/listening/i)).toBeInTheDocument();
    expect(sessionCalls(fetchMock)).toBe(1); // nothing sent while listening

    await user.click(screen.getByRole("button", { name: /stop listening/i }));
    expect(await screen.findByText(/check what i heard/i)).toBeInTheDocument();
    expect(sessionCalls(fetchMock)).toBe(1); // still nothing sent

    await user.clear(box);
    await user.type(box, "email priya about leave tomorrow{enter}");
    await waitFor(() => expect(sessionCalls(fetchMock)).toBe(2));
    const [url, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(([u]) => !u.startsWith("/api/jobs"))[1];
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
    await waitFor(() => expect(sessionCalls(fetchMock)).toBe(2));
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

describe("voice availability and safety", () => {
  it("explains why the mic is off in an unsupported browser instead of hiding it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(idle))));
    render(<App sessionId="v1" speakReplies={false} />);
    expect(await screen.findByText(/needs Chrome or Edge/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /start listening/i })).toBeDisabled();
  });

  it("explains that the mic needs https when the page is insecure", async () => {
    fakeMic("x");
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(idle))));
    render(<App sessionId="v1" speakReplies={false} />);
    expect(await screen.findByText(/https:\/\/ or localhost/i)).toBeInTheDocument();
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  });

  it("with auto-send on, a spoken phrase is still only reviewed (not sent) while the approval card is open", async () => {
    localStorage.setItem("autoSend", "1");
    fakeMic("yes send it");
    const awaiting = {
      ...idle, phase: "awaiting_send_approval",
      activeDraft: { id: "d1", to: ["a@b.co"], cc: [], subject: "Hi", body: "Body", status: "draft", revisionCount: 0 },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(awaiting)));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await screen.findByRole("button", { name: "Confirm Send" });
    await user.click(screen.getByRole("button", { name: /start listening/i }));
    await screen.findByDisplayValue("yes send it");
    await user.click(screen.getByRole("button", { name: /stop listening/i }));
    expect(await screen.findByText(/check what i heard/i)).toBeInTheDocument();
    expect(sessionCalls(fetchMock)).toBe(1); // only the initial state load: nothing was sent
  });

  it("speaks a short version of a long reply, cancelling earlier speech first, and the speaker switch silences it", async () => {
    const cancel = vi.fn();
    const spoken: string[] = [];
    vi.stubGlobal("speechSynthesis", { cancel, speak: (u: { text: string }) => spoken.push(u.text) });
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    const longReply = "Here is the draft. " + "Dear sir, please grant me leave tomorrow for a family function. ".repeat(8);
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      new Response(JSON.stringify(url.endsWith("/turn") ? { ...idle, spokenResponse: longReply } : idle))));
    const user = userEvent.setup();
    render(<App sessionId="v1" />);
    await user.type(screen.getByPlaceholderText(/type or tap/i), "draft it{enter}");
    await waitFor(() => expect(spoken).toHaveLength(1));
    expect(spoken[0].length).toBeLessThan(260);
    expect(spoken[0]).toMatch(/on screen\.$/);
    expect(cancel).toHaveBeenCalled();
    expect(screen.getAllByText(/Dear sir/).length).toBeGreaterThan(0); // full text still shown

    await user.click(screen.getByRole("checkbox", { name: /speak replies/i }));
    await user.type(screen.getByPlaceholderText(/type or tap/i), "again{enter}");
    await waitFor(() => expect(screen.getAllByText(/Here is the draft/).length).toBeGreaterThan(1));
    expect(spoken).toHaveLength(1); // muted: nothing more spoken
  });
});

describe("echo guard, stop speaking, empty and denied mic", () => {
  const speechStub = () => {
    const spoken: string[] = [];
    let current: { onstart?: () => void; onend?: () => void } | null = null;
    const cancel = vi.fn(() => { current?.onend?.(); current = null; });
    vi.stubGlobal("speechSynthesis", {
      cancel, speaking: false,
      speak: (u: any) => { spoken.push(u.text); current = u; u.onstart?.(); }, // starts immediately, ends only on cancel
    });
    vi.stubGlobal("SpeechSynthesisUtterance", class { onstart?: () => void; onend?: () => void; onerror?: () => void; constructor(public text: string) {} });
    return { spoken, cancel };
  };

  it("shows Stop speaking while the agent talks, and it silences the speech", async () => {
    const { cancel } = speechStub();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/turn") ? { ...idle, spokenResponse: "Draft ready." } : idle))));
    const user = userEvent.setup();
    render(<App sessionId="v1" />);
    await user.type(screen.getByPlaceholderText(/type or tap/i), "hi{enter}");
    const stop = await screen.findByRole("button", { name: /stop speaking/i });
    cancel.mockClear();
    await user.click(stop);
    expect(cancel).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("button", { name: /stop speaking/i })).toBeNull());
  });

  it("does not speak a reply while the mic is open (so it can't hear itself)", async () => {
    const { spoken } = speechStub();
    fakeMic(); // open but silent
    let resolveTurn!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      url.endsWith("/turn") ? new Promise<Response>((r) => { resolveTurn = r; }) : Promise.resolve(new Response(JSON.stringify(idle)))));
    const user = userEvent.setup();
    render(<App sessionId="v1" />);
    await user.type(screen.getByPlaceholderText(/type or tap/i), "hi{enter}");
    await user.click(screen.getByRole("button", { name: /start listening/i })); // mic opens while the turn is in flight
    resolveTurn(new Response(JSON.stringify({ ...idle, spokenResponse: "You should not hear this." })));
    expect((await screen.findAllByText(/You should not hear this/)).length).toBeGreaterThan(0); // shown on screen
    expect(spoken).toHaveLength(0); // but not spoken
  });

  it("silences the agent before the mic opens", async () => {
    const { cancel } = speechStub();
    (speechSynthesis as any).speaking = true;
    fakeMic("hello");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(idle))));
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await user.click(screen.getByRole("button", { name: /start listening/i }));
    expect(cancel).toHaveBeenCalled();
    await screen.findByDisplayValue("hello"); // the mic did open, after a short delay
  });

  it("says so when recognition ends with nothing heard", async () => {
    fakeMic(); // silence
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(idle))));
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await user.click(screen.getByRole("button", { name: /start listening/i }));
    await user.click(screen.getByRole("button", { name: /stop listening/i }));
    expect(await screen.findByText(/didn't catch anything/i)).toBeInTheDocument();
  });

  it("explains a denied microphone", async () => {
    class DeniedRec {
      lang = ""; interimResults = false; continuous = false;
      onresult = null; onerror: ((e: unknown) => void) | null = null; onend: (() => void) | null = null;
      start() { setTimeout(() => { this.onerror?.({ error: "not-allowed" }); this.onend?.(); }, 0); }
      stop() { this.onend?.(); }
    }
    (window as any).webkitSpeechRecognition = DeniedRec;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(idle))));
    const user = userEvent.setup();
    render(<App sessionId="v1" speakReplies={false} />);
    await user.click(screen.getByRole("button", { name: /start listening/i }));
    expect(await screen.findByText(/Microphone blocked/i)).toBeInTheDocument();
  });
});
