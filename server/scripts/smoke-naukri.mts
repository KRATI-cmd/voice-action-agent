// Read-only check that the Naukri adapter can read a real results page. Never signs in, never applies.
// Usage: npm run smoke:naukri -- "react developer" "Bangalore"
import path from "node:path";
import { NaukriAdapter } from "../src/jobs/naukriAdapter.js";
import { EMPTY_CRITERIA } from "../src/jobs/types.js";

const [keywords = "react developer", location = "Bangalore"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const site = new NaukriAdapter(path.resolve(process.env.NAUKRI_PROFILE_DIR || "./naukri-browser-profile"), {
  headless: process.env.NAUKRI_HEADLESS === "true",
});
try {
  const fresh = process.argv.includes("--fresh"); // last 24 hours
  const jobs = await site.search({ ...EMPTY_CRITERIA, keywords, location, postedWithinDays: fresh ? 1 : null }, 10);
  console.log(`found ${jobs.length} listings`);
  for (const j of jobs.slice(0, 5)) console.log(` - ${j.title} | ${j.company} | ${j.experience} | ${j.salary} | posted: ${j.postedAt ?? "?"}${j.alreadyApplied ? " | APPLIED" : ""}`);
  const empty = (k: keyof (typeof jobs)[0]) => jobs.filter((j) => !j[k]).length;
  console.log(`fields missing -> company:${empty("company")} location:${empty("location")} experience:${empty("experience")} salary:${empty("salary")}`);
  // --check: open the first listing (read-only) to see whether it applies on Naukri or on the company site.
  if (process.argv.includes("--check") && jobs[0]) {
    const d = await site.details(jobs[0]);
    console.log(`apply type of "${jobs[0].title}": ${d.applyType}; description chars: ${d.description?.length ?? 0}`);
  }
  process.exit(jobs.length ? 0 : 1);
} catch (e) {
  console.log("FAILED:", e instanceof Error ? `${e.name}: ${e.message}` : e);
  process.exit(1);
}
