import { describe, expect, it } from "vitest";
import { cleanTranscript } from "./transcript";

describe("cleanTranscript", () => {
  it.each([
    ["um, uh, remind me to call the bank", "remind me to call the bank"],
    ["draft an email to to rahul", "draft an email to rahul"],
    ["send it, hmm, to Priya", "send it, to Priya"],
    ["Erm... make the subject shorter", "make the subject shorter"],
  ])("%s -> %s", (raw, expected) => {
    expect(cleanTranscript(raw)).toBe(expected);
  });

  it("keeps meaningful words intact, including self-corrections for the model to interpret", () => {
    const s = "send it to Rahul, no wait, I mean Priya";
    expect(cleanTranscript(s)).toBe(s);
    expect(cleanTranscript("Actually make that 5 PM")).toBe("Actually make that 5 PM");
  });

  it("does not eat words that merely contain a filler", () => {
    expect(cleanTranscript("the human summit")).toBe("the human summit");
  });

  it("never returns an empty prompt", () => {
    expect(cleanTranscript("um uh")).toBe("um uh");
  });
});
