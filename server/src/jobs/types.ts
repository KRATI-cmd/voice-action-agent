import { z } from "zod";

const fields = {
  keywords: z.string().trim().max(100),
  location: z.string().trim().max(60),
  /** Your years of experience (Naukri filters on it). null = don't filter. */
  experienceYears: z.number().min(0).max(40).nullable(),
  /** Minimum yearly salary in lakhs per annum. Jobs that disclose less are dropped. null = no floor. */
  minSalaryLakhs: z.number().min(0).max(500).nullable(),
  /** Only jobs posted in the last N days (1 = last 24 hours). null = any time. */
  postedWithinDays: z.number().int().min(1).max(30).nullable(),
  /** Hide jobs the site marks as already applied (visible only when signed in). */
  hideApplied: z.boolean(),
};

/** What the user is looking for. Saved on the server, edited from the form or by voice. */
export const criteriaSchema = z.object({
  keywords: fields.keywords.default(""),
  location: fields.location.default(""),
  experienceYears: fields.experienceYears.default(null),
  minSalaryLakhs: fields.minSalaryLakhs.default(null),
  postedWithinDays: fields.postedWithinDays.default(null),
  hideApplied: fields.hideApplied.default(true),
});
export type JobCriteria = z.infer<typeof criteriaSchema>;

/**
 * Partial update: only the fields actually given change. Deliberately built from the fields WITHOUT
 * defaults: a ".partial()" of the schema above would fill every missing field with its default and
 * wipe the saved criteria whenever the user changed just one thing.
 */
export const criteriaPatchSchema = z.object(fields).partial();
export type JobCriteriaPatch = z.infer<typeof criteriaPatchSchema>;

export const EMPTY_CRITERIA: JobCriteria = { keywords: "", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true };

export type SiteId = "naukri" | "linkedin" | "adzuna";

/** direct: the site's own Apply button. company_site: sends you to the employer's site. unknown: not checked yet. */
export type ApplyType = "direct" | "company_site" | "unknown";

export interface JobListing {
  id: string;
  site: SiteId;
  title: string;
  company: string;
  location: string;
  experience: string;
  /** As shown on the site, e.g. "10-15 Lacs PA" or "Not disclosed". */
  salary: string;
  url: string;
  applyType: ApplyType;
  postedAt?: string;
  snippet?: string;
  /** true: the site shows you already applied. undefined: unknown (e.g. not signed in). */
  alreadyApplied?: boolean;
  /** The job page has been opened and read (applyType may still be "unknown" if no apply button was found). */
  checked?: boolean;
}

export interface JobDetails {
  applyType: ApplyType;
  alreadyApplied?: boolean;
  description?: string;
}

export interface SiteStatus {
  loggedIn: boolean;
  loginInProgress: boolean;
}

export interface JobSearchResult {
  site: SiteId;
  criteria: JobCriteria;
  searchedAt: string;
  jobs: JobListing[];
  /** How many results the salary floor removed. */
  filteredBySalary: number;
  /** How many results needed a different experience level than yours. */
  filteredByExperience?: number;
  /** Posted longer ago than postedWithinDays. */
  filteredByAge?: number;
  /** Already applied (hidden because hideApplied is on). */
  filteredApplied?: number;
  /** A background check of each job's apply type / applied status is still running. */
  checking?: boolean;
  /** Why the background check stopped early, if it did. */
  checkError?: string;
  /** Whether the search ran signed in. Signed out, "already applied" can't be known. */
  signedIn?: boolean;
  note?: string;
}

export class JobSiteError extends Error {
  constructor(message: string, readonly code: "not_logged_in" | "blocked" | "timeout" | "unexpected_page" | "busy" | "not_enabled") {
    super(message);
    this.name = "JobSiteError";
  }
}

/**
 * One job site. Day 9 is read-only: search and details. `apply` exists on the interface so every site
 * is built to the same shape, but nothing calls it yet and no adapter implements it.
 */
export interface JobSite {
  id: SiteId;
  label: string;
  status(): Promise<SiteStatus>;
  /** Opens a real browser window for the user to sign in themselves. No credentials pass through this code. */
  login(): Promise<void>;
  search(criteria: JobCriteria, limit: number): Promise<JobListing[]>;
  details(listing: JobListing): Promise<JobDetails>;
  /** Several listings in one browser session (one window, paced). Optional: falls back to details() one by one. */
  detailsMany?(listings: JobListing[]): Promise<JobDetails[]>;
  apply?(listing: JobListing, answers?: Record<string, string>): Promise<{ applied: boolean; message: string }>;
}
