import { useEffect, useState } from "react";
import { jobsApi, type NaukriStatus } from "../api";
import type { ApplyType, JobCriteria, JobListing, JobSearchResult } from "../types";

interface Props {
  criteria: JobCriteria;
  result: JobSearchResult | null;
  busy: boolean;
  onSaveCriteria: (c: JobCriteria) => void;
  /** Saves the form, then searches with it: one action, so the second step can't be dropped. */
  onSaveAndSearch: (c: JobCriteria) => void;
  /** Asks to apply to a Naukri job. Only opens the confirmation card; nothing is applied yet. */
  onApply?: (jobId: string) => void;
}

const APPLY_LABEL: Record<ApplyType, string> = { direct: "Direct apply on Naukri", company_site: "Applies on company site", unknown: "No apply button found" };

const num = (s: string): number | null => (s.trim() === "" || Number.isNaN(Number(s)) ? null : Number(s));

/** Search criteria, Naukri connection and the job list. Read-only: nothing here applies to a job. */
export function JobsPanel({ criteria, result, busy, onSaveCriteria, onSaveAndSearch, onApply }: Props) {
  const [keywords, setKeywords] = useState(criteria.keywords);
  const [location, setLocation] = useState(criteria.location);
  const [exp, setExp] = useState(criteria.experienceYears?.toString() ?? "");
  const [salary, setSalary] = useState(criteria.minSalaryLakhs?.toString() ?? "");
  const [posted, setPosted] = useState(criteria.postedWithinDays?.toString() ?? "");
  const [hideApplied, setHideApplied] = useState(criteria.hideApplied ?? true);
  const [status, setStatus] = useState<{ naukri: NaukriStatus; canConnectHere: boolean; source?: "naukri" | "adzuna" } | null>(null);
  const [notice, setNotice] = useState("");

  // Criteria can change by voice ("minimum 15 LPA"): when the server's copy changes, show it in the form.
  const serverCopy = JSON.stringify(criteria);
  useEffect(() => {
    setKeywords(criteria.keywords);
    setLocation(criteria.location);
    setExp(criteria.experienceYears?.toString() ?? "");
    setSalary(criteria.minSalaryLakhs?.toString() ?? "");
    setPosted(criteria.postedWithinDays?.toString() ?? "");
    setHideApplied(criteria.hideApplied ?? true);
  }, [serverCopy]); // eslint-disable-line react-hooks/exhaustive-deps

  // An unexpected reply (or no reply) just leaves the status unknown; it must never break the page.
  const refresh = () => jobsApi.status().then((s) => { if (s?.naukri) setStatus(s); }).catch(() => {});
  useEffect(() => { void refresh(); }, []);
  // While the sign-in window is open on the PC, keep checking until it finishes.
  useEffect(() => {
    if (!status?.naukri?.loginInProgress) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [status?.naukri?.loginInProgress]);

  const connect = async () => {
    setNotice("");
    try { setNotice((await jobsApi.connectNaukri()).message); } catch (e) { setNotice(e instanceof Error ? e.message : "Couldn't start sign-in."); }
    setTimeout(refresh, 1500);
  };

  const current: JobCriteria = {
    keywords: keywords.trim(), location: location.trim(), experienceYears: num(exp), minSalaryLakhs: num(salary),
    postedWithinDays: num(posted), hideApplied,
  };

  // Adzuna needs no sign-in and no browser, so everything Naukri-specific below is hidden for it.
  const adzuna = (result?.site ?? status?.source) === "adzuna";

  return (
    <section className="jobs" aria-label="Jobs">
      <div className="card">
        {adzuna ? (
          <small className="muted">Job search works from any device. Tap <b>Open &amp; apply ↗</b> on a job to apply on its own page.</small>
        ) : (<>
        <div className="row between">
          <strong>Naukri</strong>
          <span className={status?.naukri?.loggedIn ? "pill ok" : "pill"}>
            {status?.naukri?.loginInProgress ? "Signing in…" : status?.naukri?.loggedIn ? "Connected" : "Not connected"}
          </span>
        </div>
        {!status?.naukri?.loggedIn && (
          status?.canConnectHere === false
            ? <small className="muted">To connect, open this page on the PC running the server. The sign-in window opens there.</small>
            : <button onClick={connect} disabled={status?.naukri?.loginInProgress}>Connect Naukri (opens Chrome on the PC)</button>
        )}
        {notice && <small className="muted" role="status">{notice}</small>}
        </>)}

        <form
          aria-label="Job criteria"
          className="criteria"
          onSubmit={(e) => { e.preventDefault(); onSaveCriteria(current); }}
        >
          <label>Keywords<input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="e.g. react developer" /></label>
          <label>Location<input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Bangalore" /></label>
          <div className="two">
            <label>Experience (years)<input inputMode="decimal" value={exp} onChange={(e) => setExp(e.target.value)} placeholder="e.g. 3" /></label>
            <label>Min salary (LPA)<input inputMode="decimal" value={salary} onChange={(e) => setSalary(e.target.value)} placeholder="e.g. 12" /></label>
          </div>
          <label>Posted
            <select value={posted} onChange={(e) => setPosted(e.target.value)}>
              <option value="">Any time</option>
              <option value="1">Last 24 hours</option>
              <option value="3">Last 3 days</option>
              <option value="7">Last 7 days</option>
            </select>
          </label>
          <label className="toggle">
            <input type="checkbox" checked={hideApplied} onChange={(e) => setHideApplied(e.target.checked)} />
            Hide jobs I've already applied to
          </label>
          <div className="row actions">
            <button type="submit" disabled={busy}>Save criteria</button>
            <button type="button" className="primary" disabled={busy || !current.keywords} onClick={() => onSaveAndSearch(current)}>
              Save &amp; search
            </button>
          </div>
        </form>
      </div>

      {result && (
        <div className="joblist" aria-label="Job results">
          <p className="muted small">
            {result.jobs.length} matching job{result.jobs.length === 1 ? "" : "s"}
            {hiddenText(result) && ` (hidden: ${hiddenText(result)})`}
            . Nothing is applied until you confirm.
          </p>
          {result.note && <p className="warn">{result.note}</p>}
          {!adzuna && result.checking && (
            <p className="heard" role="status">
              Checking each job on Naukri (opens Chrome on the PC, about 20 seconds per job)…
            </p>
          )}
          {result.checkError && <p className="warn">{result.checkError}</p>}
          {!adzuna && result.signedIn === false && criteria.hideApplied && (
            <p className="warn">Connect Naukri (button above) so jobs you've already applied to can be hidden. Until then every job shows as "not signed in".</p>
          )}
          <p className="muted small">{adzuna ? <>Tap <b>Open &amp; apply ↗</b> to apply on the job's own page.</> : <>Tap <b>Apply</b> to apply from here (you'll be asked to confirm), or <b>Open ↗</b> to apply on Naukri yourself.</>}</p>
          {result.jobs.map((j) => <JobCard key={j.id} job={j} adzuna={adzuna} busy={busy} onApply={onApply} signedIn={Boolean(result.signedIn)} checking={Boolean(result.checking)} />)}
          {adzuna && <p className="muted small">Jobs by <a href="https://www.adzuna.in" target="_blank" rel="noopener noreferrer">Adzuna</a></p>}
          {result.jobs.length === 0 && <p className="muted">No jobs matched. Try different keywords, experience or salary floor.</p>}
        </div>
      )}
    </section>
  );
}

function hiddenText(r: JobSearchResult): string {
  return [
    r.filteredByExperience ? `${r.filteredByExperience} outside your experience` : "",
    r.filteredByAge ? `${r.filteredByAge} posted too long ago` : "",
    r.filteredBySalary ? `${r.filteredBySalary} below your salary floor` : "",
    r.filteredApplied ? `${r.filteredApplied} already applied` : "",
  ].filter(Boolean).join(", ");
}

function appliedText(job: JobListing, signedIn: boolean): { text: string; cls: string } {
  if (job.alreadyApplied) return { text: "Applied ✓", cls: "pill applied" };
  if (signedIn) return { text: "Not applied yet", cls: "pill" };
  return { text: "Applied status unknown (not signed in)", cls: "muted small" };
}

function JobCard({ job, adzuna, busy, onApply, signedIn, checking }: { job: JobListing; adzuna: boolean; busy: boolean; onApply?: (jobId: string) => void; signedIn: boolean; checking: boolean }) {
  const waiting = checking && !job.checked;
  const applied = waiting ? { text: "", cls: "" } : appliedText(job, signedIn);
  return (
    <article className="card job">
      <strong>{job.title}</strong>
      <span>{job.company}</span>
      <small className="muted">{[job.location, job.experience, job.salary, job.postedAt].filter(Boolean).join(" · ")}</small>
      {job.snippet && <small className="muted clamp">{job.snippet}</small>}
      <div className="row between">
        <span className="pills">
          {adzuna ? null : waiting
            ? <span className="pill checking">Checking…</span>
            : <>
                <span className={`pill apply-${job.applyType}`}>{APPLY_LABEL[job.applyType]}</span>
                <span className={applied.cls}>{applied.text}</span>
              </>}
        </span>
        <div className="row">
          {onApply && !adzuna && job.site === "naukri" && job.applyType !== "company_site" && !job.alreadyApplied && (
            <button className="primary" disabled={busy} onClick={() => onApply(job.id)}>Apply</button>
          )}
          <a className="btn" href={job.url} target="_blank" rel="noopener noreferrer">{adzuna ? "Open & apply ↗" : "Open ↗"}</a>
        </div>
      </div>
    </article>
  );
}
