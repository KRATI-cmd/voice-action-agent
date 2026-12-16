import { describe, expect, it } from "vitest";
import { ECHO_WINDOW_MS, TAIL_MS, isEcho, micDelay, shouldDropAsEcho } from "./echoGuard";

const spoken = "Delete the task Call the dentist? Say confirm or cancel.";

describe("echo guard", () => {
  it("recognises the agent's own words coming back through the mic", () => {
    expect(isEcho("delete the task call the dentist say confirm or cancel", spoken)).toBe(true);
    expect(isEcho("delete the task call the dentist", spoken)).toBe(true);
  });
  it("never treats short real answers as echo", () => {
    expect(isEcho("cancel", spoken)).toBe(false);
    expect(isEcho("yes confirm", spoken)).toBe(false);
  });
  it("lets through a different sentence that shares a few words", () => {
    expect(isEcho("remind me to call the bank tomorrow", spoken)).toBe(false);
  });
  it("drops echoes only soon after speech ended", () => {
    const heard = "delete the task call the dentist";
    expect(shouldDropAsEcho(heard, spoken, 1000, 1000 + 500)).toBe(true);
    expect(shouldDropAsEcho(heard, spoken, 1000, 1000 + ECHO_WINDOW_MS + 1)).toBe(false);
    expect(shouldDropAsEcho(heard, "", 1000, 1500)).toBe(false);
  });
  it("waits out the tail of the speaker before the mic opens", () => {
    expect(micDelay(null, 5000, false)).toBe(0);
    expect(micDelay(5000, 5100, false)).toBe(TAIL_MS - 100);
    expect(micDelay(5000, 9000, false)).toBe(0);
    expect(micDelay(null, 5000, true)).toBe(TAIL_MS); // barge-in: cut the speech, then wait for it to die away
  });
});
