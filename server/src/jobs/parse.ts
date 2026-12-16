import type { ApplyType, JobCriteria, JobListing } from "./types.js";

export interface SalaryRange { min: number; max: number } // lakhs per annum

/**
 * "10-15 Lacs PA" -> {10, 15}; "₹ 8,00,000 - 12,00,000 PA" -> {8, 12}; "Not disclosed" / "" -> null.
 */
export function parseSalary(text: string): SalaryRange | null {
  const t = text.replace(/,/g, "").toLowerCase();
  if (!t.trim() || /not\s*disclosed|competitive|negotiable|as per/.test(t)) return null;
  const nums = [...t.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  if (!nums.length) return null;
  // Large figures are plain rupees (8,00,000); lakhs are small numbers.
  const toLakhs = (n: number) => (n >= 1000 ? n / 100000 : n);
  const lo = toLakhs(nums[0]);
  const hi = toLakhs(nums.length > 1 ? nums[1] : nums[0]);
  if (/cr/.test(t) && !/lac|lpa|lakh/.test(t)) return { min: lo * 100, max: hi * 100 };
  return { min: Math.min(lo, hi), max: Math.max(lo, hi) };
}

/**
 * Applies the salary floor. Undisclosed salaries are KEPT (most listings hide it, and dropping them
 * would hide most jobs); only a disclosed range whose top is below the floor is removed.
 */
export function meetsSalaryFloor(salaryText: string, floorLakhs: number | null): boolean {
  if (floorLakhs == null) return true;
  const range = parseSalary(salaryText);
  return range === null || range.max >= floorLakhs;
}

export interface ExperienceRange { min: number; max: number } // years

/** "2-7 Yrs" -> {2, 7}; "3+ Yrs" -> {3, Infinity}; "Fresher" -> {0, 0}; unreadable -> null. */
export function parseExperience(text: string): ExperienceRange | null {
  const t = text.toLowerCase();
  if (/fresher/.test(t) && !/\d/.test(t)) return { min: 0, max: 0 };
  const nums = [...t.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  if (!nums.length) return null;
  if (nums.length === 1) return /\+|above|more/.test(t) ? { min: nums[0], max: Infinity } : { min: nums[0], max: nums[0] };
  return { min: Math.min(nums[0], nums[1]), max: Math.max(nums[0], nums[1]) };
}

/**
 * Keeps a job only if the user's experience falls inside its range (Naukri's own filter also returns
 * jobs that need more). An unreadable range is kept: better to show it than hide it.
 */
export function meetsExperience(text: string, years: number | null): boolean {
  if (years == null) return true;
  const r = parseExperience(text);
  return r === null || (r.min <= years && years <= r.max);
}

/** "Just now" / "Few hours ago" / "Today" -> 0; "1 day ago" -> 1; "30+ days ago" -> 30; unreadable -> null. */
export function parsePostedDays(text: string | undefined): number | null {
  const t = (text ?? "").toLowerCase();
  if (!t.trim()) return null;
  if (/just now|today|hour|minute|second|few hours/.test(t)) return 0;
  const d = t.match(/(\d+)\+?\s*day/);
  if (d) return Number(d[1]);
  const w = t.match(/(\d+)\+?\s*week/);
  if (w) return Number(w[1]) * 7;
  const m = t.match(/(\d+)\+?\s*month/);
  if (m) return Number(m[1]) * 30;
  return null;
}

/**
 * Posted within the last N days? "1 day ago" counts for N = 1 (Naukri's own 24-hour filter shows those).
 * An unreadable label is kept: the site's freshness filter has already been applied in the URL.
 */
export function meetsPostedWithin(text: string | undefined, days: number | null): boolean {
  if (days == null) return true;
  const age = parsePostedDays(text);
  return age === null || age <= days;
}

// Naukri's freshness filter only accepts these values; round up to the nearest one.
const JOB_AGE_STEPS = [1, 3, 7, 15, 30];
export const naukriJobAge = (days: number) => JOB_AGE_STEPS.find((s) => s >= days) ?? 30;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Search results page for the criteria. Salary is filtered after reading the page, not in the URL. */
export function buildNaukriSearchUrl(c: JobCriteria): string {
  const kw = c.keywords.trim();
  const loc = c.location.trim();
  const path = [slug(kw) || "jobs", kw ? "jobs" : "", loc ? `in-${slug(loc)}` : ""].filter(Boolean).join("-").replace(/^jobs-jobs$/, "jobs");
  const params = new URLSearchParams();
  if (kw) params.set("k", kw);
  if (loc) params.set("l", loc);
  if (c.experienceYears != null) params.set("experience", String(Math.round(c.experienceYears)));
  if (c.postedWithinDays != null) params.set("jobAge", String(naukriJobAge(c.postedWithinDays)));
  const q = params.toString();
  return `https://www.naukri.com/${path}${q ? `?${q}` : ""}`;
}

/** Only ever follow links that stay on the job site: a scraped href is untrusted. */
export function safeJobUrl(href: string | null | undefined, base = "https://www.naukri.com"): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "https:" || !/(^|\.)naukri\.com$/i.test(u.hostname)) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

export function dedupeListings(list: JobListing[]): JobListing[] {
  const seen = new Set<string>();
  return list.filter((j) => (seen.has(j.id) ? false : (seen.add(j.id), true)));
}

export const applyTypeFromButtons = (labels: { hasApply: boolean; hasCompanySite: boolean }): ApplyType =>
  labels.hasCompanySite ? "company_site" : labels.hasApply ? "direct" : "unknown";

/** A short spoken/typed summary of the criteria, used in replies and prompts. */
export function describeCriteria(c: JobCriteria): string {
  const parts = [
    c.keywords ? `"${c.keywords}"` : "any role",
    c.location ? `in ${c.location}` : "anywhere",
    c.experienceYears != null ? `${c.experienceYears} yrs experience` : "",
    c.minSalaryLakhs != null ? `at least ${c.minSalaryLakhs} LPA` : "",
    c.postedWithinDays === 1 ? "posted in the last 24 hours" : c.postedWithinDays != null ? `posted in the last ${c.postedWithinDays} days` : "",
  ].filter(Boolean);
  return parts.join(", ");
}
