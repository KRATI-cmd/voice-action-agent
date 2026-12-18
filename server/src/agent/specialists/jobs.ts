import { Type, type FunctionDeclaration } from "@google/genai";
import { criteriaStore } from "../../jobs/criteriaStore.js";
import { describeCriteria } from "../../jobs/parse.js";
import { criteriaPatchSchema, JobSiteError, type JobSite } from "../../jobs/types.js";
import { prepareApply, runJobSearch } from "../jobActions.js";
import { sessionStore } from "../sessionStore.js";
import { prepareApplicationArgs } from "../actionSchemas.js";
import { buildJobPrep, describeJobPrep, resolveJob } from "../../jobs/jobPrep.js";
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
  description: "Search for jobs using the saved criteria and show the list. Read-only: it never applies to anything.",
  parameters: { type: Type.OBJECT, properties: {} },
};

const prepareDeclaration: FunctionDeclaration = {
  name: "prepare_job_application",
  description: "Prepare an application checklist for one job from the latest search. It does NOT apply to anything. Use for 'help me apply to the first one', 'prepare for the Acme job'.",
  parameters: {
    type: Type.OBJECT,
    properties: { job: { type: Type.STRING, description: "Which listing: its position ('first', '2'), or words from its title or company." } },
    required: ["job"],
  },
};

const applyDeclaration: FunctionDeclaration = {
  name: "apply_to_job",
  description: "Apply to one Naukri job from the latest search. This does NOT apply by itself: it asks the user to confirm first. Use only when the user clearly says to apply ('apply to the first one').",
  parameters: {
    type: Type.OBJECT,
    properties: { job: { type: Type.STRING, description: "Which listing: its position ('first', '2'), or words from its title or company." } },
    required: ["job"],
  },
};

const TOOLS = new Set(["set_job_criteria", "search_jobs", "prepare_job_application", "apply_to_job"]);

/** `site` is injectable so tests can use a fake instead of a real browser. */
export function createJobsSpecialist(getSite?: () => JobSite, opts: { autoCheck?: boolean } = {}): Specialist {
  const autoCheck = opts.autoCheck ?? true;
  return {
    name: "jobs",
    declarations: [setCriteriaDeclaration, searchJobsDeclaration, prepareDeclaration, applyDeclaration],
    handles: (tool) => TOOLS.has(tool),

    instructions() {
      return [
        "Jobs: use set_job_criteria when the user says what job they want (role, city, experience, minimum salary), then search_jobs to look. 'Find jobs', 'search Naukri', 'search for jobs' and 'show me openings' mean search_jobs.",
        `Saved job criteria: ${describeCriteria(criteriaStore.get())}.`,
        "You can SEARCH jobs, PREPARE a checklist (prepare_job_application) and ask to APPLY (apply_to_job) to Naukri jobs. apply_to_job never applies by itself: it asks the user to confirm. Say it is waiting for confirmation, never that you applied.",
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
      if (tool === "apply_to_job") {
        const r = await prepareApply(sessionId, args, getSite?.());
        return r.ok ? { ok: true as const, pendingAction: r.pending, message: r.message } : { ok: false as const, message: r.message };
      }
      if (tool === "prepare_job_application") {
        const parsed = prepareApplicationArgs.safeParse(args ?? {});
        if (!parsed.success) return { ok: false as const, message: "Which job? Say the first one, or its title or company." };
        const search = sessionStore.getJobSearch(sessionId);
        if (!search?.jobs.length) return { ok: false as const, message: "Search for jobs first, then tell me which one to prepare." };
        const m = resolveJob(parsed.data.job, search);
        if (m.kind === "none") return { ok: false as const, message: `I couldn't find "${parsed.data.job}" in the latest results.` };
        if (m.kind === "many") return { ok: false as const, message: `Which one? ${m.jobs.slice(0, 4).map((j) => `${j.title} at ${j.company}`).join("; ")}.` };
        const prep = buildJobPrep(m.job, search);
        sessionStore.setJobPrep(sessionId, prep);
        return { ok: true as const, prep, message: describeJobPrep(prep) };
      }
      try {
        const { result, message } = await runJobSearch(sessionId, undefined, getSite?.(), { autoCheck });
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
