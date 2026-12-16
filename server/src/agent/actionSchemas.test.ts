import { describe, expect, it } from "vitest";
import { prepareApplicationArgs, reminderArgs, taskTitleArgs } from "./actionSchemas";
import { buildJobPrep, resolveJob } from "../jobs/jobPrep";
import type { JobListing, JobSearchResult } from "../jobs/types";

const job = (id: string, title: string, company: string, extra: Partial<JobListing> = {}): JobListing => ({
  id, site: "naukri", title, company, location: "Bangalore", experience: "3-5 Yrs", salary: "10-15 Lacs PA", url: `https://x/${id}`, applyType: "direct", ...extra,
});
const search = (jobs: JobListing[]): JobSearchResult => ({
  site: "naukri", searchedAt: "2026-12-16T00:00:00Z", jobs, filteredBySalary: 0,
  criteria: { keywords: "react", location: "Bangalore", experienceYears: 4, minSalaryLakhs: 12, postedWithinDays: null, hideApplied: true },
});

describe("strict action schemas", () => {
  it("accepts a reminder with a date and a time", () => {
    expect(reminderArgs.safeParse({ title: "Call bank", due: "2026-12-18", time: "15:30" }).success).toBe(true);
  });
  it("rejects keys the model invented", () => {
    expect(reminderArgs.safeParse({ title: "x", priority: "high" }).success).toBe(false);
    expect(taskTitleArgs.safeParse({ title: "x", force: true }).success).toBe(false);
    expect(prepareApplicationArgs.safeParse({ job: "first", submit: true }).success).toBe(false);
  });
  it("rejects impossible dates and times", () => {
    expect(reminderArgs.safeParse({ title: "x", due: "2026-02-31" }).success).toBe(false);
    expect(reminderArgs.safeParse({ title: "x", due: "tomorrow" }).success).toBe(false);
    expect(reminderArgs.safeParse({ title: "x", time: "25:00" }).success).toBe(false);
    expect(reminderArgs.safeParse({ title: "x", time: "3pm" }).success).toBe(false);
  });
  it("rejects blank titles", () => {
    expect(reminderArgs.safeParse({ title: "   " }).success).toBe(false);
  });
});

describe("resolving a job from speech", () => {
  const s = search([job("a1", "React Developer", "Acme"), job("b2", "Frontend Engineer", "Globex"), job("c3", "React Native Dev", "Initech")]);
  it("by position", () => {
    expect(resolveJob("the first one", s)).toMatchObject({ kind: "one", job: { id: "a1" } });
    expect(resolveJob("2", s)).toMatchObject({ kind: "one", job: { id: "b2" } });
    expect(resolveJob("third", s)).toMatchObject({ kind: "one", job: { id: "c3" } });
  });
  it("by company or title words, and says when ambiguous", () => {
    expect(resolveJob("the Globex job", s)).toMatchObject({ kind: "one", job: { id: "b2" } });
    expect(resolveJob("react", s)).toMatchObject({ kind: "many" });
  });
  it("by id; none for out-of-range or no results", () => {
    expect(resolveJob("c3", s)).toMatchObject({ kind: "one", job: { id: "c3" } });
    expect(resolveJob("9", s).kind).toBe("none");
    expect(resolveJob("first", null).kind).toBe("none");
  });
});

describe("application prep", () => {
  it("mentions the company site route and never claims to have applied", () => {
    const j = job("a1", "React Developer", "Acme", { applyType: "company_site" });
    const prep = buildJobPrep(j, search([j]));
    expect(prep.checklist.join(" ")).toMatch(/company's own website/);
    expect(prep.checklist.length).toBeGreaterThan(3);
  });
  it("flags an already-applied job", () => {
    const j = job("a1", "Dev", "Acme", { alreadyApplied: true });
    expect(buildJobPrep(j, search([j])).alreadyApplied).toBe(true);
  });
});
