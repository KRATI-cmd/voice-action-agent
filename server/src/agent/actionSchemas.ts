import { z } from "zod";

/**
 * Argument schemas for the secondary (non-email) actions. They are strict: a key the model invents is an
 * error, not something silently ignored, so a tool never runs on arguments nobody asked for.
 */

const isRealDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; // rejects 2026-02-31
};

export const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "due must be YYYY-MM-DD")
  .refine(isRealDate, "due must be a real calendar date");

/** create_task: a to-do or a reminder. Google Tasks keeps the date only, so a time of day is stored in the notes. */
export const reminderArgs = z.strictObject({
  title: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(1000).optional(),
  due: dueDate.optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "time must be HH:MM (24-hour)").optional(),
});
export type ReminderArgs = z.infer<typeof reminderArgs>;

/** complete_task / delete_task. */
export const taskTitleArgs = z.strictObject({ title: z.string().trim().min(1).max(200) });

/** prepare_job_application: which listing (an id, "first", "2", or words of its title/company). Never applies. */
export const prepareApplicationArgs = z.strictObject({
  job: z.string().trim().min(1).max(200),
});
export type PrepareApplicationArgs = z.infer<typeof prepareApplicationArgs>;

/** apply_to_job: which listing. This only ASKS for confirmation; it never applies. */
export const applyJobArgs = z.strictObject({ job: z.string().trim().min(1).max(200) });

/** What the preparation step produces. Stored in the session and shown in the UI; it is advice, not an action taken. */
export const jobPrepSchema = z.strictObject({
  jobId: z.string(),
  title: z.string(),
  company: z.string(),
  url: z.string(),
  applyType: z.enum(["direct", "company_site", "unknown"]),
  alreadyApplied: z.boolean(),
  checklist: z.array(z.string()).min(1),
  createdAt: z.string(),
});
export type JobPrep = z.infer<typeof jobPrepSchema>;
