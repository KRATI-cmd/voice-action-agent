import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchJobs } from "./jobService";
import { criteriaStore } from "./criteriaStore";
import { createJobsSpecialist } from "../agent/specialists/jobs";
import { specialists } from "../agent/specialists/index";
import { mergeChecked, runCheckAll, runCheckApply, runJobSearch } from "../agent/jobActions";
import { sessionStore } from "../agent/sessionStore";
import { sessionState } from "../agent/sessionManager";
import { JobSiteError, type JobListing, type JobSite } from "./types";

const listing = (id: string, salary: string, extra: Partial<JobListing> = {}): JobListing => ({
  id, site: "naukri", title: `Role ${id}`, company: `Co ${id}`, location: "Pune", experience: "3-5 Yrs", salary,
  url: `https://www.naukri.com/job-${id}`, applyType: "unknown", ...extra,
});

function fakeSite(jobs: JobListing[], opts: { loggedIn?: boolean } = {}) {
  const site = {
    id: "naukri" as const, label: "Naukri",
    detailsMany: vi.fn(async (ls: JobListing[]) => ls.map((_, i) => ({ applyType: (i % 2 ? "company_site" : "direct") as "direct" | "company_site", alreadyApplied: i === 0 ? true : undefined }))),
    status: vi.fn(async () => ({ loggedIn: opts.loggedIn ?? true, loginInProgress: false })),
    login: vi.fn(async () => {}),
    search: vi.fn(async () => jobs),
    details: vi.fn(async () => ({ applyType: "direct" as const, description: "Great role" })),
    apply: vi.fn(async () => ({ applied: true, message: "applied" })),
  };
  return site satisfies JobSite;
}

let n = 0;
const sid = () => `job-${Date.now()}-${n++}`;
beforeEach(() => { criteriaStore.clear(); criteriaStore.update({ keywords: "react developer", location: "Pune", experienceYears: 3, minSalaryLakhs: 10 }); });

describe("searchJobs", () => {
  it("applies the salary floor, keeps undisclosed, dedupes, and reports what was hidden", async () => {
    const site = fakeSite([listing("1", "4-6 Lacs PA"), listing("2", "12-18 Lacs PA"), listing("3", "Not disclosed"), listing("2", "12-18 Lacs PA")]);
    const r = await searchJobs(site, criteriaStore.get());
    expect(r.jobs.map((j) => j.id)).toEqual(["2", "3"]);
    expect(r.filteredBySalary).toBe(1);
    expect(site.search).toHaveBeenCalledWith(expect.objectContaining({ keywords: "react developer" }), 25);
  });

  it("needs keywords", async () => {
    criteriaStore.clear();
    await expect(searchJobs(fakeSite([]), criteriaStore.get())).rejects.toMatchObject({ name: "JobSiteError" });
  });

  it("notes when not signed in", async () => {
    const r = await searchJobs(fakeSite([listing("1", "10 LPA")], { loggedIn: false }), criteriaStore.get());
    expect(r.note).toMatch(/not signed in/i);
  });
});

describe("experience filter", () => {
  it("hides jobs outside your experience (criteria: 3 yrs) and reports how many", async () => {
    const site = fakeSite([
      listing("a", "12 LPA", { experience: "2-5 Yrs" }),
      listing("b", "12 LPA", { experience: "5-10 Yrs" }),
      listing("c", "12 LPA", { experience: "8-12 Yrs" }),
      listing("d", "12 LPA", { experience: "" }),
      listing("e", "4-6 Lacs PA", { experience: "3-6 Yrs" }), // right level, below salary floor
    ]);
    const r = await searchJobs(site, criteriaStore.get());
    expect(r.jobs.map((j) => j.id)).toEqual(["a", "d"]);
    expect(r.filteredByExperience).toBe(2);
    expect(r.filteredBySalary).toBe(1);
  });
});

describe("posted-within and already-applied filters", () => {
  it("hides old posts and jobs already applied to, counting each once", async () => {
    criteriaStore.update({ postedWithinDays: 1 });
    const site = fakeSite([
      listing("new", "12 LPA", { postedAt: "Few Hours Ago" }),
      listing("yday", "12 LPA", { postedAt: "1 Day Ago" }),
      listing("old", "12 LPA", { postedAt: "5 Days Ago" }),
      listing("done", "12 LPA", { postedAt: "Today", alreadyApplied: true }),
      listing("nodate", "12 LPA"),
    ]);
    const r = await searchJobs(site, criteriaStore.get());
    expect(r.jobs.map((x) => x.id)).toEqual(["new", "yday", "nodate"]);
    expect(r.filteredByAge).toBe(1);
    expect(r.filteredApplied).toBe(1);
  });

  it("with hideApplied off, applied jobs stay in the list (marked)", async () => {
    criteriaStore.update({ hideApplied: false });
    const r = await searchJobs(fakeSite([listing("done", "12 LPA", { alreadyApplied: true })]), criteriaStore.get());
    expect(r.jobs[0]).toMatchObject({ id: "done", alreadyApplied: true });
    expect(r.filteredApplied).toBe(0);
  });

  it("Check picks up 'already applied' from the job page", async () => {
    const s = sid();
    const site = fakeSite([listing("1", "12 LPA")]);
    site.details.mockResolvedValueOnce({ applyType: "unknown", alreadyApplied: true } as never);
    await runJobSearch(s, "naukri", site);
    expect((await runCheckApply(s, "1", site))?.alreadyApplied).toBe(true);
  });

  it("the not-signed-in note says applied jobs can't be detected", async () => {
    const r = await searchJobs(fakeSite([listing("1", "12 LPA")], { loggedIn: false }), criteriaStore.get());
    expect(r.note).toMatch(/already applied to can't be detected/);
  });
});

describe("Check all", () => {
  it("checks at most 5 unchecked jobs in ONE browser session, and reports what is left", async () => {
    criteriaStore.update({ hideApplied: false }); // keep applied jobs in the list so the batches can be inspected
    const s = sid();
    const site = fakeSite(Array.from({ length: 7 }, (_, i) => listing(String(i + 1), "12 LPA")));
    await runJobSearch(s, "naukri", site);
    const first = await runCheckAll(s, site);
    expect(first).toEqual({ checked: 5, remaining: 2 });
    expect(site.detailsMany).toHaveBeenCalledTimes(1); // one window, not five
    expect(site.detailsMany.mock.calls[0][0]).toHaveLength(5);
    const jobs = sessionStore.getJobSearch(s)!.jobs;
    expect(jobs[0]).toMatchObject({ applyType: "direct", alreadyApplied: true });
    expect(jobs[1].applyType).toBe("company_site");

    expect(await runCheckAll(s, site)).toEqual({ checked: 2, remaining: 0 });
    expect(await runCheckAll(s, site)).toEqual({ checked: 0, remaining: 0 }); // nothing left: no browser opened
    expect(site.detailsMany).toHaveBeenCalledTimes(2);
    expect(site.apply).not.toHaveBeenCalled();
  });

  it("records whether the search ran signed in", async () => {
    const r = await searchJobs(fakeSite([listing("1", "12 LPA")], { loggedIn: false }), criteriaStore.get());
    expect(r.signedIn).toBe(false);
  });
});

describe("automatic background check (no manual Check)", () => {
  const settle = async (s: string) => { for (let i = 0; i < 100 && sessionStore.getJobSearch(s)?.checking; i++) await new Promise((r) => setTimeout(r, 10)); };

  it("checks every job after the search and drops the ones already applied to", async () => {
    const s = sid();
    const site = fakeSite(Array.from({ length: 7 }, (_, i) => listing(String(i + 1), "12 LPA")));
    // detailsMany marks the first job of each batch as applied
    const { result } = await runJobSearch(s, "naukri", site, { autoCheck: true });
    expect(result.checking).toBe(true); // the search itself returns straight away
    expect(result.jobs).toHaveLength(7);
    await settle(s);
    const done = sessionStore.getJobSearch(s)!;
    expect(done.checking).toBe(false);
    expect(done.jobs.every((j) => j.checked)).toBe(true);
    expect(site.detailsMany).toHaveBeenCalledTimes(2); // 5 + 2, one window per batch
    expect(done.jobs.some((j) => j.alreadyApplied)).toBe(false); // applied ones were removed
    expect(done.jobs).toHaveLength(5); // 7 minus the first job of each batch
    expect(done.filteredApplied).toBe(2);
    expect(site.apply).not.toHaveBeenCalled();
  });

  it("with hideApplied off, applied jobs stay and are marked", async () => {
    criteriaStore.update({ hideApplied: false });
    const s = sid();
    const site = fakeSite([listing("1", "12 LPA"), listing("2", "12 LPA")]);
    await runJobSearch(s, "naukri", site, { autoCheck: true });
    await settle(s);
    const jobs = sessionStore.getJobSearch(s)!.jobs;
    expect(jobs).toHaveLength(2);
    expect(jobs[0].alreadyApplied).toBe(true);
  });

  it("a site problem mid-check stops it, keeps the list, and says why", async () => {
    const s = sid();
    const site = fakeSite([listing("1", "12 LPA")]);
    site.detailsMany.mockRejectedValueOnce(new JobSiteError("Naukri is showing a verification check.", "blocked"));
    await runJobSearch(s, "naukri", site, { autoCheck: true });
    await settle(s);
    const done = sessionStore.getJobSearch(s)!;
    expect(done.checking).toBe(false);
    expect(done.checkError).toMatch(/verification check/);
    expect(done.jobs).toHaveLength(1);
  });

  it("a newer search is never overwritten by an older check finishing late", async () => {
    const s = sid();
    let release!: () => void;
    const slow = fakeSite([listing("old", "12 LPA")]);
    slow.detailsMany.mockImplementationOnce(() => new Promise((res) => { release = () => res([{ applyType: "direct" as const, alreadyApplied: true }]); }));
    await runJobSearch(s, "naukri", slow, { autoCheck: true });
    await new Promise((r) => setTimeout(r, 5));
    const fresh = fakeSite([listing("new", "12 LPA")]);
    await new Promise((r) => setTimeout(r, 5)); // a distinct searchedAt timestamp
    await runJobSearch(s, "naukri", fresh, { autoCheck: false });
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(sessionStore.getJobSearch(s)!.jobs.map((j) => j.id)).toEqual(["new"]);
  });

  it("a job whose page has no apply button is marked checked, not retried forever", () => {
    const base = { site: "naukri" as const, criteria: criteriaStore.get(), searchedAt: "t", filteredBySalary: 0 };
    const merged = mergeChecked({ ...base, jobs: [listing("1", "12 LPA")] }, [listing("1", "12 LPA", { applyType: "unknown", checked: true })]);
    expect(merged.jobs[0]).toMatchObject({ applyType: "unknown", checked: true });
  });

  it("the spoken summary says it is checking, and asks to connect Naukri when signed out", async () => {
    const r = await searchJobs(fakeSite([listing("1", "12 LPA")], { loggedIn: false }), criteriaStore.get());
    const { summarizeSearch } = await import("../agent/jobActions");
    const said = summarizeSearch({ ...r, checking: true });
    expect(said).toMatch(/checking each one in the background/);
    expect(said).toMatch(/Connect Naukri/);
  });
});

describe("read-only guarantee", () => {
  it("searching and checking apply type never call apply()", async () => {
    const site = fakeSite([listing("1", "12 LPA")]);
    const s = sid();
    await runJobSearch(s, "naukri", site);
    const checked = await runCheckApply(s, "1", site);
    expect(checked?.applyType).toBe("direct");
    expect(site.apply).not.toHaveBeenCalled();
  });

  it("the only apply tool the model has just asks for confirmation (see applyJob.test.ts)", () => {
    const names = specialists.flatMap((sp) => sp.declarations.map((d) => d.name));
    expect(names).toEqual(expect.arrayContaining(["set_job_criteria", "search_jobs"]));
    expect(names.filter((x) => /apply/i.test(x!))).toEqual(["apply_to_job"]);
  });
});

describe("session integration", () => {
  it("stores the search in the session and exposes it as naukriOutput with the criteria", async () => {
    const s = sid();
    await runJobSearch(s, "naukri", fakeSite([listing("1", "12 LPA")]));
    const state = sessionState(s);
    expect(state.naukriOutput?.jobs).toHaveLength(1);
    expect(state.jobCriteria).toMatchObject({ keywords: "react developer", minSalaryLakhs: 10 });
    expect(state.phase).toBe("idle"); // searching doesn't move the email/approval state machine
  });

  it("check-apply updates just that listing, and an unknown id is a no-op", async () => {
    const s = sid();
    const site = fakeSite([listing("1", "12 LPA"), listing("2", "12 LPA")]);
    await runJobSearch(s, "naukri", site);
    await runCheckApply(s, "2", site);
    const jobs = sessionStore.getJobSearch(s)!.jobs;
    expect(jobs.find((j) => j.id === "2")?.applyType).toBe("direct");
    expect(jobs.find((j) => j.id === "1")?.applyType).toBe("unknown");
    expect(await runCheckApply(s, "nope", site)).toBeNull();
  });
});

describe("jobs specialist (voice tools)", () => {
  const ctx = (s: string) => ({ sessionId: s, tasksApi: {} as never });

  it("set_job_criteria merges only what was said", async () => {
    const sp = createJobsSpecialist();
    const r: any = await sp.execute(ctx(sid()), "set_job_criteria", { minSalaryLakhs: 20 });
    expect(r.ok).toBe(true);
    expect(criteriaStore.get()).toMatchObject({ keywords: "react developer", location: "Pune", minSalaryLakhs: 20 });
  });

  it("set_job_criteria with nothing usable asks instead of saving", async () => {
    const sp = createJobsSpecialist();
    const r: any = await sp.execute(ctx(sid()), "set_job_criteria", { experienceYears: "lots" });
    expect(r.ok).toBe(false);
    expect(criteriaStore.get().experienceYears).toBe(3);
  });

  it("search_jobs returns a short summary that says nothing was applied", async () => {
    const sp = createJobsSpecialist(() => fakeSite([listing("1", "12 LPA"), listing("2", "15 LPA")]), { autoCheck: false });
    const r: any = await sp.execute(ctx(sid()), "search_jobs", {});
    expect(r).toMatchObject({ ok: true, jobCount: 2 });
    expect(r.message).toMatch(/Found 2 jobs/);
    expect(r.message).toMatch(/Nothing has been applied to/);
  });

  it("a site problem becomes a spoken answer, not a crash; other errors still surface", async () => {
    const blocked = fakeSite([]);
    blocked.search.mockRejectedValueOnce(new JobSiteError("Naukri is showing a verification check.", "blocked"));
    const r: any = await createJobsSpecialist(() => blocked, { autoCheck: false }).execute(ctx(sid()), "search_jobs", {});
    expect(r).toMatchObject({ ok: false, code: "blocked" });

    const broken = fakeSite([]);
    broken.search.mockRejectedValueOnce(new Error("boom"));
    await expect(createJobsSpecialist(() => broken, { autoCheck: false }).execute(ctx(sid()), "search_jobs", {})).rejects.toThrow("boom");
  });
});
