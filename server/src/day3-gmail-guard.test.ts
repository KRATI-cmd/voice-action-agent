import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { google } from "googleapis";
import {
  EmailDraftSchema,
  executeSendWithGuard,
  syncGmailDraft,
  withBackoff,
  type EmailDraft,
} from "./day3-gmail-guard";

type AuthClient = InstanceType<typeof google.auth.OAuth2>;

function createMockGmailClient() {
  const draftsCreate = vi.fn();
  const draftsUpdate = vi.fn();
  const draftsSend = vi.fn();

  const authClient = {
    users: {
      drafts: {
        create: draftsCreate,
        update: draftsUpdate,
        send: draftsSend,
      },
    },
  } as unknown as AuthClient;

  return {
    authClient,
    draftsCreate,
    draftsUpdate,
    draftsSend,
  };
}

describe("Day 3 Voice Action Agent — Backoff, Draft Sync & Send Guard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0); // Deterministic backoff delays
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("withBackoff (503 retry behavior)", () => {
    it("retries transient 503 errors with exponential backoff and succeeds", async () => {
      const fn = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce({ status: 503, message: "Model overloaded" })
        .mockRejectedValueOnce({ code: 503, message: "Temporary unavailable" })
        .mockResolvedValueOnce("Revised email body");

      const promise = withBackoff(fn, 4, 400);

      // Attempt 1 fails immediately -> waits 400ms (400 * 2^0 + 0)
      await vi.advanceTimersByTimeAsync(399);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fn).toHaveBeenCalledTimes(2);

      // Attempt 2 fails -> waits 800ms (400 * 2^1 + 0)
      await vi.advanceTimersByTimeAsync(800);
      expect(fn).toHaveBeenCalledTimes(3);

      await expect(promise).resolves.toBe("Revised email body");
    });

    it("throws immediately on non-transient 400 errors without retrying", async () => {
      const badRequest = { status: 400, message: "Invalid schema" };
      const fn = vi.fn<() => Promise<string>>().mockRejectedValueOnce(badRequest);

      await expect(withBackoff(fn, 4, 400)).rejects.toEqual(badRequest);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("throws after exhausting maxRetries on persistent 503 errors", async () => {
      const persistent503 = { status: 503, message: "Still overloaded" };
      const fn = vi.fn<() => Promise<string>>().mockRejectedValue(persistent503);

      const promise = withBackoff(fn, 2, 200);
      const assertion = expect(promise).rejects.toEqual(persistent503);

      await vi.advanceTimersByTimeAsync(200); // retry 1
      await vi.advanceTimersByTimeAsync(400); // retry 2 (exhausted)

      await assertion;
      expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
    });
  });

  describe("syncGmailDraft (create vs. update)", () => {
    it("creates a new Gmail draft when draftId is absent", async () => {
      const { authClient, draftsCreate, draftsUpdate } = createMockGmailClient();
      draftsCreate.mockResolvedValueOnce({
        data: { id: "draft_101", message: { threadId: "thread_9" } },
      });

      const parsed = EmailDraftSchema.parse({
        to: "team@example.com",
        subject: "Sprint Update",
        body: "Initial voice draft.",
      });

      const synced = await syncGmailDraft(authClient, parsed);

      expect(draftsCreate).toHaveBeenCalledTimes(1);
      expect(draftsUpdate).not.toHaveBeenCalled();
      expect(synced.draftId).toBe("draft_101");
      expect(synced.threadId).toBe("thread_9");
    });

    it("updates the existing Gmail draft in place when draftId is present", async () => {
      const { authClient, draftsCreate, draftsUpdate } = createMockGmailClient();
      draftsUpdate.mockResolvedValueOnce({
        data: { id: "draft_101", message: { threadId: "thread_9" } },
      });

      const existingDraft: EmailDraft = {
        draftId: "draft_101",
        threadId: "thread_9",
        to: "team@example.com",
        subject: "Sprint Update",
        body: "Shortened voice-revised draft.",
      };

      const synced = await syncGmailDraft(authClient, existingDraft);

      expect(draftsUpdate).toHaveBeenCalledTimes(1);
      expect(draftsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "me",
          id: "draft_101",
        })
      );
      expect(draftsCreate).not.toHaveBeenCalled();
      expect(synced.body).toBe("Shortened voice-revised draft.");
    });
  });

  describe("executeSendWithGuard (HITL approval gate)", () => {
    const draft: EmailDraft = {
      draftId: "draft_101",
      to: "manager@example.com",
      subject: "Leave Request",
      body: "Requesting leave for tomorrow.",
    };

    it("blocks sending and returns awaiting_confirmation when unconfirmed", async () => {
      const { authClient, draftsSend } = createMockGmailClient();

      const result = await executeSendWithGuard(authClient, draft, false);

      expect(draftsSend).not.toHaveBeenCalled();
      expect(result.status).toBe("awaiting_confirmation");
      expect(result.draftId).toBe("draft_101");
    });

    it("returns an error without calling Gmail API when no active draft exists", async () => {
      const { authClient, draftsSend } = createMockGmailClient();

      const result = await executeSendWithGuard(authClient, undefined, true);

      expect(draftsSend).not.toHaveBeenCalled();
      expect(result.status).toBe("error");
    });

    it("sends the draft only after explicit user confirmation", async () => {
      const { authClient, draftsSend } = createMockGmailClient();
      draftsSend.mockResolvedValueOnce({ data: { id: "msg_555" } });

      const result = await executeSendWithGuard(authClient, draft, true);

      expect(draftsSend).toHaveBeenCalledTimes(1);
      expect(draftsSend).toHaveBeenCalledWith({
        userId: "me",
        requestBody: { id: "draft_101" },
      });
      expect(result).toEqual({
        status: "sent",
        messageId: "msg_555",
        to: "manager@example.com",
      });
    });
  });
});
