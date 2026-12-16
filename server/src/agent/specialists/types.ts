import type { FunctionDeclaration } from "@google/genai";
import type { AgentSession } from "../types.js";
import type { TasksApi } from "../../services/tasksService.js";

export interface ToolContext {
  sessionId: string;
  tasksApi: TasksApi;
}

export interface ToolOutcome {
  tool: string;
  result: unknown;
}

/**
 * One area of the assistant (email, tasks, later jobs). The router asks the model which tool to call,
 * then hands the call to whichever specialist owns that tool. Adding an area means adding one of these:
 * the router doesn't change.
 */
export interface Specialist {
  name: string;
  /** Tools the model may call. Names must be unique across specialists. */
  declarations: FunctionDeclaration[];
  /** Prompt lines this area contributes (rules plus any current state the model needs to see). */
  instructions(session: AgentSession): string[];
  handles(tool: string): boolean;
  /** Runs a tool call. Each tool validates its own arguments with zod before doing anything. */
  execute(ctx: ToolContext, tool: string, args: unknown): unknown | Promise<unknown>;
  /** The sentence the user hears for a tool result (null: nothing to add). */
  describe(tool: string, result: unknown, session: AgentSession): string | null;
  /** Extra sentences after all tool results, e.g. warnings about the current state. */
  replyNotes?(session: AgentSession): string[];
  /** Runs once after a turn's tool calls, e.g. mirroring the draft into Gmail. */
  afterTurn?(sessionId: string, outcomes: ToolOutcome[]): Promise<unknown>;
}
