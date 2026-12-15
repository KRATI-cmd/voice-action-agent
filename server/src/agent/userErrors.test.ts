import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { friendlyError } from "./userErrors";
import { executeDraftEmail, executeReviseEmail } from "./emailTools";

const RAW_JSON = '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}';

describe("friendlyError: short, safe, no internals", () => {
  it.each([
    [{ status: 503, message: RAW_JSON }, "busy"],
    [{ status: 429, message: "quota" }, "busy"],
    [new Error("timed out after 15000ms (no response)"), "timeout"],
    [new ZodError([]), "not_understood"],
    [{ status: 403, message: "forbidden" }, "unavailable"],
    [new Error("ECONNRESET at Socket.onerror (node:net:123)"), "unknown"],
  ])("%#", (error, code) => {
    const f = friendlyError(error);
    expect(f.code).toBe(code);
    expect(f.message.length).toBeLessThan(160);
    expect(f.message).not.toMatch(/\{|\}|node:|at \w+\.|stack|ECONN|UNAVAILABLE|\d{3}\b/);
  });

  it("passes through our own actionable setup messages", () => {
    const e = Object.assign(new Error("Gmail sign-in expired or was revoked. Reconnect: open http://localhost:3001/auth/google on the server PC."), { name: "GmailNotConfiguredError" });
    expect(friendlyError(e)).toMatchObject({ code: "auth_expired", message: e.message });
    const t = new Error("Google Tasks permission hasn't been granted yet. Reconnect Google at http://localhost:3001/auth/google on the server PC.");
    expect(friendlyError(t).code).toBe("gmail_setup");
  });
});

describe("partial voice input becomes a question, not a validation error", () => {
  it("asks who it should go to", () => {
    const r = executeDraftEmail("ue-1", { subject: "Hi", body: "Hello" }) as { ok: boolean; error: string };
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/who should it go to/);
    expect(r.error).not.toMatch(/Invalid arguments|zod/i);
  });

  it("asks for everything that's missing, in one sentence", () => {
    const r = executeDraftEmail("ue-2", { to: ["a@b.com"] }) as { error: string };
    expect(r.error).toMatch(/subject/);
    expect(r.error).toMatch(/what it should say/);
  });

  it("asks what to change when a revision has no content", () => {
    executeDraftEmail("ue-3", { to: ["a@b.com"], subject: "s", body: "b" });
    const r = executeReviseEmail("ue-3", {}) as { error: string };
    expect(r.error).toMatch(/what you'd like to change/);
  });
});
