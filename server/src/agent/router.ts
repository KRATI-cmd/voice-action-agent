import type { Content } from "@google/genai";
import { sessionStore } from "./sessionStore.js";
import type { AgentSession } from "./types.js";
import { specialists, findSpecialist, type ToolOutcome } from "./specialists/index.js";
import { cleanTranscript, hasSpeech } from "./transcript.js";
import { withSessionLock } from "./sessionLock.js";
import { generateWithRetry } from "./modelClient.js";
import { friendlyError } from "./userErrors.js";
import { log, timed } from "../logger.js";
import { googleTasksApi, type TasksApi } from "../services/tasksService.js";

// Kept here so existing imports (the HTTP layer) don't change.
export { syncActiveDraftToGmail } from "./specialists/index.js";

/** Tell the user what actually happened, instead of a generic "draft updated". */
function buildReplyText(modelText: string | undefined, toolResults: ToolOutcome[], session: AgentSession): string {
  const parts: string[] = [];
  for (const { tool, result } of toolResults) {
    const line = findSpecialist(tool)?.describe(tool, result, session);
    if (line) parts.push(line);
  }
  for (const sp of specialists) parts.push(...(sp.replyNotes?.(session) ?? []));
  const text = modelText?.trim();
  if (text && !parts.length) return text;
  return parts.join(" ") || text || "How would you like to proceed?";
}

/** One turn at a time per session: overlapping transcripts queue up and run in order. */
export function runAgentTurn(sessionId: string, rawPrompt: string, tasksApi: TasksApi = googleTasksApi) {
  return withSessionLock(sessionId, () => timed("turn", { sessionId }, () => runAgentTurnUnlocked(sessionId, rawPrompt, tasksApi)));
}

async function runAgentTurnUnlocked(sessionId: string, rawPrompt: string, tasksApi: TasksApi) {
  const session = sessionStore.getOrCreate(sessionId);
  const userPrompt = cleanTranscript(rawPrompt);
  // Nothing sayable (silence, "um", noise symbols): ask again rather than let the model guess an intent.
  if (!hasSpeech(rawPrompt)) {
    return { sessionId, replyText: "I didn't catch that. Could you say it again?", toolResults: [] as ToolOutcome[], activeEmailDraft: sessionStore.getActiveEmailDraft(sessionId), gmailSync: null, pendingAction: sessionStore.getPendingAction(sessionId) };
  }
  const today = new Date();
  const todayText = `${today.toLocaleDateString("en-CA")} (${today.toLocaleDateString("en-US", { weekday: "long" })})`;

  const systemInstruction = [
    "You are a concise, reliable voice-to-action assistant.",
    `Today's date is ${todayText}. Use it to turn "tomorrow", "next Friday" etc. into YYYY-MM-DD for task due dates.`,
    "Route each request to ONE area: email (draft_email, revise_email), tasks/reminders (create_task, list_tasks, complete_task, delete_task), jobs (set_job_criteria, search_jobs, prepare_job_application), or just answer in plain text. 'Remind me to…' and 'add a task…' are tasks, not emails.",
    "If the user corrects themselves mid-sentence ('no wait', 'scratch that', 'I mean', 'sorry, make that'), act on the corrected version only.",
    ...specialists.flatMap((sp) => sp.instructions(session)),
  ].filter(Boolean).join("\n\n");

  const contents: Content[] = [
    {
      role: "user",
      parts: [{ text: userPrompt }],
    },
  ];

  const response = await generateWithRetry({
    contents,
    config: {
      systemInstruction,
      temperature: 0.2,
      tools: [{ functionDeclarations: specialists.flatMap((sp) => sp.declarations) }],
    },
  });

  const functionCalls = response.functionCalls ?? [];
  const toolResults: ToolOutcome[] = [];

  for (const call of functionCalls) {
    const owner = findSpecialist(call.name);
    if (!owner) {
      log.warn("unknown_tool", { tool: call.name }); // the model invented a tool: ignore it rather than guess
      continue;
    }
    // One tool failing must not lose the others' results or turn the whole turn into an error.
    try {
      toolResults.push({ tool: call.name!, result: await owner.execute({ sessionId, tasksApi }, call.name!, call.args) });
    } catch (error) {
      log.error("tool_failed", { sessionId, tool: call.name, error });
      toolResults.push({ tool: call.name!, result: { ok: false, error: friendlyError(error).message, message: friendlyError(error).message } });
    }
  }

  // Each specialist may follow up once per turn (e.g. email mirrors the draft into Gmail).
  let gmailSync: unknown = null;
  for (const sp of specialists) {
    const extra = await sp.afterTurn?.(sessionId, toolResults);
    if (sp.name === "email") gmailSync = extra ?? null;
  }

  const updatedDraft = sessionStore.getActiveEmailDraft(sessionId);

  return {
    sessionId,
    replyText: buildReplyText(toolResults.length ? undefined : response.text, toolResults, sessionStore.getOrCreate(sessionId)),
    toolResults,
    activeEmailDraft: updatedDraft,
    gmailSync,
    pendingAction: sessionStore.getPendingAction(sessionId),
  };
}