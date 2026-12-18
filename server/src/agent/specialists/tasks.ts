import { taskDeclarations, TASK_TOOL_NAMES, executeTaskTool } from "../taskTools.js";
import type { Specialist } from "./types.js";

export const tasksSpecialist: Specialist = {
  name: "tasks",
  declarations: taskDeclarations,
  handles: (tool) => TASK_TOOL_NAMES.has(tool),

  instructions(session) {
    return [
      "delete_task never deletes by itself: it asks the user to confirm. Never claim something was deleted. If the user is just chatting or asking a question, answer briefly without calling a tool.",
      session.pendingAction ? `There is an unconfirmed request waiting for the user: ${session.pendingAction.kind === "apply_job" ? "apply to" : "delete the task"} "${session.pendingAction.title}". Do not repeat it.` : "",
    ];
  },

  execute({ sessionId, tasksApi }, tool, args) {
    return executeTaskTool(sessionId, tool, args, tasksApi);
  },

  describe(_tool, result) {
    const r = result as { ok?: boolean; message?: string };
    return r.message || (r.ok === false ? "That task action failed." : "Done.");
  },
};
