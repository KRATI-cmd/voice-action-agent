import type { Specialist } from "./types.js";
import { emailSpecialist } from "./email.js";
import { tasksSpecialist } from "./tasks.js";
import { jobsSpecialist } from "./jobs.js";

/** Every area the assistant can act in. Order only affects prompt order. */
export const specialists: Specialist[] = [emailSpecialist, tasksSpecialist, jobsSpecialist];

export const findSpecialist = (tool: string | undefined) => (tool ? specialists.find((s) => s.handles(tool)) : undefined);

// Tool names are how the router finds an owner, so two specialists must never claim the same one.
const seen = new Set<string>();
for (const s of specialists) {
  for (const d of s.declarations) {
    if (!d.name || seen.has(d.name)) throw new Error(`Duplicate or unnamed tool declaration: ${d.name} (${s.name})`);
    seen.add(d.name);
  }
}

export { syncActiveDraftToGmail } from "./email.js";
export type { Specialist, ToolContext, ToolOutcome } from "./types.js";
