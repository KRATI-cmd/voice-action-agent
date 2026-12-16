import { describe, expect, it } from "vitest";
import { CriteriaStore } from "./criteriaStore";
import { criteriaPatchSchema } from "./types";

describe("CriteriaStore", () => {
  it("starts empty and merges patches without losing other fields", () => {
    const s = new CriteriaStore();
    expect(s.get()).toEqual({ keywords: "", location: "", experienceYears: null, minSalaryLakhs: null, postedWithinDays: null, hideApplied: true });
    s.update({ keywords: "react developer", location: "Pune" });
    s.update({ minSalaryLakhs: 15 });
    expect(s.get()).toMatchObject({ keywords: "react developer", location: "Pune", experienceYears: null, minSalaryLakhs: 15 });
  });

  it("null clears a numeric field, clear() resets everything", () => {
    const s = new CriteriaStore();
    s.update({ experienceYears: 3, minSalaryLakhs: 10 });
    s.update({ minSalaryLakhs: null });
    expect(s.get().minSalaryLakhs).toBeNull();
    expect(s.get().experienceYears).toBe(3);
    s.clear();
    expect(s.get().experienceYears).toBeNull();
  });

  it("rejects nonsense values and keeps the old criteria", () => {
    const s = new CriteriaStore();
    s.update({ keywords: "qa" });
    expect(() => s.update({ experienceYears: -2 })).toThrow();
    expect(() => s.update({ minSalaryLakhs: 100000 })).toThrow();
    expect(s.get().keywords).toBe("qa");
  });

  it("trims text", () => {
    const s = new CriteriaStore();
    expect(s.update({ keywords: "  data analyst  " }).keywords).toBe("data analyst");
  });
});

describe("criteriaPatchSchema", () => {
  it("only contains the fields that were given (no defaults sneaking in)", () => {
    expect(criteriaPatchSchema.parse({ minSalaryLakhs: 20 })).toEqual({ minSalaryLakhs: 20 });
    expect(criteriaPatchSchema.parse({})).toEqual({});
  });
});

describe("new criteria fields", () => {
  it("posted-within must be 1-30 whole days; hideApplied defaults on", () => {
    const s = new CriteriaStore();
    expect(s.get().hideApplied).toBe(true);
    expect(s.update({ postedWithinDays: 1 }).postedWithinDays).toBe(1);
    expect(() => s.update({ postedWithinDays: 0 })).toThrow();
    expect(() => s.update({ postedWithinDays: 1.5 })).toThrow();
    expect(s.update({ hideApplied: false }).hideApplied).toBe(false);
  });
});
