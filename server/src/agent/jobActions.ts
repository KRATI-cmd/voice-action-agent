import { sessionStore } from "./sessionStore.js";
import { withSessionLock } from "./sessionLock.js";
import { criteriaStore } from "../jobs/criteriaStore.js";
import { activeSiteId, checkApplyType, checkApplyTypes, getSite, MAX_CHECK_BATCH, searchJobs } from "../jobs/jobService.js";
import { describeCriteria } from "../jobs/parse.js";
import { JobSiteError, type JobListing, type JobSearchResult, type JobSite, type SiteId } from "../jobs/types.js";
import { log } from "../logger.js";
import { randomUUID } from "node:crypto";
import type { PendingAction } from "./types.js";
import { resolveJob } from "../jobs/jobPrep.js";
import { applyJobArgs } from "./actionSchemas.js";

/** Short spoken summary: the count and the first few, never the whole list. */
export function summarizeSearch(r: JobSearchResult): string {
  const hiddenParts = [
    r.filteredByExperience ? `${r.filteredByExperience} needed a different experience level` : "",
    r.filteredByAge ? `${r.filteredByAge} were posted too long ago` : "",
    r.filteredBySalary ? `${r.filteredBySalary} were below your salary floor` : "",
    r.filteredApplied ? `${r.filteredApplied} you already applied to` : "",
  ].filter(Boolean);
  if (!r.jobs.length) {
    return `I found no matching jobs for ${describeCriteria(r.criteria)}${hiddenParts.length ? ` (${hiddenParts.join(", ")})` : ""}. Try different keywords or criteria.`;
  }
  const top = r.jobs.slice(0, 3).map((j) => `${j.title} at ${j.company}`).join("; ");
  const hidden = hiddenParts.length ? ` Hidden: ${hiddenParts.join(", ")}.` : "";
  const checking = r.checking ? " I'm checking each one in the background and will drop any you already applied to." : "";
  const signIn = r.criteria.hideApplied && r.signedIn === false ? " Connect Naukri so I can tell which ones you already applied to." : "";
  return `Found ${r.jobs.length} jobs for ${describeCriteria(r.criteria)}. Top: ${top}.${hidden}${checking}${signIn} Nothing has been applied to.`;
}

/** Folds checked listings back into a search. Jobs found to be already applied are dropped when the user hides them. */
export function mergeChecked(search: JobSearchResult, updated: JobListing[]): JobSearchResult {
  const byId = new Map(updated.map((j) => [j.id, j]));
  let removed = 0;
  const jobs: JobListing[] = [];
  for (const j of search.jobs) {
    const u = byId.get(j.id) ?? j;
    if (search.criteria.hideApplied && byId.has(j.id) && u.alreadyApplied) { removed++; continue; }
    jobs.push(u);
  }
  return { ...search, jobs, filteredApplied: (search.filteredApplied ?? 0) + removed };
}

const checking = new Set<string>(); // sessions with a background check running

/**
 * Opens each result's job page (a few at a time, in one Chrome window per batch) to learn its apply type
 * and whether you already applied, updating the session as it goes so the page fills in by itself.
 * Stops quietly if a newer search replaced this one, or on the first site problem (captcha, signed out).
 */
export async function autoCheck(sessionId: string, site: JobSite, searchedAt: string): Promise<void> {
  if (checking.has(sessionId)) return;
  checking.add(sessionId);
  const finish = (patch: Partial<JobSearchResult>) =>
    withSessionLock(sessionId, async () => {
      const cur = sessionStore.getJobSearch(sessionId);
      if (cur && cur.searchedAt === searchedAt) sessionStore.setJobSearch(sessionId, { ...cur, checking: false, ...patch });
    });
  try {
    for (;;) {
      const search = sessionStore.getJobSearch(sessionId);
      if (!search || search.searchedAt !== searchedAt) return; // a newer search took over
      const pending = search.jobs.filter((j) => !j.checked).slice(0, MAX_CHECK_BATCH);
      if (!pending.length) break;
      const updated = await checkApplyTypes(site, pending); // slow, and deliberately NOT under the session lock
      await withSessionLock(sessionId, async () => {
        const cur = sessionStore.getJobSearch(sessionId);
        if (cur && cur.searchedAt === searchedAt) sessionStore.setJobSearch(sessionId, mergeChecked(cur, updated));
      });
    }
    await finish({});
  } catch (error) {
    log.warn("auto_check_stopped", { sessionId, error });
    await finish({ checkError: error instanceof JobSiteError ? error.message : "I couldn't finish checking the jobs." });
  } finally {
    checking.delete(sessionId);
  }
}

/** Runs a search with the saved criteria and stores it in the session. Read-only. */
export async function runJobSearch(
  sessionId: string,
  siteId: SiteId = activeSiteId(),
  site: JobSite = getSite(siteId),
  opts: { autoCheck?: boolean } = {}
) {
  const found = await searchJobs(site, criteriaStore.get());
  const result: JobSearchResult = { ...found, checking: Boolean(opts.autoCheck) && found.jobs.some((j) => !j.checked) };
  sessionStore.setJobSearch(sessionId, result);
  if (result.checking) void autoCheck(sessionId, site, result.searchedAt);
  return { result, message: summarizeSearch(result) };
}

/** Opens one listing to see whether it has the site's own Apply button or goes to the company's website. */
export async function runCheckApply(sessionId: string, jobId: string, site?: JobSite) {
  const search = sessionStore.getJobSearch(sessionId);
  const listing = search?.jobs.find((j) => j.id === jobId);
  if (!search || !listing) return null;
  const updated = await checkApplyType(site ?? getSite(listing.site), listing);
  sessionStore.setJobSearch(sessionId, mergeChecked(search, [updated]));
  return updated;
}

/** Checks the next few unchecked listings (up to MAX_CHECK_BATCH) in one browser window. */
export async function runCheckAll(sessionId: string, site?: JobSite) {
  const search = sessionStore.getJobSearch(sessionId);
  const pending = search?.jobs.filter((j) => !j.checked) ?? [];
  if (!search || !pending.length) return { checked: 0, remaining: 0 };
  const updated = await checkApplyTypes(site ?? getSite(search.site), pending);
  const merged = mergeChecked(search, updated);
  sessionStore.setJobSearch(sessionId, merged);
  return { checked: updated.length, remaining: merged.jobs.filter((j) => !j.checked).length };
}


const isHosted = () => Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);

export type PrepareApplyResult = { ok: true; pending: PendingAction; message: string } | { ok: false; message: string };

/**
 * Step 1 of applying: check the job can be applied to from here and ask the user to confirm. Applies to NOTHING.
 * The pending action is bound to this exact listing and expires, like the other confirmations.
 */
export async function prepareApply(sessionId: string, rawRef: unknown, site?: JobSite): Promise<PrepareApplyResult> {
  const parsed = applyJobArgs.safeParse({ job: typeof rawRef === "string" ? rawRef : (rawRef as { job?: unknown } | null)?.job });
  if (!parsed.success) return { ok: false, message: "Which job? Say the first one, or its title or company." };
  const search = sessionStore.getJobSearch(sessionId);
  if (!search?.jobs.length) return { ok: false, message: "Search for jobs first, then tell me which one to apply to." };
  const m = resolveJob(parsed.data.job, search);
  if (m.kind === "none") return { ok: false, message: `I couldn't find "${parsed.data.job}" in the latest results.` };
  if (m.kind === "many") return { ok: false, message: `Which one? ${m.jobs.slice(0, 4).map((j) => `${j.title} at ${j.company}`).join("; ")}.` };
  const job = m.job;
  if (job.site !== "naukri") return { ok: false, message: `I can apply only to Naukri jobs. For ${job.title} at ${job.company}, open the job and apply on its page.` };
  if (job.alreadyApplied) return { ok: false, message: `You already applied to ${job.title} at ${job.company}.` };
  if (job.applyType === "company_site") return { ok: false, message: `${job.title} at ${job.company} applies on the company's own website, so open it to apply there.` };
  if (isHosted()) return { ok: false, message: "Applying on Naukri needs Chrome on the computer that runs the server, so it isn't available on this online copy. Run the app on your PC, or open the job and apply yourself." };
  const naukri = site ?? getSite("naukri");
  if (!(await naukri.status()).loggedIn) return { ok: false, message: "Connect Naukri first (Jobs panel → Connect Naukri), then ask again." };

  const pending: PendingAction = {
    id: randomUUID(),
    kind: "apply_job",
    jobId: job.id,
    title: `${job.title} at ${job.company}`,
    createdAt: new Date().toISOString(),
  };
  sessionStore.setPendingAction(sessionId, pending); // replaces any earlier unconfirmed request
  return { ok: true, pending, message: `Apply to ${pending.title} on Naukri? This submits your profile and can't be undone. Say "yes, apply" or tap Confirm.` };
}

/** Step 2, after the user confirmed: does the apply and records the result on the listing. */
export async function executeApply(sessionId: string, pending: PendingAction, site?: JobSite): Promise<{ applied: boolean; message: string }> {
  const search = sessionStore.getJobSearch(sessionId);
  const job = search?.jobs.find((j) => j.id === pending.jobId);
  if (!search || !job) return { applied: false, message: "That job isn't in the latest search any more. Search again, then ask me to apply." };
  const naukri = site ?? getSite(job.site);
  if (!naukri.apply) return { applied: false, message: "Applying isn't available for this site." };
  const result = await naukri.apply(job);
  if (result.applied) {
    sessionStore.setJobSearch(sessionId, { ...search, jobs: search.jobs.map((j) => (j.id === job.id ? { ...j, alreadyApplied: true, applyType: "direct", checked: true } : j)) });
  }
  log.info("job_apply", { sessionId, jobId: job.id, applied: result.applied });
  return result;
}
