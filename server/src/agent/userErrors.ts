// Turns any error into one short, safe sentence for the user (and for text-to-speech).
// Raw errors, JSON bodies and stack traces go to the server log only.

export interface FriendlyError {
  code: "busy" | "timeout" | "gmail_setup" | "auth_expired" | "not_understood" | "unavailable" | "unknown";
  message: string;
}

export function friendlyError(error: unknown): FriendlyError {
  const e = error as { name?: string; status?: number; code?: number | string; message?: string; issues?: unknown } | null;
  const text = `${e?.message ?? ""}`;
  const status = typeof e?.status === "number" ? e.status : typeof e?.code === "number" ? e.code : undefined;

  // Errors we wrote ourselves with a user-safe, actionable message (e.g. "Reconnect Google at …").
  if (e?.name === "GmailNotConfiguredError" || /^Gmail is not (set up|connected)|^Google Tasks|^Gmail sign-in|^Google sign-in|^The Google Tasks API/.test(text)) {
    return { code: /expired|revoked/i.test(text) ? "auth_expired" : "gmail_setup", message: text };
  }
  if (e?.name === "ZodError" || e?.issues) {
    return { code: "not_understood", message: "I didn't catch all of that. Could you say it again?" };
  }
  if (/timed out/i.test(text)) {
    return { code: "timeout", message: "That took too long. Please try again in a moment. Your draft is safe." };
  }
  if (status === 503 || status === 429 || /UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(text)) {
    return { code: "busy", message: "The assistant is busy right now. Please try again in a moment. Your draft is safe." };
  }
  if (status === 401 || status === 403) {
    return { code: "unavailable", message: "I couldn't reach the service because of a permissions problem. Check the server log." };
  }
  return { code: "unknown", message: "Something went wrong on my side. Your draft is safe, please try again." };
}
