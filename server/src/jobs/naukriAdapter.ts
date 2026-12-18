import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { log } from "../logger.js";
import { applyTypeFromButtons, buildNaukriSearchUrl, dedupeListings, safeJobUrl } from "./parse.js";
import { JobSiteError, type JobCriteria, type JobDetails, type JobListing, type JobSite, type SiteStatus } from "./types.js";

const LOGIN_URL = "https://www.naukri.com/nlogin/login";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const PAGE_TIMEOUT_MS = 25_000;

const pause = (min = 700, max = 1800) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

interface RawCard {
  applied: boolean;
  id: string; title: string; href: string; company: string; experience: string; salary: string; location: string; snippet: string; posted: string;
}

/**
 * Naukri through a real, visible Chrome window with its own saved profile (NAUKRI_PROFILE_DIR).
 * The user signs in by hand; this code never sees the password, only the browser's cookies stay in that folder.
 * Everything is read-only in Day 9. One browser operation at a time, paced like a person.
 */
export class NaukriAdapter implements JobSite {
  readonly id = "naukri" as const;
  readonly label = "Naukri";
  private busy = false;
  private loginInProgress = false;
  private readonly marker: string;

  constructor(private readonly profileDir: string, private readonly opts: { headless?: boolean } = {}) {
    this.marker = path.join(profileDir, ".signed-in");
  }

  /** "Signed in" is a marker written after a successful login and cleared if a page shows the login wall. */
  async status(): Promise<SiteStatus> {
    return { loggedIn: fs.existsSync(this.marker), loginInProgress: this.loginInProgress };
  }

  async login(): Promise<void> {
    if (this.loginInProgress || this.busy) throw new JobSiteError("Naukri is busy. Try again in a moment.", "busy");
    this.loginInProgress = true;
    let ctx: BrowserContext | undefined;
    try {
      ctx = await this.open(false); // always visible: the user has to type into it
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
      log.info("naukri_login_waiting");
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (page.isClosed()) throw new JobSiteError("The login window was closed before sign-in finished.", "timeout");
        if (await this.hasSessionCookie(ctx)) {
          fs.mkdirSync(this.profileDir, { recursive: true });
          fs.writeFileSync(this.marker, new Date().toISOString());
          log.info("naukri_login_ok");
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new JobSiteError("Sign-in wasn't finished within 5 minutes.", "timeout");
    } finally {
      this.loginInProgress = false;
      await ctx?.close().catch(() => {});
    }
  }

  async search(criteria: JobCriteria, limit: number): Promise<JobListing[]> {
    return this.withBrowser(async (ctx) => {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(buildNaukriSearchUrl(criteria), { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
      await this.guard(page);
      await page.waitForSelector(CARD_SELECTOR, { timeout: PAGE_TIMEOUT_MS }).catch(() => {
        throw new JobSiteError("I couldn't find a job list on the page. Naukri may have changed its layout, or there are no results.", "unexpected_page");
      });
      await pause();
      const cards = (await page.evaluate(CARDS_SCRIPT)) as RawCard[];
      const jobs = cards.flatMap((c): JobListing[] => {
        const url = safeJobUrl(c.href);
        if (!url || !c.title) return [];
        const id = c.id || url.match(/(\d{6,})(?:\?|$)/)?.[1] || url;
        return [{
          id, site: "naukri", title: c.title, company: c.company || "Unknown company", location: c.location, experience: c.experience,
          salary: c.salary || "Not disclosed", url, applyType: "unknown", postedAt: c.posted || undefined, snippet: c.snippet || undefined,
          alreadyApplied: c.applied || undefined,
        }];
      });
      return dedupeListings(jobs).slice(0, limit);
    });
  }

  async details(listing: JobListing): Promise<JobDetails> {
    const [d] = await this.detailsMany([listing]);
    return d;
  }

  /** Opens each job page in turn in ONE browser window, with human-like pauses between them. */
  async detailsMany(listings: JobListing[]): Promise<JobDetails[]> {
    for (const l of listings) {
      if (!safeJobUrl(l.url)) throw new JobSiteError("That job link isn't on Naukri, so I won't open it.", "unexpected_page");
    }
    return this.withBrowser(async (ctx) => {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      const out: JobDetails[] = [];
      for (const [i, listing] of listings.entries()) {
        if (i > 0) await pause(1500, 3500);
        out.push(await this.readJobPage(page, safeJobUrl(listing.url)!));
      }
      return out;
    });
  }

  /**
   * Clicks Naukri's own Apply button on one job and reports what happened. Only called after the user
   * confirmed that exact job. It never answers questionnaires, never works around a captcha or sign-in wall,
   * and treats anything it can't positively recognise as "not applied" rather than guessing success.
   */
  async apply(listing: JobListing): Promise<{ applied: boolean; message: string }> {
    const url = safeJobUrl(listing.url);
    if (!url) throw new JobSiteError("That job link isn't on Naukri, so I won't open it.", "unexpected_page");
    return this.withBrowser(async (ctx) => {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      const before = await this.readJobPage(page, url);
      if (before.alreadyApplied) return { applied: false, message: "Naukri shows you already applied to this job." };
      if (before.applyType !== "direct") {
        return { applied: false, message: "This job doesn't have Naukri's own Apply button (it applies on the company's website), so I didn't apply. Open it to apply there." };
      }
      await pause(800, 1800);
      await page.locator("#apply-button").first().click({ timeout: 8000 });
      // Give the page time to react, then look for a clear outcome.
      for (let i = 0; i < 10; i++) {
        await pause(900, 1400);
        await this.guard(page);
        const out = (await page.evaluate(APPLY_RESULT_SCRIPT)) as { applied: boolean; questions: boolean };
        if (out.applied) return { applied: true, message: `Applied to ${listing.title} at ${listing.company} on Naukri.` };
        if (out.questions) {
          return { applied: false, message: "Naukri is asking extra questions for this job, so I stopped without submitting. Open the job and answer them yourself." };
        }
      }
      return { applied: false, message: "I couldn't confirm that Naukri accepted the application. Check the job page or your Applied list before trying again." };
    });
  }

  private async readJobPage(page: Page, url: string): Promise<JobDetails> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
    await this.guard(page);
    // The job page renders client-side: wait for the apply buttons or the description before reading it.
    await page.waitForSelector(DETAILS_READY, { timeout: 15_000 }).catch(() => {});
    await pause();
    const buttons = (await page.evaluate(DETAILS_SCRIPT)) as { hasApply: boolean; hasCompanySite: boolean; applied: boolean; description: string };
    return { applyType: applyTypeFromButtons(buttons), alreadyApplied: buttons.applied || undefined, description: buttons.description || undefined };
  }

  // ---- internals ----

  /**
   * Runs read-only browser work. Chrome releases its profile lock a moment after closing, so reopening
   * straight away can occasionally land in a window that is already shutting down. Wait briefly after
   * every close, and retry once if the browser vanished mid-read (safe: nothing here changes anything).
   */
  private async withBrowser<T>(fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
    if (this.busy || this.loginInProgress) throw new JobSiteError("Naukri is busy with another task. Try again in a moment.", "busy");
    this.busy = true;
    try {
      for (let attempt = 1; ; attempt++) {
        let ctx: BrowserContext | undefined;
        try {
          ctx = await this.open(this.opts.headless ?? false);
          return await fn(ctx);
        } catch (error) {
          const vanished = /has been closed|Target closed|browser has been closed/i.test(error instanceof Error ? error.message : String(error));
          if (!vanished || attempt >= 2) throw error;
          log.warn("naukri_browser_closed_retry", { attempt });
        } finally {
          await ctx?.close().catch(() => {});
          await new Promise((r) => setTimeout(r, 1000)); // let Chrome release the profile
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async open(headless: boolean): Promise<BrowserContext> {
    // A hosted copy (Railway, Docker) has no Chrome and no screen to sign in on: say so instead of a misleading "close other windows".
    if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.JOBS_UNAVAILABLE === "1") {
      throw new JobSiteError("Job search needs Chrome on the computer that runs the server, so it isn't available on this online copy. Run the app on your PC to search jobs. Email, reminders and everything else work here.", "not_enabled");
    }
    const { chromium } = await import("playwright");
    fs.mkdirSync(this.profileDir, { recursive: true });
    try {
      return await chromium.launchPersistentContext(this.profileDir, {
        // The installed Chrome looks and behaves like the user's own browser. A server without Chrome (ARM) names a Chromium instead.
        ...(process.env.NAUKRI_CHROME_PATH ? { executablePath: process.env.NAUKRI_CHROME_PATH } : { channel: "chrome" as const }),
        headless,
        viewport: { width: 1280, height: 900 },
        // In a container Chrome can't use its sandbox as root, and /dev/shm is tiny: both only when asked for (cloud VM).
        args: ["--disable-blink-features=AutomationControlled", ...(process.env.NAUKRI_NO_SANDBOX === "1" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
      });
    } catch (error) {
      log.error("naukri_browser_launch_failed", { error });
      throw new JobSiteError("I couldn't open Chrome. Close any other window using the Naukri profile and try again.", "unexpected_page");
    }
  }

  private async hasSessionCookie(ctx: BrowserContext): Promise<boolean> {
    const cookies = await ctx.cookies("https://www.naukri.com");
    return cookies.some((c) => c.name === "nauk_at"); // Naukri's access-token cookie, present only when signed in
  }

  /** Stops on anything that looks like a captcha, a block page or the login wall. Never tries to get past them. */
  private async guard(page: Page) {
    const url = page.url();
    const text = ((await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")) || "").slice(0, 3000).toLowerCase();
    if (/captcha|verify you are human|unusual traffic|access denied|are you a robot/.test(text)) {
      throw new JobSiteError("Naukri is showing a verification check. I've stopped. Solve it in the window if it's open, or try again later.", "blocked");
    }
    if (/nlogin\/login/.test(url)) {
      fs.rmSync(this.marker, { force: true });
      throw new JobSiteError("You're signed out of Naukri. Use Connect Naukri to sign in again.", "not_logged_in");
    }
  }
}

const CARD_SELECTOR = ".srp-jobtuple-wrapper, article.jobTuple, .cust-job-tuple";

// Scripts that run inside the page. Kept as plain strings on purpose: the TypeScript runner (tsx/esbuild)
// wraps named inner functions in a "__name" helper that doesn't exist in the browser, which breaks
// page.evaluate(fn). Several selectors per field because Naukri renames its classes often.
const CARDS_SCRIPT = `(() => {
  const cards = [...document.querySelectorAll(${JSON.stringify(CARD_SELECTOR)})];
  return cards.map((c) => {
    const pick = (s) => (c.querySelector(s)?.textContent ?? "").replace(/\\s+/g, " ").trim();
    const title = c.querySelector("a.title, a[class*='title']");
    // "Applied" marker: a leaf element whose whole text is "Applied" (not part of a title like "Applied Scientist").
    const applied = [...c.querySelectorAll("span, div, a, button, p")].some(
      (e) => e.children.length === 0 && e !== title && /^applied$/i.test((e.textContent ?? "").trim())
    );
    return {
      applied,
      id: c.getAttribute("data-job-id") ?? "",
      title: (title?.textContent ?? "").trim(),
      href: title?.href ?? "",
      company: pick("a.comp-name, [class*='comp-name']"),
      experience: pick(".exp-wrap, .expwdth, [class*='exp-wrap']"),
      salary: pick(".sal-wrap, .sal, [class*='sal-wrap']"),
      location: pick(".loc-wrap, .locWdth, [class*='loc-wrap']"),
      snippet: pick(".job-desc, [class*='job-desc']"),
      posted: pick(".job-post-day, [class*='post-day']"),
    };
  });
})()`;

const APPLY_RESULT_SCRIPT = `(() => {
  const text = (document.body.innerText || "").toLowerCase();
  const btn = (document.querySelector("#apply-button")?.textContent ?? "").trim().toLowerCase();
  const applied = /successfully applied|application (has been )?(sent|submitted)|you have applied/.test(text) || btn === "applied";
  const questions = Boolean(document.querySelector("[class*='chatbot'], [class*='questionnaire'], [class*='screening']"))
    || /answer the following|recruiter has (added|asked)|questions? from the recruiter/.test(text);
  return { applied, questions: !applied && questions };
})()`;

const DETAILS_READY = "#apply-button, #company-site-button, [class*='dang-inner-html']";

const DETAILS_SCRIPT = `(() => {
  const labels = [...document.querySelectorAll("button, a")].map((e) => (e.textContent ?? "").trim().toLowerCase());
  const applyBtn = (document.querySelector("button.apply-button")?.textContent ?? "").trim().toLowerCase();
  const applied = /^applied$/.test((document.querySelector("#apply-button")?.textContent ?? "").trim().toLowerCase())
    || labels.some((t) => t === "applied" || t.startsWith("already applied"));
  return {
    applied,
    hasCompanySite: Boolean(document.querySelector("#company-site-button")) || labels.some((t) => /apply on company( site|website)?/.test(t)),
    hasApply: Boolean(document.querySelector("#apply-button")) || applyBtn === "apply" || labels.some((t) => t === "apply"),
    description: (document.querySelector("[class*='dang-inner-html'], .job-desc")?.textContent ?? "").trim().slice(0, 1500),
  };
})()`;
