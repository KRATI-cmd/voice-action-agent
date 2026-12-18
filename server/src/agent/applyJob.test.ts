import { beforeEach, describe, expect, it, vi } from "vitest";

const generateContent = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class { models = { generateContent }; },
  Type: { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY" },
}));
vi.mock("../services/gmailService.js", () => ({ syncGmailDraft: vi.fn(async () => "g"), GmailNotConfiguredError: class extends Error {} }));
vi.mock("../services/tasksService.js", () => ({ googleTasksApi: {} }));

import { handleTurn, handleConfirm, sessionState, type ManagerDeps } from "./sessionManager";
import { prepareApply, executeApply } from "./jobActions";
import { sessionStore } from "./sessionStore";
import type { JobListing, JobSite } from "../jobs/types";

const job = (id: string, over: Partial<JobListing> = {}): JobListing => ({
  id, site: "naukri", title: "React Developer", company: "Acme", location: "Pune", experience: "3-5 Yrs", salary: "Not disclosed",
  url: `https://www.naukri.com/job-listings-${id}`, applyType: "direct", checked: true, ...over,
});
let n = 0;
const sid = () => `apply-${Date.now()}-${n++}`;
const seed = (id: string, jobs: JobListing[]) =>
  sessionStore.setJobSearch(id, { site: "naukri", searchedAt: "2026-12-18T00:00:00Z", filteredBySalary: 0, jobs,
    criteria: { keywords: "react", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true } });

function fakeSite(loggedIn = true, result: { applied: boolean; message: string } | Error = { applied: true, message: "Applied to React Developer at Acme on Naukri." }) {
  const apply = vi.fn(async () => { if (result instanceof Error) throw result; return result; });
  return { site: { id: "naukri", label: "Naukri", status: async () => ({ loggedIn, loginInProgress: false }), login: async () => {}, search: async () => [], details: async () => ({ applyType: "direct" }), apply } as unknown as JobSite, apply };
}
const deps = (site: JobSite): ManagerDeps => ({
  sender: { send: vi.fn() } as never,
  tasksApi: {} as never,
  jobApplier: (s, p) => executeApply(s, p, site),
});
const say = (mock: unknown) => generateContent.mockResolvedValueOnce(mock);
const call = (name: string, args: unknown) => ({ text: "", functionCalls: [{ name, args }] });

beforeEach(() => { generateContent.mockReset(); delete process.env.RAILWAY_ENVIRONMENT; });

describe("applying to a Naukri job needs an explicit confirmation", () => {
  it("asking only prepares: nothing is applied and the card is bound to that job", async () => {
    const id = sid(); const { site, apply } = fakeSite(); seed(id, [job("j1"), job("j2", { company: "Globex" })]);
    const r = await prepareApply(id, "the Globex one", site);
    expect(r).toMatchObject({ ok: true, pending: { kind: "apply_job", jobId: "j2", title: "React Developer at Globex" } });
    expect(apply).not.toHaveBeenCalled();
  });

  it("refuses jobs it can't or shouldn't apply to, each with a reason", async () => {
    const id = sid(); const { site } = fakeSite();
    seed(id, [job("a", { alreadyApplied: true }), job("b", { applyType: "company_site" }), job("c", { site: "adzuna" as never })]);
    expect(await prepareApply(id, "a", site)).toMatchObject({ ok: false, message: expect.stringMatching(/already applied/) });
    expect(await prepareApply(id, "b", site)).toMatchObject({ ok: false, message: expect.stringMatching(/company's own website/) });
    expect(await prepareApply(id, "c", site)).toMatchObject({ ok: false, message: expect.stringMatching(/only to Naukri/) });
    expect(sessionStore.getPendingAction(id)).toBeNull();
  });

  it("needs a signed-in Naukri, and a search first", async () => {
    const id = sid();
    expect(await prepareApply(id, "first", fakeSite().site)).toMatchObject({ ok: false, message: expect.stringMatching(/Search for jobs first/) });
    seed(id, [job("j1")]);
    expect(await prepareApply(id, "first", fakeSite(false).site)).toMatchObject({ ok: false, message: expect.stringMatching(/Connect Naukri/) });
  });

  it("is refused on the hosted copy, which has no Chrome", async () => {
    process.env.RAILWAY_ENVIRONMENT = "production";
    const id = sid(); seed(id, [job("j1")]);
    expect(await prepareApply(id, "first", fakeSite().site)).toMatchObject({ ok: false, message: expect.stringMatching(/online copy/) });
  });

  it("a spoken bare 'yes' or 'confirm' does NOT apply; 'yes, apply' does, exactly once", async () => {
    const id = sid(); const { site, apply } = fakeSite(); seed(id, [job("j1")]);
    const d = deps(site);
    await prepareApply(id, "first", site); // what the apply_to_job tool does
    const ask = { body: sessionState(id) };
    expect(sessionStore.getPendingAction(id)).toMatchObject({ kind: "apply_job" });
    expect(ask.body.phase).toBe("awaiting_action_confirmation");

    const yes = await handleTurn(id, "yes", d);
    const confirm = await handleTurn(id, "confirm", d);
    expect(apply).not.toHaveBeenCalled();
    expect(yes.body.spokenResponse).toMatch(/yes, apply/);
    expect(confirm.body.phase).toBe("awaiting_action_confirmation");

    const done = await handleTurn(id, "yes, apply", d);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(done.body.phase).toBe("idle");
    expect(done.body.spokenResponse).toMatch(/Applied to/);
    expect(sessionStore.getJobSearch(id)!.jobs[0].alreadyApplied).toBe(true);

    await handleTurn(id, "yes, apply", d).catch(() => {}); // nothing pending now
    generateContent.mockResolvedValue({ text: "ok", functionCalls: [] });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("the apply_to_job tool never applies and, with no connected Naukri, says what to do", async () => {
    const id = sid(); seed(id, [job("j1")]);
    say(call("apply_to_job", { job: "first" }));
    const r = await handleTurn(id, "apply to the first one", { sender: { send: vi.fn() } as never, tasksApi: {} as never });
    expect(r.body.phase).toBe("idle");
    expect(r.body.spokenResponse).toMatch(/Connect Naukri/);
  });

  it("cancel applies to nothing and clears the card", async () => {
    const id = sid(); const { site, apply } = fakeSite(); seed(id, [job("j1")]);
    await prepareApply(id, "first", site);
    const r = await handleTurn(id, "no, cancel", deps(site));
    expect(r.body.spokenResponse).toMatch(/won't apply/);
    expect(r.body.phase).toBe("idle");
    expect(apply).not.toHaveBeenCalled();
  });

  it("the button path needs the real pending id; a stale one is refused", async () => {
    const id = sid(); const { site, apply } = fakeSite(); seed(id, [job("j1")]);
    await prepareApply(id, "first", site);
    const stale = await handleConfirm(id, { decision: "approve", target: "action", actionId: "old-id" }, deps(site));
    expect(stale.status).toBe(409);
    expect(apply).not.toHaveBeenCalled();
    const real = sessionStore.getPendingAction(id)!;
    const ok = await handleConfirm(id, { decision: "approve", target: "action", actionId: real.id }, deps(site));
    expect(ok.status).toBe(200);
    expect(apply).toHaveBeenCalledTimes(1);
    const again = await handleConfirm(id, { decision: "approve", target: "action", actionId: real.id }, deps(site));
    expect(again.status).toBe(404);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("Naukri asking questions: reported as not applied, listing unchanged", async () => {
    const id = sid(); const { site } = fakeSite(true, { applied: false, message: "Naukri is asking extra questions for this job, so I stopped without submitting." }); seed(id, [job("j1")]);
    await prepareApply(id, "first", site);
    const r = await handleTurn(id, "yes, apply", deps(site));
    expect(r.body.success).toBe(false);
    expect(r.body.spokenResponse).toMatch(/extra questions/);
    expect(sessionStore.getJobSearch(id)!.jobs[0].alreadyApplied).toBeUndefined();
  });

  it("a crash mid-apply is NOT retried automatically: the card is gone, and the user is told to check Naukri", async () => {
    const id = sid(); const { site, apply } = fakeSite(true, new Error("browser died")); seed(id, [job("j1")]);
    await prepareApply(id, "first", site);
    const r = await handleTurn(id, "yes, apply", deps(site));
    expect(r.status).toBe(502);
    expect(r.body.spokenResponse).toMatch(/Check your Applied list/);
    expect(sessionStore.getPendingAction(id)).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("an expired confirmation does not apply", async () => {
    const id = sid(); const { site, apply } = fakeSite(); seed(id, [job("j1")]);
    await prepareApply(id, "first", site);
    const p = sessionStore.getPendingAction(id)!;
    sessionStore.setPendingAction(id, { ...p, createdAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    const r = await handleTurn(id, "yes, apply", deps(site));
    expect(r.status).toBe(410);
    expect(apply).not.toHaveBeenCalled();
  });
});
