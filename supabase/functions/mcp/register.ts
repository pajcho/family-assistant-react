// supabase/functions/mcp/register.ts
//
// How a tool is registered: its texts, its annotations, and what the AI app
// gets when it answers, refuses or fails.

import type { McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import type { z } from "npm:zod@4.6.7";

import { errorResult, okResult, ToolError, type ToolResult } from "../_shared/mcp/results.ts";
import {
  READ_TOOL_TEXTS,
  type ReadToolName,
  type ToolText,
  UNAVAILABLE,
  WRITE_TOOL_TEXTS,
  type WriteToolName,
} from "../_shared/mcp/texts.ts";
import { type Deps, errorName } from "./db.ts";

const READ_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false };
/** A write that adds a new record: nothing existing changes. */
const ADD_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
/** A write that changes what is already there. */
const CHANGE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
/** OpenAI's half of the "Update access" trigger: the tool needs an OAuth token. */
const TOOL_META = { securitySchemes: [{ type: "oauth2", scopes: [] }] };

export function readTool<S extends z.ZodObject>(
  server: McpServer,
  deps: Deps,
  name: ReadToolName,
  inputSchema: S,
  run: (familyId: string, args: z.infer<S>) => Promise<unknown>,
): void {
  registerTool(server, deps, name, READ_TOOL_TEXTS[name], READ_ANNOTATIONS, inputSchema, run);
}

/** A write tool: an add, or a change to what is already there. */
export function writeTool<S extends z.ZodObject>(
  server: McpServer,
  deps: Deps,
  name: WriteToolName,
  kind: "add" | "change",
  inputSchema: S,
  run: (familyId: string, args: z.infer<S>) => Promise<unknown>,
): void {
  const annotations = kind === "add" ? ADD_ANNOTATIONS : CHANGE_ANNOTATIONS;
  registerTool(server, deps, name, WRITE_TOOL_TEXTS[name], annotations, inputSchema, run);
}

/**
 * Registers one tool. Its answer is the JSON `run` returns; a ToolError
 * becomes the refusal the AI app reads (English to fix its call by, or a
 * Serbian MemberRefusal for the member), and anything else is logged by name
 * only and answered with UNAVAILABLE, so no database detail reaches the AI
 * app.
 */
function registerTool<S extends z.ZodObject>(
  server: McpServer,
  deps: Deps,
  name: string,
  text: ToolText,
  annotations: typeof READ_ANNOTATIONS | typeof ADD_ANNOTATIONS,
  inputSchema: S,
  run: (familyId: string, args: z.infer<S>) => Promise<unknown>,
): void {
  // The SDK types the callback from the schema's type, which a generic `S`
  // leaves unresolved: register the schema as a plain object schema, and give
  // `run` its own type back with the cast below. Strict, so that an argument
  // the tool does not have is an error the AI app can fix, not a text that is
  // silently not saved.
  const schema: z.ZodObject = inputSchema.strict();
  server.registerTool(
    name,
    {
      title: text.title,
      description: text.description,
      inputSchema: schema,
      annotations,
      _meta: TOOL_META,
    },
    async (args): Promise<ToolResult> => {
      // Unreachable: a tool call passes the switch only with the family found.
      if (!deps.familyId) return errorResult(UNAVAILABLE);
      try {
        return okResult(await run(deps.familyId, args as z.infer<S>));
      } catch (error) {
        if (error instanceof ToolError) return errorResult(error.message);
        console.error(`mcp: ${name} failed`, errorName(error));
        return errorResult(UNAVAILABLE);
      }
    },
  );
}
