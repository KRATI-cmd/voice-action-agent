import path from "node:path";
import { env } from "../config/env.js";
import { log, timed } from "../logger.js";
import { NaukriAdapter } from "./naukriAdapter.js";
import { AdzunaAdapter } from "./adzunaAdapter.js";
import { dedupeListings, meetsExperience, meetsPostedWithin, meetsSalaryFloor } from "./parse.js";
import { JobSiteError, type JobCriteria, type JobListing, type JobSearchResult, type JobSite, type SiteId } from "./types.js";

export const MAX_RESULTS = 25;

/** Sites available to the agent. LinkedIn joins here later, built to the same JobSite interface. */
export function createSites(): Record<SiteId, JobSite | undefined> {
  return {
    naukri: new NaukriAdapter(path.resolve(process.cwd(), env.NAUKRI_PROFILE_DIR), { headless: process.env.NAUKRI_HEADLESS === "true" }),
    linkedin: undefined,
    adzuna: env.ADZUNA_APP_ID && env.ADZUNA_APP_KEY
      ? new AdzunaAdapter({ appId: env.ADZUNA_APP_ID, appKey: env.ADZUNA_APP_KEY, country: env.ADZUNA_COUNTRY })
      : undefined,
  };
}

export const sites = createSites();

const isHosted = () => Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);

/** The source the agent searches: Adzuna when it is configured and either chosen or this is a hosted copy, else Naukri. */
export function activeSiteId(registry: Record<SiteId, JobSite | undefined> = sites): SiteId {
  if (!registry.adzuna) return "naukri";
  return env.JOB_SOURCE === "adzuna" || (env.JOB_SOURCE === undefined && isHosted()) ? "adzuna" : "naukri";
}

export function getSite(id: SiteId, registry: Record<SiteId, JobSite | undefined> = sites): JobSite {
  const site = registry[id];
  if (!site) throw new JobSiteError(`${id} isn't set up yet.`, "not_enabled");
  return site;
}

/** Searches with the saved criteria, drops listings under the salary floor, and returns what's left. */
export async function searchJobs(site: JobSite, criteria: JobCriteria): Promise<JobSearchResult> {
  if (!criteria.keywords.trim()) throw new JobSiteError("What kind of job should I look for? Tell me the role or keywords first.", "unexpected_page");
  const raw = await timed("job_search", { site: site.id }, () => site.search(criteria, MAX_RESULTS));
  const unique = dedupeListings(raw);
  // Each filter runs on what the previous one kept, so every hidden job is counted exactly once.
  const rightLevel = unique.filter((j) => meetsExperience(j.experience, criteria.experienceYears));
  const fresh = rightLevel.filter((j) => meetsPostedWithin(j.postedAt, criteria.postedWithinDays));
  const paid = fresh.filter((j) => meetsSalaryFloor(j.salary, criteria.minSalaryLakhs));
  const kept = criteria.hideApplied ? paid.filter((j) => !j.alreadyApplied) : paid;
  const status = await site.status();
  log.info("job_search_done", { site: site.id, found: unique.length, kept: kept.length });
  return {
    site: site.id,
    criteria,
    searchedAt: new Date().toISOString(),
    jobs: kept,
    filteredByExperience: unique.length - rightLevel.length,
    filteredByAge: rightLevel.length - fresh.length,
    filteredBySalary: fresh.length - paid.length,
    filteredApplied: paid.length - kept.length,
    signedIn: status.loggedIn,
    note: status.loggedIn ? undefined : "Not signed in to Naukri: listings may be limited, and jobs you already applied to can't be detected.",
  };
}

export const MAX_CHECK_BATCH = 5;

/** Checks several listings in one browser session (falls back to one by one). */
export async function checkApplyTypes(site: JobSite, listings: JobListing[]): Promise<JobListing[]> {
  const batch = listings.slice(0, MAX_CHECK_BATCH);
  const details = site.detailsMany
    ? await timed("job_details_batch", { site: site.id, count: batch.length }, () => site.detailsMany!(batch))
    : await Promise.all(batch.map((l) => site.details(l)));
  return batch.map((l, i) => ({
    ...l,
    applyType: details[i].applyType,
    checked: true,
    alreadyApplied: details[i].alreadyApplied ?? l.alreadyApplied,
    snippet: l.snippet ?? details[i].description?.slice(0, 200),
  }));
}

/** Finds out whether a listing has the site's own Apply button or sends you to the employer's website. */
export async function checkApplyType(site: JobSite, listing: JobListing): Promise<JobListing> {
  const d = await timed("job_details", { site: site.id }, () => site.details(listing));
  return {
    ...listing,
    applyType: d.applyType,
    checked: true,
    alreadyApplied: d.alreadyApplied ?? listing.alreadyApplied,
    snippet: listing.snippet ?? d.description?.slice(0, 200),
  };
}
