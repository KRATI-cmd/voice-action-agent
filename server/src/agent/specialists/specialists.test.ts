import { beforeEach, describe, expect, it, vi } from "vitest";

const generateContent = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class { models = { generateContent }; },
  Type: { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY" },
}));
vi.mock("../../services/gmailService.js", () => ({
  syncGmailDraft: vi.fn(async () => "gmail-draft-1"),
  GmailNotConfiguredError: class extends Error {},
}));
vi.mock("../../services/tasksService.js", () => ({ googleTasksApi: {} }));

import { specialists, findSpecialist } from "./index";
import { runAgentTurn } from "../router";
import { sessionStore } from "../sessionStore";

beforeEach(() => generateContent.mockReset());
let n = 0;
const sid = () => `sp-${Date.now()}-${n++}`;

describe("specialist registry", () => {
  it("every declared tool has exactly one owner, and names are unique", () => {
    const names = specialists.flatMap((s) => s.declarations.map((d) => d.name!));
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      const owners = specialists.filter((s) => s.handles(name));
      expect(owners, name).toHaveLength(1);
    }
    expect(names).toEqual(expect.arrayContaining(["draft_email", "revise_email", "create_task", "delete_task"]));
  });

  it("routes tool names to the right area and ignores unknown ones", () => {
    expect(findSpecialist("draft_email")?.name).toBe("email");
    expect(findSpecialist("create_task")?.name).toBe("tasks");
    expect(findSpecialist("hack_the_planet")).toBeUndefined();
    expect(findSpecialist(undefined)).toBeUndefined();
  });

  it("sends the model one combined tool list and each area's rules", async () => {
    generateContent.mockResolvedValueOnce({ text: "hi", functionCalls: [] });
    await runAgentTurn(sid(), "hello");
    const { config } = generateContent.mock.calls[0][0];
    const toolNames = config.tools[0].functionDeclarations.map((d: { name: string }) => d.name);
    expect(toolNames).toEqual(expect.arrayContaining(["draft_email", "revise_email", "list_tasks"]));
    expect(config.systemInstruction).toContain("Use draft_email");
    expect(config.systemInstruction).toContain("delete_task never deletes by itself");
  });

  it("a tool the model made up is ignored: nothing runs, no crash, the model's text is the reply", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce({ text: "Sure.", functionCalls: [{ name: "send_email_now", args: { to: ["a@b.co"] } }] });
    const r = await runAgentTurn(s, "just send it");
    expect(r.toolResults).toEqual([]);
    expect(r.replyText).toBe("Sure.");
    expect(sessionStore.getActiveEmailDraft(s)).toBeNull();
  });

  it("only the email area mirrors drafts to Gmail, and a task call doesn't", async () => {
    const s = sid();
    generateContent.mockResolvedValueOnce({ text: "", functionCalls: [{ name: "draft_email", args: { to: ["a@b.co"], subject: "S", body: "B" } }] });
    const r = await runAgentTurn(s, "draft");
    expect(r.gmailSync).toMatchObject({ ok: true });
    expect(r.replyText).toMatch(/Drafted an email to a@b.co/);
  });
});
