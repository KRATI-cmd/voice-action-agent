import { describe, expect, it } from "vitest";
import { GmailNotConfiguredError, toGmailError } from "./gmailService";

describe("toGmailError (dead refresh token -> reconnect message)", () => {
  it("maps an invalid_grant API response to a reconnect error", () => {
    const err = toGmailError({ message: "invalid_grant", response: { data: { error: "invalid_grant" } } });
    expect(err).toBeInstanceOf(GmailNotConfiguredError);
    expect((err as Error).message).toMatch(/Reconnect/i);
    expect((err as Error).message).toContain("/auth/google");
  });

  it("maps an invalid_grant that only appears in the message", () => {
    expect(toGmailError(new Error("invalid_grant: Token has been expired or revoked."))).toBeInstanceOf(GmailNotConfiguredError);
  });

  it("leaves unrelated errors untouched", () => {
    const e = new Error("Quota exceeded");
    expect(toGmailError(e)).toBe(e);
    const http = { status: 503, message: "backend error" };
    expect(toGmailError(http)).toBe(http);
  });
});
