import { describe, expect, it, vi } from "vitest";
import { AdzunaAdapter, formatSalary, postedText } from "./adzunaAdapter";
import { JobSiteError, type JobCriteria } from "./types";
import { meetsPostedWithin, meetsSalaryFloor } from "./parse";

const criteria: JobCriteria = { keywords: "react developer", location: "Pune", experienceYears: null, minSalaryLakhs: null, postedWithinDays: 3, hideApplied: true };
const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
const make = (f: typeof fetch) => new AdzunaAdapter({ appId: "id", appKey: "key", fetchImpl: f });

const row = (over: Record<string, unknown> = {}) => ({
  id: "123", title: "React <b>Developer</b>", company: { display_name: "Acme" }, location: { display_name: "Pune, Maharashtra" },
  description: "Build <i>UIs</i>.", created: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  redirect_url: "https://www.adzuna.in/land/ad/123", salary_min: 1200000, salary_max: 1800000, ...over,
});

describe("Adzuna adapter", () => {
  it("builds the request from the criteria and maps results to listings", async () => {
    const f = reply(200, { results: [row()] });
    const jobs = await make(f as unknown as typeof fetch).search(criteria, 25);
    const url = new URL((f.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/v1/api/jobs/in/search/1");
    expect(url.searchParams.get("what")).toBe("react developer");
    expect(url.searchParams.get("where")).toBe("Pune");
    expect(url.searchParams.get("max_days_old")).toBe("3");
    expect(jobs[0]).toMatchObject({
      id: "adzuna-123", site: "adzuna", title: "React Developer", company: "Acme", salary: "12-18 Lacs PA", checked: true,
      url: "https://www.adzuna.in/land/ad/123", postedAt: "2 days ago", snippet: "Build UIs .",
    });
  });

  it("our own filters understand its wording", () => {
    expect(meetsSalaryFloor("12-18 Lacs PA", 15)).toBe(true);
    expect(meetsSalaryFloor("12-18 Lacs PA", 20)).toBe(false);
    expect(meetsPostedWithin("2 days ago", 1)).toBe(false);
    expect(meetsPostedWithin(postedText(new Date().toISOString()), 1)).toBe(true);
  });

  it("formats salaries safely", () => {
    expect(formatSalary(1200000, 1200000)).toBe("12 Lacs PA");
    expect(formatSalary(1200000, 1800000, 1)).toBe("12-18 Lacs PA (estimated)");
    expect(formatSalary(undefined, undefined)).toBe("Not disclosed");
    expect(formatSalary(50000, 80000)).toBe("Not disclosed"); // not yearly rupees: don't guess
  });

  it("drops results with unusable links or no title, so the page never gets a javascript: link", async () => {
    const f = reply(200, { results: [row({ redirect_url: "javascript:alert(1)" }), row({ id: "9", redirect_url: "nonsense" }), row({ id: "8", title: "" }), row({ id: "7" })] });
    const jobs = await make(f as unknown as typeof fetch).search(criteria, 25);
    expect(jobs.map((j) => j.id)).toEqual(["adzuna-7"]);
  });

  it.each([
    [401, "not_enabled", /key was rejected/],
    [404, "not_enabled", /country/],
    [429, "busy", /busy/],
    [500, "unexpected_page", /problem/],
  ])("HTTP %i becomes a plain message", async (status, code, msg) => {
    await expect(make(reply(status, {}) as unknown as typeof fetch).search(criteria, 5)).rejects.toMatchObject({ code, message: expect.stringMatching(msg) });
  });

  it("an unreadable body and a dropped connection are both reported plainly", async () => {
    await expect(make(reply(200, { nope: 1 }) as unknown as typeof fetch).search(criteria, 5)).rejects.toBeInstanceOf(JobSiteError);
    const down = vi.fn(async () => { throw new TypeError("fetch failed"); });
    await expect(make(down as unknown as typeof fetch).search(criteria, 5)).rejects.toMatchObject({ code: "timeout" });
  });

  it("never puts the keys in an error message", async () => {
    const e = await make(reply(401, {}) as unknown as typeof fetch).search(criteria, 5).catch((x) => x);
    expect(String(e.message)).not.toMatch(/\bkey=|app_key|id=/);
  });
});
