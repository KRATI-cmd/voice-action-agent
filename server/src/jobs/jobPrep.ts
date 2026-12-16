import type { JobPrep } from "../agent/actionSchemas.js";
import type { JobListing, JobSearchResult } from "./types.js";

const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, top: 1, one: 1, two: 2, three: 3, four: 4, five: 5 };
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export type JobMatch = { kind: "one"; job: JobListing } | { kind: "many"; jobs: JobListing[] } | { kind: "none" };

/** Turns "the first one", "2", "the react role at Acme" or a listing id into a listing from the last search. */
export function resolveJob(query: string, search: JobSearchResult | null): JobMatch {
  const jobs = search?.jobs ?? [];
  const q = norm(query);
  if (!q || !jobs.length) return { kind: "none" };

  const byId = jobs.find((j) => j.id === query.trim());
  if (byId) return { kind: "one", job: byId };

  const FILLER = new Set(["the", "a", "job", "role", "one", "at", "for", "apply", "to", "number", "no"]);
  const words = q.split(" ").filter((w) => !FILLER.has(w));
  const token = words.length === 1 ? words[0] : words.length === 0 && q === "one" ? "one" : "";
  const index = /^\d+$/.test(token) ? Number(token) : ORDINALS[token];
  if (index) {
    return index >= 1 && index <= jobs.length ? { kind: "one", job: jobs[index - 1] } : { kind: "none" };
  }
  if (!words.length) return { kind: "none" };
  const hits = jobs.filter((j) => {
    const hay = norm(`${j.title} ${j.company}`);
    return words.every((w) => hay.includes(w));
  });
  if (hits.length === 1) return { kind: "one", job: hits[0] };
  if (hits.length > 1) return { kind: "many", jobs: hits };
  return { kind: "none" };
}

/** A checklist for applying to one listing, built from what is known about it. It applies to nothing. */
export function buildJobPrep(job: JobListing, search: JobSearchResult, now = new Date()): JobPrep {
  const c = search.criteria;
  const checklist: string[] = [];

  if (job.alreadyApplied) checklist.push("The site shows you already applied to this job. Nothing more to do unless you want to follow up.");
  if (job.applyType === "direct") checklist.push("Apply with the site's own Apply button on the job page.");
  else if (job.applyType === "company_site") checklist.push("This sends you to the company's own website: open the job page and follow its Apply link, and have your résumé ready to upload.");
  else checklist.push("Open the job page to see how to apply; I haven't confirmed whether it uses the site's Apply button or the company's website.");

  checklist.push(`Tailor your résumé headline and summary to "${job.title}".`);
  if (c.keywords) checklist.push(`Make sure your résumé mentions your "${c.keywords}" experience near the top.`);
  if (job.experience) checklist.push(`The role asks for ${job.experience}; be ready to explain how your experience fits${c.experienceYears != null ? ` (you have ${c.experienceYears} years)` : ""}.`);
  if (job.salary && !/not disclosed/i.test(job.salary)) checklist.push(`Listed pay is ${job.salary}${c.minSalaryLakhs != null ? `; your floor is ${c.minSalaryLakhs} LPA` : ""}.`);
  else checklist.push("Pay isn't disclosed: decide your expected figure before you're asked.");
  checklist.push(`Read what ${job.company} does and note one specific thing you could mention.`);

  return {
    jobId: job.id,
    title: job.title,
    company: job.company,
    url: job.url,
    applyType: job.applyType,
    alreadyApplied: Boolean(job.alreadyApplied),
    checklist,
    createdAt: now.toISOString(),
  };
}

export const describeJobPrep = (p: JobPrep) =>
  `Ready to apply to ${p.title} at ${p.company}: ${p.checklist.slice(0, 3).join(" ")} The full checklist is on screen. I have not applied to anything.`;
