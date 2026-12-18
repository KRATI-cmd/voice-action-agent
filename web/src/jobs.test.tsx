import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import type { JobListing, SessionState } from "./types";

const criteria = { keywords: "react developer", location: "Pune", experienceYears: 3, minSalaryLakhs: 10, postedWithinDays: null, hideApplied: true };
const job = (id: string, extra: Partial<JobListing> = {}): JobListing => ({
  id, site: "naukri", title: `Role ${id}`, company: `Co ${id}`, location: "Pune", experience: "3-5 Yrs", salary: "12-18 Lacs PA",
  url: `https://www.naukri.com/job-${id}`, applyType: "unknown", ...extra,
});
const base: SessionState = { success: true, sessionId: "j1", phase: "idle", activeDraft: null, pendingAction: null, spokenResponse: "", naukriOutput: null, jobCriteria: criteria };
const withJobs = (jobs: JobListing[], extra = {}): SessionState => ({
  ...base, spokenResponse: `Found ${jobs.length} jobs.`,
  naukriOutput: { site: "naukri", criteria, searchedAt: "now", jobs, filteredBySalary: 2, filteredByExperience: 3, ...extra },
});

type Handler = (url: string, init?: RequestInit) => unknown;
function server(handler: Handler) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const out = handler(url, init);
    return new Response(JSON.stringify(out ?? base), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}
const status = (loggedIn: boolean, canConnectHere = true) => ({ success: true, naukri: { loggedIn, loginInProgress: false }, canConnectHere });

describe("Jobs panel", () => {
  it("shows the saved criteria and the search results", async () => {
    server((url) => (url.includes("/jobs/status") ? status(true) : url.endsWith("/jobs/search") ? withJobs([job("1"), job("2", { applyType: "direct", checked: true })], { checking: true, signedIn: true }) : base));
    const user = userEvent.setup();
    render(<App sessionId="j1" speakReplies={false} />);
    await screen.findByDisplayValue("react developer");
    expect(screen.getByDisplayValue("Pune")).toBeInTheDocument();
    expect(screen.getByDisplayValue("3")).toBeInTheDocument();
    expect(screen.getByDisplayValue("10")).toBeInTheDocument();
    expect(await screen.findByText("Connected")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /save & search/i }));
    const list = await screen.findByLabelText("Job results");
    expect(within(list).getByText("Role 1")).toBeInTheDocument();
    expect(within(list).getByText("Direct apply on Naukri")).toBeInTheDocument(); // job 2
    expect(within(list).getByText("Checking…")).toBeInTheDocument(); // job 1, still being checked
    expect(list).toHaveTextContent(/Checking each job on Naukri/);
    expect(list).toHaveTextContent(/hidden: 3 outside your experience, 2 below your salary floor/);
    expect(list).toHaveTextContent(/nothing is applied until you confirm/i);
    expect(within(list).getAllByRole("link", { name: /open/i })[0]).toHaveAttribute("href", "https://www.naukri.com/job-1");
    expect(within(list).getAllByRole("link", { name: /open/i })[0]).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("saving the criteria sends exactly what is in the form, numbers as numbers", async () => {
    let saved: unknown;
    server((url, init) => {
      if (url.includes("/jobs/status")) return status(true);
      if (url.endsWith("/jobs/criteria")) { saved = JSON.parse(String(init!.body)); return { success: true, criteria: saved }; }
      return base;
    });
    const user = userEvent.setup();
    render(<App sessionId="j1" speakReplies={false} />);
    const kw = await screen.findByDisplayValue("react developer");
    await user.clear(kw);
    await user.type(kw, "data engineer");
    const sal = screen.getByDisplayValue("10");
    await user.clear(sal);
    await user.click(screen.getByRole("button", { name: "Save criteria" }));
    await waitFor(() => expect(saved).toEqual({ keywords: "data engineer", location: "Pune", experienceYears: 3, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true }));
  });

  it("the form follows criteria changed by voice", async () => {
    let calls = 0;
    server((url) => {
      if (url.includes("/jobs/status")) return status(true);
      if (url.endsWith("/turn")) return { ...base, jobCriteria: { ...criteria, minSalaryLakhs: 25 }, spokenResponse: "Saved." };
      calls++;
      return base;
    });
    const user = userEvent.setup();
    render(<App sessionId="j1" speakReplies={false} />);
    await screen.findByDisplayValue("10");
    await user.type(screen.getByPlaceholderText(/type or tap/i), "minimum salary 25 lakhs{enter}");
    expect(await screen.findByDisplayValue("25")).toBeInTheDocument();
    expect(calls).toBeGreaterThan(0);
  });

  it("offers Connect on the PC, and explains what to do from a phone", async () => {
    server((url) => (url.includes("/jobs/status") ? status(false, true) : url.includes("/jobs/naukri/login") ? { success: true, message: "A Chrome window is opening on the PC." } : base));
    const user = userEvent.setup();
    const { unmount } = render(<App sessionId="j1" speakReplies={false} />);
    await user.click(await screen.findByRole("button", { name: /connect naukri/i }));
    expect(await screen.findByText(/Chrome window is opening/)).toBeInTheDocument();
    unmount();

    server((url) => (url.includes("/jobs/status") ? status(false, false) : base));
    render(<App sessionId="j1" speakReplies={false} />);
    expect(await screen.findByText(/open this page on the PC/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /connect naukri/i })).toBeNull();
  });

  it("shows the server's message when a search is blocked, and keeps the old list", async () => {
    server((url) => (url.includes("/jobs/status") ? status(true) : url.endsWith("/jobs/search") ? { ...withJobs([job("1")]), success: false, spokenResponse: "Naukri is showing a verification check." } : base));
    const user = userEvent.setup();
    render(<App sessionId="j1" speakReplies={false} />);
    await user.click(await screen.findByRole("button", { name: /save & search/i }));
    expect((await screen.findAllByText(/verification check/)).length).toBeGreaterThan(0);
  });

  it("sends 'last 24 hours' and the applied toggle, and badges applied jobs", async () => {
    let saved: any;
    server((url, init) => {
      if (url.includes("/jobs/status")) return status(true);
      if (url.endsWith("/jobs/criteria")) { saved = JSON.parse(String(init!.body)); return { success: true, criteria: saved }; }
      return withJobs([job("1", { alreadyApplied: true, postedAt: "Few Hours Ago" })], { filteredByAge: 4, filteredApplied: 2 });
    });
    const user = userEvent.setup();
    render(<App sessionId="j1" speakReplies={false} />);
    await user.selectOptions(await screen.findByRole("combobox", { name: /posted/i }), "1");
    await user.click(screen.getByRole("checkbox", { name: /hide jobs i've already applied/i }));
    await user.click(screen.getByRole("button", { name: "Save criteria" }));
    await waitFor(() => expect(saved).toMatchObject({ postedWithinDays: 1, hideApplied: false }));
    const list = await screen.findByLabelText("Job results");
    expect(within(list).getByText("Applied ✓")).toBeInTheDocument();
    expect(list).toHaveTextContent(/4 posted too long ago/);
    expect(list).toHaveTextContent(/2 already applied/);
    expect(list).toHaveTextContent(/Few Hours Ago/);
  });


  it("has no manual Check buttons at all", async () => {
    server((url) => (url.includes("/jobs/status") ? status(true) : withJobs([job("1"), job("2")], { signedIn: true })));
    render(<App sessionId="j1" speakReplies={false} />);
    await screen.findByLabelText("Job results");
    expect(screen.queryByRole("button", { name: /check/i })).toBeNull();
  });

  it("refreshes by itself while the server is checking, and shows the final statuses", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    server((url) => {
      if (url.includes("/jobs/status")) return status(true);
      if (url.endsWith("/jobs/search")) return withJobs([job("1"), job("2")], { checking: true, signedIn: true });
      polls++;
      return polls < 2
        ? withJobs([job("1"), job("2")], { checking: true, signedIn: true })
        : withJobs([job("1", { applyType: "direct", checked: true }), job("2", { applyType: "company_site", checked: true })], { checking: false, signedIn: true, filteredApplied: 3 });
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<App sessionId="j1" speakReplies={false} />);
    await user.click(await screen.findByRole("button", { name: /save & search/i }));
    const list = await screen.findByLabelText("Job results");
    expect(within(list).getAllByText("Checking…")).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(4100);
    await vi.advanceTimersByTimeAsync(4100);
    await waitFor(() => expect(within(list).queryAllByText("Checking…")).toHaveLength(0));
    expect(within(list).getByText("Direct apply on Naukri")).toBeInTheDocument();
    expect(within(list).getByText("Applies on company site")).toBeInTheDocument();
    expect(within(list).getAllByText("Not applied yet")).toHaveLength(2);
    expect(list).toHaveTextContent(/3 already applied/);
    const after = polls;
    await vi.advanceTimersByTimeAsync(9000);
    expect(polls).toBe(after); // stopped polling once checking finished
    vi.useRealTimers();
  });

  it("asks you to connect Naukri when signed out, and shows why a check stopped", async () => {
    server((url) => (url.includes("/jobs/status") ? status(false) : withJobs([job("1", { checked: true })], { signedIn: false, checking: false, checkError: "Naukri is showing a verification check." })));
    render(<App sessionId="j1" speakReplies={false} />);
    const list = await screen.findByLabelText("Job results");
    expect(list).toHaveTextContent(/Connect Naukri \(button above\) so jobs you've already applied to can be hidden/);
    expect(list).toHaveTextContent(/verification check/);
    expect(within(list).getByText(/Applied status unknown \(not signed in\)/)).toBeInTheDocument();
  });

  it("Apply only opens a confirmation card: it never applies on its own", async () => {
    const asked: string[] = [];
    server((url, init) => {
      if (url.includes("/jobs/status")) return status(true);
      if (url.endsWith("/jobs/search")) return withJobs([job("2", { applyType: "direct", checked: true })], { signedIn: true });
      if (url.endsWith("/jobs/apply")) {
        asked.push(String(init?.body));
        return { ...base, phase: "awaiting_action_confirmation", pendingAction: { id: "p1", kind: "apply_job", title: "Role 2 at Acme" }, spokenResponse: "Apply to Role 2 at Acme on Naukri?" };
      }
      return base;
    });
    const user = userEvent.setup();
    render(<App sessionId="j2" speakReplies={false} />);
    await user.click(await screen.findByRole("button", { name: /save & search/i }));
    const list = await screen.findByLabelText("Job results");
    await user.click(within(list).getByRole("button", { name: "Apply" }));
    expect(await screen.findByRole("button", { name: "Confirm apply" })).toBeInTheDocument();
    expect(screen.getByText(/can't be undone/i)).toBeInTheDocument();
    expect(asked).toEqual([JSON.stringify({ jobId: "2" })]); // only the request to ASK was sent
  });
});
