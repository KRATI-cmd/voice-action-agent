// Live demo / smoke test: the REAL Gemini model drives every workflow, so this checks prompts and tool
// routing end to end. Google is faked on purpose: no email is sent, no Gmail draft is created, no Google
// Task is touched. Run: npm run smoke:live   (needs GEMINI_API_KEY in .env)
process.env.SESSION_STORE_PATH = "";
process.env.LOG_LEVEL = "silent";
process.env.GOOGLE_TOKEN_PATH = "./does-not-exist.json"; // Gmail counts as "not connected": draft sync is skipped
const { handleTurn } = await import("../src/agent/sessionManager.js");
const { sessionStore } = await import("../src/agent/sessionStore.js");

const tasks: { id: string; title: string; due?: string; notes?: string }[] = [{ id: "t1", title: "Call the dentist" }];
let seq = 1;
const tasksApi = {
  create: async (i: { title: string; due?: string; notes?: string }) => { const t = { id: `t${++seq}`, ...i }; tasks.push(t); return t; },
  listOpen: async () => [...tasks],
  complete: async () => {},
  remove: async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); },
};
const sent: string[] = [];
const deps = { sender: { send: async () => { sent.push("sent"); return "fake-message-id"; } }, tasksApi } as any;

const id = "live-" + Date.now();
let failed = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + JSON.stringify(extra)}`); if (!ok) failed++; };
const say = async (prompt: string) => {
  console.log(`\n> "${prompt}"`);
  const r = await handleTurn(id, prompt, deps).catch((e) => { console.log(`  (threw: ${e?.message ?? e})`); return null; });
  if (r) console.log(`  [${r.body.phase}] ${r.body.spokenResponse}`);
  return r?.body ?? null;
};
const draft = () => sessionStore.getActiveEmailDraft(id);

console.log("== Gmail: draft, revise, guarded send ==");
let b = await say("Draft an email to priya@example.com with subject Monday review asking if we can meet Monday at 3 PM");
check("drafted", b?.phase === "drafting" && draft()?.to.includes("priya@example.com"), b);
b = await say("Make it Tuesday instead");
check("revised in place", /tuesday/i.test(draft()?.body ?? "") && (draft()?.revisionCount ?? 0) >= 1, draft());
b = await say("yes, send it");
check("'yes, send it' only opens approval", b?.phase === "awaiting_send_approval" && sent.length === 0, b);

console.log("\n== Reminder mid-flow, draft untouched ==");
const rev = draft()?.revisionCount;
b = await say("Remind me to water the plants tomorrow at 6 PM");
check("task created", tasks.some((t) => /plant/i.test(t.title)), tasks);
check("draft and approval untouched", draft()?.revisionCount === rev, b);

console.log("\n== Task cancellation mid-flow ==");
b = await say("Delete the dentist task");
check("delete only asks", b?.phase === "awaiting_action_confirmation" && tasks.some((t) => t.id === "t1"), b);
b = await say("no, cancel");
check("cancel keeps the task", tasks.some((t) => t.id === "t1"), tasks);

console.log("\n== Send approval cancel, then guarded send ==");
b = await say("send it");
check("approval open", b?.phase === "awaiting_send_approval", b);
b = await say("no, cancel");
check("cancel returns to drafting, nothing sent", b?.phase === "drafting" && sent.length === 0, b);
await say("send it");
b = await say("yes, send it");
check("second confirmation sends exactly once (fake sender)", b?.phase === "sent" && sent.length === 1, b);

console.log("\n== Job application prep (seeded search, no browser) ==");
sessionStore.setJobSearch(id, {
  site: "naukri", searchedAt: new Date().toISOString(), filteredBySalary: 0,
  criteria: { keywords: "react", location: "Pune", experienceYears: 4, minSalaryLakhs: 12, postedWithinDays: null, hideApplied: true },
  jobs: [
    { id: "j1", site: "naukri", title: "React Developer", company: "Acme", location: "Pune", experience: "3-5 Yrs", salary: "12-18 Lacs PA", url: "https://example.com/j1", applyType: "company_site" },
    { id: "j2", site: "naukri", title: "Frontend Engineer", company: "Globex", location: "Pune", experience: "4-6 Yrs", salary: "Not disclosed", url: "https://example.com/j2", applyType: "direct" },
  ],
});
b = await say("Help me apply to the Globex job");
check("prep stored for the right job, nothing applied", b?.jobPrep?.jobId === "j2" && /not applied|haven't applied/i.test(b.spokenResponse), b);

console.log("\n== Garbage in ==");
b = await say("um");
check("noise asks again", /didn't catch/i.test(b?.spokenResponse ?? ""), b);

console.log(failed ? `\n${failed} CHECK(S) FAILED` : "\nLive smoke passed. Nothing real was sent, drafted or deleted.");
process.exit(failed ? 1 : 0);
