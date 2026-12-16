import type { JobPrep } from "../types";

/** The application checklist the agent prepared. Advice only: nothing has been applied to. */
export function JobPrepCard({ prep }: { prep: JobPrep }) {
  return (
    <section className="card" aria-label="Application checklist">
      <h2>Prepare: {prep.title} at {prep.company}</h2>
      <ul>{prep.checklist.map((c, i) => <li key={i}>{c}</li>)}</ul>
      <p className="muted">Nothing has been applied to. <a href={prep.url} target="_blank" rel="noreferrer">Open the job page</a></p>
    </section>
  );
}
