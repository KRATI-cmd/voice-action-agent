import { Type, type FunctionDeclaration } from "@google/genai";
import { contactStore } from "../contacts.js";
import { sessionStore } from "../sessionStore.js";
import { executeDraftEmail, executeReviseEmail, invalidRecipients } from "../emailTools.js";
import { timed } from "../../logger.js";
import { syncGmailDraft, GmailNotConfiguredError } from "../../services/gmailService.js";
import type { Specialist } from "./types.js";

const draftEmailDeclaration: FunctionDeclaration = {
  name: "draft_email",
  description: "Create a brand-new email draft when starting a fresh email and no active draft matches the request.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      to: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Recipient email addresses or names/roles if exact address is not yet given." },
      cc: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Optional CC recipients." },
      subject: { type: Type.STRING, description: "Clear, concise email subject line." },
      body: { type: Type.STRING, description: "Complete email body text." },
    },
    required: ["to", "subject", "body"],
  },
};

const reviseEmailDeclaration: FunctionDeclaration = {
  name: "revise_email",
  description: "Modify the currently active email draft in the session (e.g., shorten it, change tone, update time, or add recipients).",
  parameters: {
    type: Type.OBJECT,
    properties: {
      to: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Updated recipient list if changing recipients." },
      cc: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Updated CC list if changing CC." },
      subject: { type: Type.STRING, description: "Updated subject line if changing the subject." },
      body: { type: Type.STRING, description: "Full revised email body text incorporating the requested changes." },
      changeSummary: { type: Type.STRING, description: "Short summary of what changed in this revision." },
    },
    required: ["changeSummary"],
  },
};

/** Mirrors the session's active draft into Gmail. A Gmail failure is reported but never fails the caller. */
export async function syncActiveDraftToGmail(sessionId: string) {
  const draft = sessionStore.getActiveEmailDraft(sessionId);
  if (!draft) return null;
  try {
    const gmailDraftId = await timed("gmail_sync", { sessionId, draftId: draft.id, revisionCount: draft.revisionCount }, () => syncGmailDraft(draft));
    sessionStore.setActiveEmailDraft(sessionId, { ...draft, gmailDraftId });
    return { ok: true as const, gmailDraftId };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // (failure already logged by timed())
    return { ok: false as const, error: msg, notConfigured: error instanceof GmailNotConfiguredError };
  }
}

const TOOLS = new Set(["draft_email", "revise_email"]);

export const emailSpecialist: Specialist = {
  name: "email",
  declarations: [draftEmailDeclaration, reviseEmailDeclaration],
  handles: (tool) => TOOLS.has(tool),

  instructions(session) {
    const d = session.activeEmailDraft;
    return [
      "Use draft_email when creating a new email draft.",
      "Use revise_email whenever the user asks to edit, shorten, rephrase, or update the active email draft.",
      "When a revision changes a detail that also appears in the subject (time, date, topic), update the subject too so it stays consistent with the body.",
      "Email addresses dictated by voice are often misheard or spelled out letter by letter (e.g. \"j o s h i at gmail dot com\"). Assemble them into one lowercase address with no spaces; never invent a domain or guess missing letters. If an address is unclear, keep what the user said and tell them to check it.",
      contactStore.spokenNames().length
        ? `Saved contacts the user may refer to by name (addresses are filled in by the app): ${contactStore.spokenNames().join(", ")}. When the user names one, put the name exactly as they said it in to/cc; do not invent an address. After drafting, say who you resolved the recipient to and ask them to correct it if wrong.`
        : "",
      "Never send an email automatically; only prepare or revise the draft. You have no tool that sends. If the user asks to send, tell them to press Confirm & Send on the draft card or say \"yes, send it\".",
      "If the active draft's status is sent, it can no longer be revised; use draft_email for any new email.",
      d
        ? [
            // Plain text, not JSON: JSON escapes newlines as \n and the model copies them back literally.
            "Current activeEmailDraft in session:",
            `To: ${d.to.join(", ")}`,
            `Cc: ${d.cc.join(", ") || "(none)"}`,
            `Subject: ${d.subject}`,
            `Revision: ${d.revisionCount}`,
            `Status: ${d.status}`,
            "Body:",
            "<<<",
            d.body,
            ">>>",
            "When revising, write the body with real line breaks, never escaped \\n sequences.",
          ].join("\n")
        : "Current activeEmailDraft in session: none",
    ];
  },

  execute({ sessionId }, tool, args) {
    return tool === "draft_email" ? executeDraftEmail(sessionId, args) : executeReviseEmail(sessionId, args);
  },

  describe(tool, result, session) {
    const r = result as { ok?: boolean; error?: string; changeSummary?: string };
    if (r.ok === false) return r.error || "That change couldn't be applied.";
    if (tool === "revise_email") return `Updated: ${r.changeSummary || "draft revised"}.`;
    return `Drafted an email to ${session.activeEmailDraft?.to.join(", ")}.`;
  },

  replyNotes(session) {
    const bad = session.activeEmailDraft ? invalidRecipients(session.activeEmailDraft) : [];
    return bad.length
      ? [`I don't have a valid email address for: ${bad.join(", ")}. Voice often mishears addresses, so tap Edit on the card and type them.`]
      : [];
  },

  async afterTurn(sessionId, outcomes) {
    const changed = outcomes.some((o) => TOOLS.has(o.tool) && (o.result as { ok?: boolean })?.ok);
    return changed ? syncActiveDraftToGmail(sessionId) : null;
  },
};

