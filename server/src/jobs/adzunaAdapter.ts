import { JobSiteError, type JobDetails, type JobListing, type JobCriteria, type JobSite, type SiteStatus } from "./types.js";
import { log } from "../logger.js";

/**
 * Job search through Adzuna's public API. Unlike the Naukri adapter it needs no browser and no sign-in, so it
 * works from a hosted server and therefore from a phone. It only finds jobs: each listing links to the job's
 * own page, where the user applies themselves.
 *
 * Not confirmed from Adzuna's published docs when this was written: that India ("in") is a supported country,
 * the unit of India salaries (assumed rupees per year), and `max_days_old`. Results are therefore also filtered
 * on our side, and a salary that doesn't look like rupees-per-year is shown as "Not disclosed".
 */
export interface AdzunaOptions {
  appId: string;
  appKey: string;
  country?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface AdzunaResult {
  id?: string | number;
  title?: string;
  description?: string;
  created?: string;
  redirect_url?: string;
  salary_min?: number;
  salary_max?: number;
  salary_is_predicted?: string | number;
  company?: { display_name?: string };
  location?: { display_name?: string };
}

const stripTags = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/** 1200000 / 1800000 rupees a year -> "12-18 Lacs PA". Anything that doesn't look like yearly rupees -> "Not disclosed". */
export function formatSalary(min?: number, max?: number, predicted?: string | number): string {
  const lo = Number(min), hi = Number(max);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 100000 || hi < lo) return "Not disclosed";
  const l = (n: number) => String(Math.round((n / 100000) * 10) / 10);
  const text = lo === hi ? `${l(lo)} Lacs PA` : `${l(lo)}-${l(hi)} Lacs PA`;
  return Number(predicted) === 1 ? `${text} (estimated)` : text;
}

/** An ISO date -> wording the posted-date filter understands ("Today", "3 days ago"). */
export function postedText(created: string | undefined, now = Date.now()): string | undefined {
  const t = created ? Date.parse(created) : NaN;
  if (Number.isNaN(t)) return undefined;
  const days = Math.max(0, Math.floor((now - t) / 86_400_000));
  return days === 0 ? "Today" : `${days} day${days === 1 ? "" : "s"} ago`;
}

export class AdzunaAdapter implements JobSite {
  readonly id = "adzuna" as const;
  readonly label = "Adzuna";

  constructor(private readonly o: AdzunaOptions) {}

  async status(): Promise<SiteStatus> {
    return { loggedIn: true, loginInProgress: false }; // no sign-in needed
  }

  async login(): Promise<void> {
    throw new JobSiteError("Adzuna needs no sign-in.", "not_enabled");
  }

  async search(criteria: JobCriteria, limit: number): Promise<JobListing[]> {
    const params = new URLSearchParams({
      app_id: this.o.appId,
      app_key: this.o.appKey,
      results_per_page: String(Math.min(Math.max(limit, 1), 50)),
      "content-type": "application/json",
    });
    if (criteria.keywords.trim()) params.set("what", criteria.keywords.trim());
    if (criteria.location.trim() && !/^remote$/i.test(criteria.location.trim())) params.set("where", criteria.location.trim());
    if (/^remote$/i.test(criteria.location.trim())) params.set("what", `${criteria.keywords.trim()} remote`.trim());
    if (criteria.postedWithinDays != null) params.set("max_days_old", String(criteria.postedWithinDays));

    const country = (this.o.country ?? "in").toLowerCase();
    const url = `https://api.adzuna.com/v1/api/jobs/${encodeURIComponent(country)}/search/1?${params}`;

    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(this.o.timeoutMs ?? 12_000) });
    } catch (error) {
      log.warn("adzuna_unreachable", { error });
      throw new JobSiteError("I couldn't reach the job search service. Check your connection and try again.", "timeout");
    }
    if (res.status === 401 || res.status === 403) {
      throw new JobSiteError("The job search key was rejected. Check ADZUNA_APP_ID and ADZUNA_APP_KEY on the server.", "not_enabled");
    }
    if (res.status === 404 || res.status === 400) {
      throw new JobSiteError(`The job search service doesn't support country "${country}". Check ADZUNA_COUNTRY.`, "not_enabled");
    }
    if (res.status === 429) throw new JobSiteError("The job search service is busy. Try again in a minute.", "busy");
    if (!res.ok) throw new JobSiteError("The job search service had a problem. Try again shortly.", "unexpected_page");

    const body = (await res.json().catch(() => null)) as { results?: AdzunaResult[] } | null;
    if (!body || !Array.isArray(body.results)) throw new JobSiteError("The job search service sent something I couldn't read.", "unexpected_page");

    return body.results.flatMap((r): JobListing[] => {
      let link: URL;
      try { link = new URL(String(r.redirect_url)); } catch { return []; }
      if (link.protocol !== "https:" && link.protocol !== "http:") return []; // never hand the page a javascript: link
      if (!r.title || r.id == null) return [];
      return [{
        id: `adzuna-${r.id}`,
        site: "adzuna",
        title: stripTags(r.title),
        company: r.company?.display_name?.trim() || "Company not listed",
        location: r.location?.display_name?.trim() ?? "",
        experience: "",
        salary: formatSalary(r.salary_min, r.salary_max, r.salary_is_predicted),
        url: link.toString(),
        applyType: "unknown",
        postedAt: postedText(r.created),
        snippet: r.description ? stripTags(r.description).slice(0, 220) : undefined,
        checked: true, // nothing more to read: apply happens on the job's own page
      }];
    });
  }

  async details(): Promise<JobDetails> {
    return { applyType: "unknown" };
  }
}
