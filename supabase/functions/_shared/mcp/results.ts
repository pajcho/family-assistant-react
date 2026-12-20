// supabase/functions/_shared/mcp/results.ts
//
// The two shapes a tool answers with (plan 019, 6.5): one text block holding
// the JSON, with no `structuredContent` and no `outputSchema`, or a refusal
// with `isError`. A tool throws `ToolError` for anything the AI app can fix on
// its own (a bad date, an unknown name); the shell turns it into a refusal.

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** An English message the AI app reads and fixes its call by. */
export class ToolError extends Error {}

export function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 1) }] };
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
