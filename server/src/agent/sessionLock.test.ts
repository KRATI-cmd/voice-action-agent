import { describe, expect, it } from "vitest";
import { withSessionLock } from "./sessionLock";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("withSessionLock", () => {
  it("runs operations on one session strictly in arrival order, never overlapping", async () => {
    const events: string[] = [];
    let running = 0, maxRunning = 0;
    const op = (name: string, ms: number) => withSessionLock("s1", async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      events.push(`start ${name}`); await tick(ms); events.push(`end ${name}`);
      running--;
    });
    await Promise.all([op("A", 30), op("B", 5), op("C", 1)]);
    expect(events).toEqual(["start A", "end A", "start B", "end B", "start C", "end C"]);
    expect(maxRunning).toBe(1);
  });

  it("does not block other sessions", async () => {
    const order: string[] = [];
    const slow = withSessionLock("slow", async () => { await tick(40); order.push("slow"); });
    const fast = withSessionLock("fast", async () => { order.push("fast"); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["fast", "slow"]);
  });

  it("a failing operation doesn't block or fail the ones behind it", async () => {
    const first = withSessionLock("s2", async () => { throw new Error("boom"); });
    const second = withSessionLock("s2", async () => "ok");
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("ok");
  });

  it("returns each operation's own result", async () => {
    const [a, b] = await Promise.all([withSessionLock("s3", async () => 1), withSessionLock("s3", async () => 2)]);
    expect([a, b]).toEqual([1, 2]);
  });
});
