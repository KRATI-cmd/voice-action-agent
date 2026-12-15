// Drives the real /api/session/:id/* routes over HTTP on a throwaway port with in-memory sessions.
// Seeds the draft directly (no Gemini) and never sends mail: it stops at approval / cancel / refusals.
process.env.PORT = "3055";
process.env.SESSION_STORE_PATH = "";
process.env.LOG_LEVEL = "silent";
const { executeDraftEmail } = await import("../src/agent/emailTools.js");
await import("../src/index.js");
await new Promise((r) => setTimeout(r, 800));

const base = "http://localhost:3055";
const sid = "e2e-" + Date.now();
const post = async (p: string, body: unknown) => {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
let failed = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failed++;
};

let s = await (await fetch(`${base}/api/session/${sid}`)).json() as any;
check("fresh session is idle", s.phase === "idle" && s.activeDraft === null && "naukriOutput" in s, s);

executeDraftEmail(sid, { to: ["boss@example.com"], subject: "Leave", body: "Leave tomorrow." });
s = await (await fetch(`${base}/api/session/${sid}`)).json();
check("draft shows as drafting", s.phase === "drafting" && s.activeDraft.subject === "Leave", s);

let r = await post(`/api/session/${sid}/confirm`, { decision: "approve", target: "send", confirm: true, draftId: s.activeDraft.id, revisionCount: 0 });
check("button send without approval card is refused (409)", r.status === 409 && r.body.phase === "drafting", r);

r = await post(`/api/session/${sid}/confirm`, { decision: "approve", target: "send", draftId: s.activeDraft.id, revisionCount: 0 });
check("approve without confirm:true is refused (400)", r.status === 400, r);

r = await post(`/api/session/${sid}/turn`, { prompt: "send it" });
check("voice 'send it' -> awaiting_send_approval, not sent", r.status === 200 && r.body.phase === "awaiting_send_approval" && r.body.activeDraft.status === "draft", r);
check("spoken response asks for confirmation", /Say yes, send it|Confirm/i.test(r.body.spokenResponse), r.body.spokenResponse);

s = await (await fetch(`${base}/api/session/${sid}`)).json();
check("state restored by GET shows approval phase", s.phase === "awaiting_send_approval", s);

r = await post(`/api/session/${sid}/turn`, { prompt: "no, cancel" });
check("voice cancel -> drafting", r.body.phase === "drafting", r);

r = await post(`/api/session/${sid}/request-send`, { draftId: s.activeDraft.id, revisionCount: 0 });
check("button request-send -> awaiting_send_approval", r.body.phase === "awaiting_send_approval", r);

r = await post(`/api/session/${sid}/confirm`, { decision: "cancel", target: "send" });
check("button Cancel -> drafting", r.body.phase === "drafting" && r.body.activeDraft.status === "draft", r);

r = await post(`/api/session/${sid}/request-send`, { draftId: s.activeDraft.id, revisionCount: 7 });
check("stale revision can't open approval (409)", r.status === 409, r);

r = await post(`/api/session/${sid}/turn`, { prompt: "" });
check("empty prompt rejected (400)", r.status === 400, r);

console.log(failed ? `\n${failed} FAILED` : "\nAll live session checks passed (nothing was sent).");
process.exit(failed ? 1 : 0);
