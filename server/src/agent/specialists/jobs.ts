import { Type, type FunctionDeclaration } from "@google/genai";
import { criteriaStore } from "../../jobs/criteriaStore.js";
import { describeCriteria } from "../../jobs/parse.js";
import { criteriaPatchSchema, JobSiteError, type JobSite } from "../../jobs/types.js";
import { runJobSearch } from "../jobActions.js";
import type { Specialist } from "./types.js";

const setCriteriaDeclaration: FunctionDeclaration = {
  name: "set_job_criteria",
  description: "Save or change what the user is looking for in jobs. Only include the fields the user mentioned; the rest stay as they are.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      keywords: { type: Type.STRING, description: "Role or skills, e.g. 'react developer'." },
      location: { type: Type.STRING, description: "City, e.g. 'Bangalore', or 'Remote'." },
      experienceYears: { type: Type.NUMBER, description: "The user's years of experience." },
      minSalaryLakhs: { type: Type.NUMBER, description: "Minimum salary in lakhs per annum (LPA), e.g. 12 for 12 LPA." },
      postedWithinDays: { type: Type.INTEGER, description: "Only jobs posted in the last N days. 'Last 24 hours', 'today' or 'fresh jobs' = 1." },
      hideApplied: { type: Type.BOOLEAN, description: "Hide jobs already applied to (default true). Set false only if the user asks to see them." },
    },
  },
};

const searchJobsDeclaration: FunctionDeclaration = {
  name: "search_jobs",
  description: "Search Naukri for jobs using the saved criteria and show the list. Read-only: it never applies to anything.",
  parameters: { type: Type.OBJECT, properties: {} },
};

const TOOLS = new Set(["set_job_criteria", "search_jobs"]);

/** `site` is injectable so tests can use a fake instead of a real browser. */
export function createJobsSpecialist(getSite?: () => JobSite, opts: { autoCheck?: boolean } = {}): Specialist {
  const autoCheck = opts.autoCheck ?? true;
  return {
    name: "jobs",
    declarations: [setCriteriaDeclaration, searchJobsDeclaration],
    handles: (tool) => TOOLS.has(tool),

    instructions() {
      return [
        "Jobs: use set_job_criteria when the user says what job they want (role, city, experience, minimum salary), then search_jobs to look. 'Find jobs', 'search Naukri' and 'show me openings' mean search_jobs.",
        `Saved job criteria: ${describeCriteria(criteriaStore.get())}.`,
        "You can only SEARCH and show jobs. You cannot apply to any job yet. If asked to apply, say applying isn't available yet and that the job link can be opened from the list. Never claim you applied.",
      ];
    },

    async execute({ sessionId }, tool, args) {
      if (tool === "set_job_criteria") {
        const parsed = criteriaPatchSchema.safeParse(args ?? {});
        if (!parsed.success || Object.keys(parsed.data).length === 0) {
          return { ok: false as const, message: "What should I look for? Tell me the role, city, your experience or a minimum salary." };
        }
        const saved = criteriaStore.update(parsed.data);
        return { ok: true as const, criteria: saved, message: `Saved: ${describeCriteria(saved)}.` };
      }
      try {
        const { result, message } = await runJobSearch(sessionId, "naukri", getSite?.(), { autoCheck });
        return { ok: true as const, jobCount: result.jobs.length, message };
      } catch (error) {
        if (error instanceof JobSiteError) return { ok: false as const, code: error.code, message: error.message };
        throw error;
      }
    },

    describe(_tool, result) {
      const r = result as { ok?: boolean; message?: string };
      return r.message || (r.ok === false ? "That job action failed." : "Done.");
    },
  };
}

export const jobsSpecialist = createJobsSpecialist();
