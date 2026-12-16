import { toSpeech } from "./toSpeech";

describe("toSpeech", () => {
  it("leaves short replies alone and strips markdown", () => {
    expect(toSpeech("Draft ready.")).toBe("Draft ready.");
    expect(toSpeech("**Sent** to `a@b.com`")).toBe("Sent to a@b.com");
  });

  it("shortens a long reply at a sentence boundary and points to the screen", () => {
    const long = "Here is your draft. " + "Dear sir, I would like to request leave tomorrow for a family function. ".repeat(6);
    const spoken = toSpeech(long);
    expect(spoken.length).toBeLessThan(260);
    expect(spoken.startsWith("Here is your draft.")).toBe(true);
    expect(spoken.endsWith("The full text is on screen.")).toBe(true);
  });

  it("handles one huge sentence with no punctuation", () => {
    const spoken = toSpeech("word ".repeat(200));
    expect(spoken.length).toBeLessThan(260);
    expect(spoken).toMatch(/on screen\.$/);
  });

  it("returns empty for empty input", () => {
    expect(toSpeech("  ")).toBe("");
  });
});
