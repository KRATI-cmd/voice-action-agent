import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log, maskEmails, redact, timed } from "./logger";

describe("redaction", () => {
  it("masks email addresses inside text", () => {
    expect(maskEmails("send to rahul@example.com and priya.k@corp.io")).toBe("send to r***@example.com and p***@corp.io");
  });

  it("replaces sensitive fields and never leaks them", () => {
    const out = JSON.stringify(redact({
      sessionId: "s1", body: "Dear Rahul, here is my salary", access_token: "ya29.SECRET", refresh_token: "1//SECRET",
      "x-access-key": "KEY123", prompt: "email my boss", nested: { authorization: "Bearer SECRET", note: "mail me at me@x.com" },
    }));
    for (const secret of ["salary", "SECRET", "KEY123", "email my boss", "me@x.com"]) expect(out).not.toContain(secret);
    expect(out).toContain("s1");
    expect(out).toContain("m***@x.com");
  });

  it("keeps useful fields like ids and durations", () => {
    expect(redact({ sessionId: "s1", durationMs: 42, draftId: "d1" })).toEqual({ sessionId: "s1", durationMs: 42, draftId: "d1" });
  });
});

describe("log output", () => {
  let lines: string[];
  beforeEach(() => {
    process.env.LOG_LEVEL = "info";
    lines = [];
    vi.spyOn(console, "log").mockImplementation((l) => void lines.push(String(l)));
    vi.spyOn(console, "warn").mockImplementation((l) => void lines.push(String(l)));
  });
  afterEach(() => { process.env.LOG_LEVEL = "silent"; vi.restoreAllMocks(); });

  it("writes one JSON object per line", () => {
    log.info("hello", { sessionId: "s1" });
    expect(JSON.parse(lines[0])).toMatchObject({ level: "info", event: "hello", sessionId: "s1" });
  });

  it("timed() logs duration and outcome, and rethrows failures", async () => {
    await timed("step", { sessionId: "s1" }, async () => 1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: "step", ok: true });
    expect(typeof JSON.parse(lines[0]).durationMs).toBe("number");

    await expect(timed("step2", {}, async () => { throw new Error("nope for a@b.com"); })).rejects.toThrow("nope");
    const failed = JSON.parse(lines[1]);
    expect(failed).toMatchObject({ event: "step2", ok: false });
    expect(JSON.stringify(failed)).not.toContain("a@b.com");
  });

  it("respects LOG_LEVEL", () => {
    process.env.LOG_LEVEL = "error";
    log.info("quiet");
    expect(lines).toHaveLength(0);
  });
});
