import { describe, expect, it } from "vitest";
import { applyTypeFromButtons, buildNaukriSearchUrl, dedupeListings, describeCriteria, meetsSalaryFloor, parseSalary, safeJobUrl } from "./parse";
import { EMPTY_CRITERIA, type JobListing } from "./types";

describe("parseSalary", () => {
  it.each([
    ["10-15 Lacs PA", { min: 10, max: 15 }],
    ["₹ 8,00,000 - 12,00,000 PA", { min: 8, max: 12 }],
    ["12 LPA", { min: 12, max: 12 }],
    ["1.2 Cr PA", { min: 120, max: 120 }],
  ])("%s", (text, expected) => expect(parseSalary(text)).toEqual(expected));

  it.each(["Not disclosed", "", "Competitive", "As per industry standards"])("undisclosed: %j", (t) => expect(parseSalary(t)).toBeNull());
});

describe("meetsSalaryFloor", () => {
  it("drops a disclosed range whose top is below the floor", () => expect(meetsSalaryFloor("4-6 Lacs PA", 10)).toBe(false));
  it("keeps a range that reaches the floor", () => expect(meetsSalaryFloor("8-12 Lacs PA", 10)).toBe(true));
  it("keeps undisclosed salaries (most listings hide it)", () => expect(meetsSalaryFloor("Not disclosed", 10)).toBe(true));
  it("keeps everything when there is no floor", () => expect(meetsSalaryFloor("1-2 Lacs PA", null)).toBe(true));
});

describe("buildNaukriSearchUrl", () => {
  it("builds a search url from criteria", () => {
    const u = new URL(buildNaukriSearchUrl({ ...EMPTY_CRITERIA, keywords: "React Developer", location: "Bangalore", experienceYears: 3 }));
    expect(u.origin + u.pathname).toBe("https://www.naukri.com/react-developer-jobs-in-bangalore");
    expect(u.searchParams.get("k")).toBe("React Developer");
    expect(u.searchParams.get("l")).toBe("Bangalore");
    expect(u.searchParams.get("experience")).toBe("3");
  });
  it("handles missing location and experience, and odd characters", () => {
    const u = new URL(buildNaukriSearchUrl({ ...EMPTY_CRITERIA, keywords: "C++ / .NET dev!" }));
    expect(u.pathname).toBe("/c-net-dev-jobs");
    expect(u.searchParams.has("l")).toBe(false);
    expect(u.searchParams.has("experience")).toBe(false);
  });
});

describe("safeJobUrl: a scraped link is untrusted", () => {
  it("accepts naukri https links and resolves relative ones", () => {
    expect(safeJobUrl("https://www.naukri.com/job-listings-dev-acme-123456789012#x")).toBe("https://www.naukri.com/job-listings-dev-acme-123456789012");
    expect(safeJobUrl("/job-listings-x-1234567")).toBe("https://www.naukri.com/job-listings-x-1234567");
  });
  it.each([
    "http://www.naukri.com/job-1", "https://evil.com/naukri.com", "https://naukri.com.evil.com/x", "https://evilnaukri.com/x",
    "javascript:alert(1)", "data:text/html,hi", "", null, undefined,
  ])("rejects %j", (href) => expect(safeJobUrl(href as string)).toBeNull());
});

describe("helpers", () => {
  const job = (id: string): JobListing => ({ id, site: "naukri", title: "t", company: "c", location: "", experience: "", salary: "", url: "https://www.naukri.com/x", applyType: "unknown" });
  it("dedupes by id, keeping the first", () => expect(dedupeListings([job("1"), job("2"), job("1")]).map((j) => j.id)).toEqual(["1", "2"]));
  it("company-site button wins over a generic apply button", () => {
    expect(applyTypeFromButtons({ hasApply: true, hasCompanySite: true })).toBe("company_site");
    expect(applyTypeFromButtons({ hasApply: true, hasCompanySite: false })).toBe("direct");
    expect(applyTypeFromButtons({ hasApply: false, hasCompanySite: false })).toBe("unknown");
  });
  it("describes criteria for replies", () => {
    expect(describeCriteria({ keywords: "react", location: "Pune", experienceYears: 4, minSalaryLakhs: 15 })).toBe('"react", in Pune, 4 yrs experience, at least 15 LPA');
    expect(describeCriteria(EMPTY_CRITERIA)).toBe("any role, anywhere");
  });
});

import { meetsExperience, parseExperience } from "./parse";

describe("experience", () => {
  it.each([
    ["2-7 Yrs", { min: 2, max: 7 }],
    ["0-1 Yrs", { min: 0, max: 1 }],
    ["3 Yrs", { min: 3, max: 3 }],
    ["5+ Yrs", { min: 5, max: Infinity }],
    ["Fresher", { min: 0, max: 0 }],
  ])("parses %s", (t, r) => expect(parseExperience(t)).toEqual(r));
  it("unreadable is null", () => expect(parseExperience("")).toBeNull());

  it("keeps a job only if your experience is inside its range", () => {
    expect(meetsExperience("2-5 Yrs", 3)).toBe(true);
    expect(meetsExperience("3-6 Yrs", 3)).toBe(true);
    expect(meetsExperience("5-10 Yrs", 3)).toBe(false); // needs more than you have
    expect(meetsExperience("0-2 Yrs", 3)).toBe(false); // aimed at less experience
    expect(meetsExperience("2+ Yrs", 3)).toBe(true);
  });
  it("keeps unreadable ranges, and everything when no experience is set", () => {
    expect(meetsExperience("", 3)).toBe(true);
    expect(meetsExperience("5-10 Yrs", null)).toBe(true);
  });
});

import { meetsPostedWithin, naukriJobAge, parsePostedDays } from "./parse";

describe("posted date", () => {
  it.each([
    ["Just Now", 0], ["Few Hours Ago", 0], ["Today", 0], ["1 Day Ago", 1], ["3 Days Ago", 3],
    ["30+ Days Ago", 30], ["2 Weeks Ago", 14], ["", null], ["sometime", null],
  ])("%j -> %j", (t, d) => expect(parsePostedDays(t as string)).toBe(d));

  it("last 24 hours keeps today and 1 day ago, drops older; unreadable kept", () => {
    expect(meetsPostedWithin("Few Hours Ago", 1)).toBe(true);
    expect(meetsPostedWithin("1 Day Ago", 1)).toBe(true);
    expect(meetsPostedWithin("2 Days Ago", 1)).toBe(false);
    expect(meetsPostedWithin(undefined, 1)).toBe(true);
    expect(meetsPostedWithin("30+ Days Ago", null)).toBe(true);
  });

  it("rounds up to Naukri's freshness steps and puts it in the url", () => {
    expect([1, 2, 3, 5, 7, 10, 20, 30].map(naukriJobAge)).toEqual([1, 3, 3, 7, 7, 15, 30, 30]);
    const u = new URL(buildNaukriSearchUrl({ ...EMPTY_CRITERIA, keywords: "qa", postedWithinDays: 1 }));
    expect(u.searchParams.get("jobAge")).toBe("1");
    expect(new URL(buildNaukriSearchUrl({ ...EMPTY_CRITERIA, keywords: "qa" })).searchParams.has("jobAge")).toBe(false);
  });

  it("describes the 24-hour filter", () => {
    expect(describeCriteria({ ...EMPTY_CRITERIA, keywords: "qa", postedWithinDays: 1 })).toContain("posted in the last 24 hours");
  });
});
