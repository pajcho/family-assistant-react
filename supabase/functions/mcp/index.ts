// supabase/functions/mcp/index.ts
//
// The MCP server a family member's AI app (Claude Code, the Claude app,
// ChatGPT) talks to, behind the Supabase OAuth 2.1 server (plan 019, 6.5). It
// acts as the signed-in member: every read goes through PostgREST with the
// member's own token, so RLS decides what the AI app sees, and every request
// carries the `x-mcp-secret` header, without which the "Connected apps"
// policies give an AI token nothing (20261219220818_ai_token_guards.sql).
//
// This file is the I/O shell: the checks below, the first read and write tools
// with change_event, and the server. taskTools.ts, moneyTools.ts, billTools.ts
// and schoolTools.ts next to it hold the rest of the tools, on what db.ts and
// register.ts share. What can be pure lives in _shared/mcp/ (the texts, the
// refusals, names, dates, the read answers and the write rules) and in
// _shared/agenda.ts, _shared/money.ts, _shared/school.ts and _shared/receipt/,
// all tested by vitest. Writes go through the same client and header as reads;
// three migrations (20261220134827_connected_app_writes.sql,
// 20261223173542_connected_app_more_writes.sql and
// 20261224184545_connected_app_bills_and_incomes.sql) open exactly the tables
// and operations they use, and no tool ever deletes.
//
// Every request, in this order:
//   1. withOAuthProtectedResource answers the resource metadata request and
//      adds the WWW-Authenticate challenge to every 401.
//   2. withSupabase({ auth: 'user' }) is the token gate: a missing, expired or
//      bad token gets its 401, tool calls included.
//   3. OAuth tokens only: an app session or a kid session gets 403.
//   4. The body is read once; a JSON-RPC batch is refused.
//   5. The session check: GET /auth/v1/oauth/userinfo with the caller's token.
//   6. The family switch, for tools/call only.
//   7. A fresh MCP server answers the request.
//
// Env: SUPABASE_URL and SUPABASE_PUBLISHABLE_KEYS (injected), MCP_REQUEST_SECRET
// (the header secret, also in Vault as `mcp_request_secret`) and APP_URL (the
// web app's address, for links). The money tools call the `exchange-rate`
// function with the caller's own token, never with the header, and
// `add_receipt` reads the tax office's page (_shared/receipt/fetch.ts), with
// neither. Locally SUPABASE_URL is http://kong:8000, and @supabase/server
// fetches signing keys only over https or loopback, so a local env file also
// sets SUPABASE_JWKS (plan 019, 11.3).
//
// The gateway's JWT check is off for this function (config.toml): the first
// request of a connection carries no token, and step 2 checks every token.

import "jsr:@supabase/functions-js@2.120.1/edge-runtime.d.ts";

import { createMcpHandler, McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import { pipeline } from "npm:@supabase/middleware@1.0.0";
import {
  type OAuthProtectedResourceContribution,
  type SupabaseContext,
  withOAuthProtectedResource,
  withSupabase,
} from "npm:@supabase/server@1.10.0";
import { z } from "npm:zod@4.6.7";

import { type ActivityRow, addDays, type ShiftAnchorRow } from "../_shared/agenda.ts";
import type { TaskOccurrenceRecord } from "../_shared/expandTask.ts";
import { type AccessTokenClaims, isKidToken, isOAuthClientToken } from "../_shared/authProof.ts";
import { assertMonth, assertRange, belgradeToday } from "../_shared/mcp/dates.ts";
import {
  type ChangeEventArgs,
  changeEventResult,
  EVENT_REMOVABLE,
  type EventDetails,
  planChangeEvent,
} from "../_shared/mcp/eventChanges.ts";
import { exactFirst, type Named, resolveByName, titlePatterns } from "../_shared/mcp/names.ts";
import {
  agendaAnswer,
  type BillOverrideRow,
  budgetAnswer,
  EXPENSE_ROW_LIMIT,
  expensesAnswer,
  familyAnswer,
  memberName,
  paymentsAnswer,
  searchAnswer,
  tasksAnswer,
  type TaskRow,
  type UnpaidPaymentRow,
} from "../_shared/mcp/reads.ts";
import {
  BATCH_REFUSAL,
  isToolCall,
  parseRpc,
  type Refusal,
  type SessionCheck,
  sessionCheckFromStatus,
  sessionRefusal,
  type SwitchCheck,
  switchRefusal,
} from "../_shared/mcp/refusals.ts";
import { ToolError } from "../_shared/mcp/results.ts";
import { REPEAT_WEEKDAYS } from "../_shared/mcp/schedule.ts";
import {
  READ_TOOL_TEXTS,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_TITLE,
  WRITE_TOOL_TEXTS,
} from "../_shared/mcp/texts.ts";
import {
  type AddEventArgs,
  addEventResult,
  type AddExpenseArgs,
  addExpenseResult,
  addTasksResult,
  assertEventId,
  cancelEventResult,
  cancelTerminResult,
  CURRENCIES,
  expenseColumns,
  findTermin,
  type MoveEventArgs,
  moveEventResult,
  moveTerminResult,
  namedMembers,
  noSuchEvent,
  type OverrideValues,
  parseMoveTo,
  planCancelEvent,
  planCancelTermin,
  planMoveEvent,
  planMoveTermin,
  planRestoreEvent,
  prepareAddEvent,
  prepareAddExpense,
  prepareAddTasks,
  resolveTaskList,
  restoreEventResult,
  type TaskItemArgs,
  type TerminSetup,
} from "../_shared/mcp/writes.ts";
import {
  allPages,
  assertOneUpdated,
  type Db,
  type Deps,
  errorName,
  fetchRate,
  insertedId,
  loadCategories,
  loadLists,
  loadMembers,
  loadShopAliases,
  OCCURRENCE_COLUMNS,
  type Result,
  row,
  rows,
  secondStep,
  SHIFT_ANCHOR_COLUMNS,
  TASK_COLUMNS,
  today,
} from "./db.ts";
import { readTool, writeTool } from "./register.ts";
import { registerBillTools } from "./billTools.ts";
import { registerMoneyTools } from "./moneyTools.ts";
import { registerSchoolTools } from "./schoolTools.ts";
import { registerTaskTools } from "./taskTools.ts";

const SERVER_VERSION = "1.3.0";

/** The header the "Connected apps" policies look for; its value never leaves this function. */
const MCP_REQUEST_SECRET = Deno.env.get("MCP_REQUEST_SECRET") ?? "";

/** For an app session or kid token pasted into an AI app. */
const OAUTH_ONLY_MESSAGE =
  "Ovde se pristupa samo iz AI aplikacije povezane sa Porodičnim asistentom.";

const SESSION_CHECK_TIMEOUT_MS = 5_000;

/** What the pipeline hands the handler, as far as this file reads it. */
interface Ctx {
  supabase: Db;
  jwtClaims: SupabaseContext["jwtClaims"];
  oauthProtectedResource?: OAuthProtectedResourceContribution;
}

/**
 * One line per request, written when the checks are done: the method, the
 * outcome (ok, or which refusal) and the userinfo time. Never a token, a tool
 * argument or family data. A tool that fails logs a line of its own.
 */
interface RequestLog {
  method: string | null;
  outcome: string;
  userinfo_ms?: number;
  ms?: number;
}

const app = pipeline(
  [
    withOAuthProtectedResource(),
    withSupabase({
      auth: "user",
      // ctx.supabase carries the caller's token and this header on every call.
      // ctx.supabaseAdmin is never used here.
      supabaseOptions: { global: { headers: { "x-mcp-secret": MCP_REQUEST_SECRET } } },
    }),
  ],
  async (req, ctx) => {
    const started = Date.now();
    const log: RequestLog = { method: null, outcome: "ok" };
    try {
      return await handle(req, ctx, log);
    } finally {
      log.ms = Date.now() - started;
      console.log(JSON.stringify({ fn: "mcp", ...log }));
    }
  },
);

Deno.serve((req) => app(req));

async function handle(req: Request, ctx: Ctx, log: RequestLog): Promise<Response> {
  // 3. OAuth tokens only. The token is genuine: withSupabase verified it.
  const claims = (ctx.jwtClaims ?? null) as AccessTokenClaims | null;
  if (!isOAuthClientToken(claims) || isKidToken(claims) || typeof claims?.sub !== "string") {
    log.outcome = "not_an_oauth_token";
    return Response.json({ error: "forbidden", message: OAUTH_ONLY_MESSAGE }, { status: 403 });
  }
  const callerId = claims.sub;

  // 4. Read the body once, through the middleware's buffered request. The MCP
  // handler gets a fresh request: it reads the raw body stream, which would
  // be used up by now.
  const bodyText = req.method === "POST" ? await req.text() : null;
  const rpc = parseRpc(bodyText);
  log.method = rpc.kind === "message" ? rpc.method : rpc.kind;
  if (rpc.kind === "batch") return refuse(BATCH_REFUSAL, log);

  // 5. Is the sign-in behind the token still alive?
  const session = await checkSession(req);
  log.userinfo_ms = session.ms;
  const resourceMetadataUrl = ctx.oauthProtectedResource?.resourceMetadataUrl ?? "";
  const ended = sessionRefusal(
    rpc,
    session.check,
    resourceMetadataUrl,
    req.headers.get("user-agent"),
  );
  if (ended) return refuse(ended, log);

  // 6. The family switch, for tool calls only. Without the header secret the
  // database gives an AI token nothing, so fail closed without asking it.
  let familyId: string | null = null;
  if (isToolCall(rpc)) {
    if (!MCP_REQUEST_SECRET) console.error("mcp: MCP_REQUEST_SECRET is not set");
    const family = MCP_REQUEST_SECRET
      ? await readSwitch(ctx.supabase, callerId)
      : { state: "unavailable" as const, familyId: null };
    const off = switchRefusal(rpc, family.state);
    if (off) return refuse(off, log);
    familyId = family.familyId;
  }

  // 7. A fresh server per request: stateless, nothing kept between calls.
  const forward = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: bodyText,
  });
  const handler = createMcpHandler(
    () =>
      buildServer({
        db: ctx.supabase,
        callerId,
        familyId,
        appUrl: Deno.env.get("APP_URL") ?? "",
        authorization: req.headers.get("authorization") ?? "",
      }),
    { onerror: (error) => console.error("mcp: request failed", errorName(error)) },
  );
  return await handler.fetch(forward);
}

function refuse(refusal: Refusal, log: RequestLog): Response {
  log.outcome = refusal.outcome;
  return Response.json(refusal.body, { status: refusal.status });
}

/**
 * Asks Auth whether the session behind the caller's token still exists. It
 * answers 403 once the grant is removed, the member signs out everywhere, or
 * the login is deleted; anything but 200, 401 and 403, or no answer within 5
 * seconds, is `unavailable`.
 */
async function checkSession(req: Request): Promise<{ check: SessionCheck; ms: number }> {
  const started = Date.now();
  try {
    // The caller's own Authorization header is all userinfo needs.
    const response = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/oauth/userinfo`, {
      headers: { Authorization: req.headers.get("authorization") ?? "" },
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return { check: sessionCheckFromStatus(response.status), ms: Date.now() - started };
  } catch (error) {
    console.error("mcp: session check failed", errorName(error));
    return { check: "unavailable", ms: Date.now() - started };
  }
}

/**
 * The caller's family and its `connected_apps_enabled`, read as the caller.
 * No row means the header was refused or the member has no family: fail
 * closed.
 */
async function readSwitch(
  db: Db,
  callerId: string,
): Promise<{ state: SwitchCheck; familyId: string | null }> {
  const { data, error } = await db
    .from("profiles")
    .select("family_id, families(connected_apps_enabled)")
    .eq("id", callerId)
    .maybeSingle();
  if (error || !data?.family_id) {
    if (error) console.error("mcp: switch read failed", error.code);
    return { state: "unavailable", familyId: null };
  }
  const family = data.families as
    | { connected_apps_enabled: boolean }
    | { connected_apps_enabled: boolean }[]
    | null;
  const enabled = Array.isArray(family)
    ? family[0]?.connected_apps_enabled
    : family?.connected_apps_enabled;
  if (enabled === undefined) return { state: "unavailable", familyId: null };
  return { state: enabled ? "on" : "off", familyId: data.family_id as string };
}

// ──── The server and its tools ────

function buildServer(deps: Deps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const texts = READ_TOOL_TEXTS;

  readTool(server, deps, "get_family", z.object({}), (family) => getFamily(deps, family));

  readTool(
    server,
    deps,
    "get_agenda",
    z.object({
      from: z.string().describe(texts.get_agenda.args.from),
      to: z.string().describe(texts.get_agenda.args.to),
      person: z.string().optional().describe(texts.get_agenda.args.person),
    }),
    (family, args) => getAgenda(deps, family, args),
  );

  readTool(
    server,
    deps,
    "search",
    z.object({ query: z.string().describe(texts.search.args.query) }),
    (family, args) => search(deps, family, args.query),
  );

  readTool(
    server,
    deps,
    "list_tasks",
    z.object({ list: z.string().optional().describe(texts.list_tasks.args.list) }),
    (family, args) => listTasks(deps, family, args.list),
  );

  readTool(
    server,
    deps,
    "list_expenses",
    z.object({
      from: z.string().describe(texts.list_expenses.args.from),
      to: z.string().describe(texts.list_expenses.args.to),
    }),
    (family, args) => listExpenses(deps, family, args.from, args.to),
  );

  readTool(server, deps, "list_payments", z.object({}), (family) => listPayments(deps, family));

  readTool(
    server,
    deps,
    "get_budget_month",
    z.object({ month: z.string().describe(texts.get_budget_month.args.month) }),
    (family, args) => getBudgetMonth(deps, family, args.month),
  );

  const w = WRITE_TOOL_TEXTS;

  writeTool(
    server,
    deps,
    "add_event",
    "add",
    z.object({
      title: z.string().describe(w.add_event.args.title),
      date: z.string().describe(w.add_event.args.date),
      end_date: z.string().optional().describe(w.add_event.args.end_date),
      start_time: z.string().optional().describe(w.add_event.args.start_time),
      end_time: z.string().optional().describe(w.add_event.args.end_time),
      participants: z.array(z.string()).optional().describe(w.add_event.args.participants),
      remind_minutes_before: z
        .number()
        .int()
        .optional()
        .describe(w.add_event.args.remind_minutes_before),
      note: z.string().optional(),
    }),
    (family, args) => addEvent(deps, family, args),
  );

  writeTool(
    server,
    deps,
    "add_tasks",
    "add",
    z.object({
      list: z.string().optional().describe(w.add_tasks.args.list),
      items: z
        .array(
          z.strictObject({
            title: z.string(),
            description: z.string().optional().describe(w.add_tasks.args["items.description"]),
            due_date: z.string().optional().describe(w.add_tasks.args["items.due_date"]),
            due_time: z.string().optional().describe(w.add_tasks.args["items.due_time"]),
            assignees: z.array(z.string()).optional().describe(w.add_tasks.args["items.assignees"]),
            remind_minutes_before: z
              .number()
              .int()
              .optional()
              .describe(w.add_tasks.args["items.remind_minutes_before"]),
            remind_days_before: z
              .number()
              .int()
              .optional()
              .describe(w.add_tasks.args["items.remind_days_before"]),
            repeat: z
              .strictObject({
                unit: z.enum(["day", "week", "month"]),
                every: z.number().int().optional().describe(w.add_tasks.args["items.repeat.every"]),
                weekdays: z
                  .array(z.enum(REPEAT_WEEKDAYS))
                  .optional()
                  .describe(w.add_tasks.args["items.repeat.weekdays"]),
                until: z.string().optional().describe(w.add_tasks.args["items.repeat.until"]),
              })
              .optional()
              .describe(w.add_tasks.args["items.repeat"]),
            each_does_own: z.boolean().optional().describe(w.add_tasks.args["items.each_does_own"]),
          }),
        )
        .describe(w.add_tasks.args.items),
    }),
    (family, args) => addTasks(deps, family, args.items, args.list),
  );

  writeTool(
    server,
    deps,
    "add_expense",
    "add",
    z.object({
      amount: z.number().describe(w.add_expense.args.amount),
      currency: z.enum(CURRENCIES).optional().describe(w.add_expense.args.currency),
      spent_on: z.string().optional().describe(w.add_expense.args.spent_on),
      category: z.string().describe(w.add_expense.args.category),
      person: z.string().optional().describe(w.add_expense.args.person),
      note: z.string().optional().describe(w.add_expense.args.note),
    }),
    (family, args) => addExpense(deps, family, args),
  );

  writeTool(
    server,
    deps,
    "move_event",
    "change",
    z.object({
      event_id: z.string(),
      new_date: z.string().optional().describe(w.move_event.args.new_date),
      new_start_time: z.string().optional().describe(w.move_event.args.new_start_time),
      new_end_time: z.string().optional().describe(w.move_event.args.new_end_time),
      reason: z.string().optional().describe(w.move_event.args.reason),
    }),
    (family, args) => moveEvent(deps, family, args.event_id, args),
  );

  writeTool(
    server,
    deps,
    "cancel_event",
    "change",
    z.object({
      event_id: z.string(),
      reason: z.string().optional().describe(w.cancel_event.args.reason),
    }),
    (family, args) => cancelEvent(deps, family, args.event_id, args.reason),
  );

  writeTool(
    server,
    deps,
    "restore_event",
    "change",
    z.object({ event_id: z.string() }),
    (family, args) => restoreEvent(deps, family, args.event_id),
  );

  writeTool(
    server,
    deps,
    "change_event",
    "change",
    z.object({
      event_id: z.string(),
      new_title: z.string().optional().describe(w.change_event.args.new_title),
      new_note: z.string().optional().describe(w.change_event.args.new_note),
      new_description: z.string().optional().describe(w.change_event.args.new_description),
      remind_minutes_before: z
        .number()
        .int()
        .optional()
        .describe(w.change_event.args.remind_minutes_before),
      add_participants: z
        .array(z.string())
        .optional()
        .describe(w.change_event.args.add_participants),
      remove: z.array(z.enum(EVENT_REMOVABLE)).optional().describe(w.change_event.args.remove),
    }),
    (family, args) => changeEvent(deps, family, args.event_id, args),
  );

  writeTool(
    server,
    deps,
    "move_termin",
    "change",
    z.object({
      activity: z.string().describe(w.move_termin.args.activity),
      person: z.string().describe(w.move_termin.args.person),
      date: z.string().describe(w.move_termin.args.date),
      start_time: z.string().optional().describe(w.move_termin.args.start_time),
      new_date: z.string().optional().describe(w.move_termin.args.new_date),
      new_start_time: z.string().optional().describe(w.move_termin.args.new_start_time),
      new_end_time: z.string().optional().describe(w.move_termin.args.new_end_time),
      reason: z.string().optional().describe(w.move_termin.args.reason),
    }),
    (family, args) => changeTermin(deps, family, args, "move"),
  );

  writeTool(
    server,
    deps,
    "cancel_termin",
    "change",
    z.object({
      activity: z.string().describe(w.cancel_termin.args.activity),
      person: z.string().describe(w.cancel_termin.args.person),
      date: z.string().describe(w.cancel_termin.args.date),
      start_time: z.string().optional().describe(w.cancel_termin.args.start_time),
      reason: z.string().optional().describe(w.cancel_termin.args.reason),
    }),
    (family, args) => changeTermin(deps, family, args, "cancel"),
  );

  registerTaskTools(server, deps);
  registerMoneyTools(server, deps);
  registerBillTools(server, deps);
  registerSchoolTools(server, deps);

  return server;
}

// ──── Loading rows ────

const ACTIVITY_COLUMNS =
  "id, family_id, name, active_from, active_to, is_paused, remind_minutes_before, created_at";
const SCHEDULE_COLUMNS =
  "id, activity_id, day_of_week, start_time, end_time, week_pattern, recurrence_interval_weeks";
const PAYMENT_COLUMNS =
  "id, name, description, amount, currency, original_amount, is_variable_amount, due_date, due_anchor_day, recurrence_period, recurrence_interval, remaining_occurrences, is_paid, is_paused, remind_days_before";

// ──── The read tools ────

async function getFamily({ db, callerId, appUrl }: Deps, familyId: string) {
  const [members, activities, schedule, participants, lists, categories, family] =
    await Promise.all([
      loadMembers(db, familyId),
      db
        .from("activities")
        .select(`${ACTIVITY_COLUMNS}, description, notes`)
        .eq("family_id", familyId)
        .order("name"),
      db.from("activity_schedule").select(SCHEDULE_COLUMNS).eq("family_id", familyId),
      db.from("activity_participants").select("activity_id, person_id").eq("family_id", familyId),
      loadLists(db, familyId),
      loadCategories(db, familyId),
      db.from("families").select("enabled_currencies").eq("id", familyId).maybeSingle(),
    ]);
  return familyAnswer({
    now: new Date(),
    appUrl,
    callerId,
    members,
    activities: rows(activities),
    schedule: rows(schedule),
    participants: rows(participants),
    lists,
    categories,
    currencies: (row(family) as { enabled_currencies: string[] } | null)?.enabled_currencies ?? [
      "RSD",
    ],
  });
}

async function getAgenda(
  { db, callerId, appUrl }: Deps,
  familyId: string,
  args: { from: string; to: string; person?: string },
) {
  assertRange(args.from, args.to, 31);
  const { from, to } = args;
  const members = await loadMembers(db, familyId);
  const personId = args.person
    ? resolveByName(
        members.map((m) => ({ id: m.id, name: memberName(m) })),
        args.person,
        "member",
      ).id
    : null;

  const events = rows(
    await db
      .from("events")
      .select(
        "id, name, description, notes, date, end_date, start_time, end_time, remind_minutes_before, canceled_at, cancel_reason, reschedule_reason",
      )
      .eq("family_id", familyId)
      .lte("date", to)
      .or(`end_date.gte.${from},date.gte.${from}`)
      .order("date")
      .order("start_time", { nullsFirst: true }),
  );
  const eventIds = events.map((e) => e.id as string);

  const [
    eventParticipants,
    activities,
    schedule,
    participants,
    overrides,
    anchors,
    external,
    externalLocal,
    tasks,
    taskOccurrences,
    taskAssignees,
    lists,
    payments,
    paymentOverrides,
    paymentParticipants,
    birthdays,
  ] = await Promise.all([
    eventIds.length
      ? db
          .from("event_participants")
          .select("event_id, person_id")
          .eq("family_id", familyId)
          .in("event_id", eventIds)
      : Promise.resolve({ data: [], error: null }),
    // Paused activities show no termins, as in the app.
    db.from("activities").select(ACTIVITY_COLUMNS).eq("family_id", familyId).eq("is_paused", false),
    db.from("activity_schedule").select(SCHEDULE_COLUMNS).eq("family_id", familyId),
    db.from("activity_participants").select("activity_id, person_id").eq("family_id", familyId),
    db
      .from("activity_overrides")
      .select(
        "id, schedule_id, person_id, date, action, override_start_time, override_end_time, override_date, note",
      )
      .eq("family_id", familyId)
      .or(
        `and(date.gte.${from},date.lte.${to}),and(override_date.gte.${from},override_date.lte.${to})`,
      ),
    db.from("school_shift_anchors").select(SHIFT_ANCHOR_COLUMNS).eq("family_id", familyId),
    db
      .from("external_calendar_events")
      .select(
        "id, family_id, title, local_date, start_time, end_time, is_all_day, location, ical_uid, visibility, owner_user_id",
      )
      .eq("family_id", familyId)
      .gte("local_date", from)
      .lte("local_date", to)
      .order("local_date")
      .order("start_time", { nullsFirst: true }),
    db
      .from("external_event_local")
      .select("ical_uid, assigned_person_id, remind_minutes_before")
      .eq("family_id", familyId),
    db
      .from("tasks")
      .select(TASK_COLUMNS)
      .eq("family_id", familyId)
      .not("due_date", "is", null)
      .order("due_time", { nullsFirst: false })
      .order("sort_order"),
    allPages<TaskOccurrenceRecord>((start, end) =>
      db
        .from("task_occurrences")
        .select(OCCURRENCE_COLUMNS)
        .eq("family_id", familyId)
        .or(
          `and(occurrence_date.gte.${addDays(from, -62)},occurrence_date.lte.${to}),and(moved_to_date.gte.${from},moved_to_date.lte.${to})`,
        )
        .order("id")
        .range(start, end),
    ),
    db.from("task_assignees").select("task_id, person_id").eq("family_id", familyId),
    db.from("lists").select("id, name").eq("family_id", familyId),
    db.from("payments").select(PAYMENT_COLUMNS).eq("family_id", familyId),
    db
      .from("payment_overrides")
      .select("payment_id, occurrence_date, action, override_date")
      .eq("family_id", familyId),
    db.from("payment_participants").select("payment_id, person_id").eq("family_id", familyId),
    db
      .from("birthdays")
      .select("id, name, description, birth_date")
      .eq("family_id", familyId)
      .order("name"),
  ]);

  return agendaAnswer({
    now: new Date(),
    appUrl,
    callerId,
    familyId,
    from,
    to,
    personId,
    members,
    events,
    eventParticipants: rows(eventParticipants),
    activities: rows(activities),
    schedule: rows(schedule),
    participants: rows(participants),
    overrides: rows(overrides),
    anchors: rows(anchors),
    external: rows(external),
    externalLocal: rows(externalLocal),
    tasks: rows(tasks),
    taskOccurrences,
    taskAssignees: rows(taskAssignees),
    lists: rows(lists),
    payments: rows(payments),
    paymentOverrides: rows(paymentOverrides),
    paymentParticipants: rows(paymentParticipants),
    birthdays: rows(birthdays),
  });
}

/**
 * What useGlobalSearch does: `ilike` on titles, 5 hits per kind, no expenses.
 * Then up to 5 more per kind whose title only matches loosely
 * (`titlePatterns`), so neither kind of match hides the other.
 */
async function search({ db, callerId, appUrl }: Deps, familyId: string, query: string) {
  const term = query.trim();
  if (term.length < 2) throw new ToolError("query: give at least 2 characters.");
  const { exact, loose } = titlePatterns(term);
  const PER_KIND = 5;
  async function hits<T extends { id: string }>(
    find: (pattern: string) => PromiseLike<Result<T[]>>,
  ) {
    if (loose === exact) return rows(await find(exact));
    const [first, more] = await Promise.all([find(exact), find(loose)]);
    return exactFirst(rows(first), rows(more));
  }

  const [members, events, activities, payments, birthdays, lists, tasks, external] =
    await Promise.all([
      loadMembers(db, familyId),
      hits((pattern) =>
        db
          .from("events")
          .select(
            "id, name, description, notes, date, end_date, remind_minutes_before, canceled_at, event_participants(person_id)",
          )
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("date", { ascending: false })
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("activities")
          .select("id, name, description, notes, remind_minutes_before")
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("name")
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("payments")
          .select(
            "id, name, description, amount, due_date, is_paid, paid_date, remind_days_before, payment_overrides(payment_id, occurrence_date, action, override_date, reason)",
          )
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("due_date", { ascending: false })
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("birthdays")
          .select("id, name, description, birth_date")
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("name")
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("lists")
          .select("id, name, description, scope, owner_id")
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("updated_at", { ascending: false })
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("tasks")
          .select(
            "id, name, description, scope, owner_id, due_date, recurrence_period, is_completed, remind_minutes_before, remind_days_before, lists(name)",
          )
          .eq("family_id", familyId)
          .ilike("name", pattern)
          .order("updated_at", { ascending: false })
          .limit(PER_KIND),
      ),
      hits((pattern) =>
        db
          .from("external_calendar_events")
          .select("id, title, local_date, visibility, owner_user_id")
          .eq("family_id", familyId)
          .ilike("title", pattern)
          .order("local_date", { ascending: false })
          .limit(PER_KIND),
      ),
    ]);

  return searchAnswer({
    appUrl,
    callerId,
    query: term,
    members,
    events,
    activities,
    lists,
    tasks: tasks.map((t) => {
      const parent = t.lists as { name: string } | { name: string }[] | null;
      const listName = Array.isArray(parent) ? (parent[0]?.name ?? null) : (parent?.name ?? null);
      return {
        id: t.id as string,
        name: t.name as string,
        description: t.description as string | null,
        scope: t.scope as string,
        owner_id: t.owner_id as string | null,
        due_date: t.due_date as string | null,
        recurrence_period: t.recurrence_period as TaskRow["recurrence_period"],
        is_completed: t.is_completed as boolean,
        remind_minutes_before: t.remind_minutes_before as number | null,
        remind_days_before: t.remind_days_before as number | null,
        list_name: listName,
      };
    }),
    payments,
    birthdays,
    external,
  });
}

async function listTasks({ db, callerId, appUrl }: Deps, familyId: string, list?: string) {
  const [members, allLists] = await Promise.all([
    loadMembers(db, familyId),
    loadLists(db, familyId),
  ]);
  const visibleLists = allLists.filter((l) => l.scope === "family" || l.owner_id === callerId);
  const picked = list ? [resolveByName(visibleLists, list, "list")] : visibleLists;

  const today = belgradeToday(new Date()).date;
  let taskQuery = db
    .from("tasks")
    .select(TASK_COLUMNS)
    .eq("family_id", familyId)
    .eq("is_completed", false)
    .order("sort_order")
    .order("created_at");
  if (list) taskQuery = taskQuery.eq("list_id", picked[0].id);

  const [tasks, taskOccurrences, taskAssignees] = await Promise.all([
    taskQuery,
    allPages<TaskOccurrenceRecord>((from, to) =>
      db
        .from("task_occurrences")
        .select(OCCURRENCE_COLUMNS)
        .eq("family_id", familyId)
        .or(`occurrence_date.gte.${addDays(today, -62)},moved_to_date.gte.${today}`)
        .order("id")
        .range(from, to),
    ),
    db.from("task_assignees").select("task_id, person_id").eq("family_id", familyId),
  ]);

  return tasksAnswer({
    now: new Date(),
    appUrl,
    callerId,
    members,
    lists: picked,
    withInbox: !list,
    tasks: rows(tasks),
    taskOccurrences,
    taskAssignees: rows(taskAssignees),
  });
}

async function listExpenses({ db, appUrl }: Deps, familyId: string, from: string, to: string) {
  assertRange(from, to, 366);
  const [members, categories, aliases, latest, amounts] = await Promise.all([
    loadMembers(db, familyId),
    loadCategories(db, familyId),
    loadShopAliases(db, familyId),
    db
      .from("expenses")
      .select(
        "id, spent_on, amount, currency, original_amount, exchange_rate, category_id, person_id, note, merchant, source",
      )
      .eq("family_id", familyId)
      .gte("spent_on", from)
      .lte("spent_on", to)
      .order("spent_on", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(EXPENSE_ROW_LIMIT + 1),
    allPages<{ amount: number }>((start, end) =>
      db
        .from("expenses")
        .select("amount")
        .eq("family_id", familyId)
        .gte("spent_on", from)
        .lte("spent_on", to)
        .order("id")
        .range(start, end),
    ),
  ]);
  return expensesAnswer({
    appUrl,
    from,
    to,
    members,
    categories,
    aliases,
    rows: rows(latest),
    totalRsd: amounts.reduce((sum, e) => sum + Number(e.amount), 0),
    count: amounts.length,
  });
}

async function listPayments({ db, appUrl }: Deps, familyId: string) {
  const [members, categories, payments, overrides] = await Promise.all([
    loadMembers(db, familyId),
    loadCategories(db, familyId),
    db
      .from("payments")
      .select(`${PAYMENT_COLUMNS}, category_id, payment_participants(person_id)`)
      .eq("family_id", familyId)
      .eq("is_paid", false),
    db
      .from("payment_overrides")
      .select("payment_id, occurrence_date, action, override_date, reason")
      .eq("family_id", familyId),
  ]);
  return paymentsAnswer({
    now: new Date(),
    appUrl,
    members,
    categories,
    payments: rows(payments) as UnpaidPaymentRow[],
    paymentOverrides: rows(overrides) as BillOverrideRow[],
  });
}

async function getBudgetMonth({ db, appUrl }: Deps, familyId: string, month: string) {
  assertMonth(month, "month");
  const from = `${month}-01`;
  const to = addDays(addMonthStart(month), -1);

  const [incomes, incomeEntries, expenses, payments, overrides, categories] = await Promise.all([
    db.from("incomes").select("id, amount, active").eq("family_id", familyId),
    db
      .from("income_entries")
      .select("month, amount, income_id")
      .eq("family_id", familyId)
      .eq("month", month),
    allPages<{ spent_on: string; amount: number; category_id: string | null }>((start, end) =>
      db
        .from("expenses")
        .select("spent_on, amount, category_id")
        .eq("family_id", familyId)
        .gte("spent_on", from)
        .lte("spent_on", to)
        .order("id")
        .range(start, end),
    ),
    db.from("payments").select(PAYMENT_COLUMNS).eq("family_id", familyId),
    db
      .from("payment_overrides")
      .select("payment_id, occurrence_date, action, override_date")
      .eq("family_id", familyId),
    loadCategories(db, familyId),
  ]);

  return budgetAnswer({
    now: new Date(),
    appUrl,
    month,
    incomes: rows(incomes),
    incomeEntries: rows(incomeEntries),
    expenses,
    payments: rows(payments),
    paymentOverrides: rows(overrides),
    categories,
  });
}

// ──── The write tools ────

/** `useCreateEvent`, then `replaceEventParticipants` without its delete. */
async function addEvent({ db, appUrl }: Deps, familyId: string, args: AddEventArgs) {
  const members = namedMembers(await loadMembers(db, familyId));
  const now = belgradeToday(new Date());
  const { event, participants, reminder } = prepareAddEvent(args, members, now);
  const eventId = insertedId(
    await db
      .from("events")
      .insert({ family_id: familyId, ...event })
      .select("id")
      .single(),
  );
  const participantsSaved =
    participants.length === 0 ||
    (await secondStep("event_participants", addParticipants(db, familyId, eventId, participants)));
  return addEventResult({
    event,
    eventId,
    participants,
    participantsSaved,
    reminder,
    today: now.date,
    appUrl,
  });
}

/**
 * `replaceEventParticipants` without its delete. One another member added in
 * the meantime stays as is, so the rest are still added.
 */
function addParticipants(db: Db, familyId: string, eventId: string, people: Named[]) {
  return db.from("event_participants").upsert(
    people.map((p) => ({ event_id: eventId, family_id: familyId, person_id: p.id })),
    { onConflict: "event_id,person_id", ignoreDuplicates: true },
  );
}

/** `useCreateTask` per item, then `replaceTaskAssignees` without its delete. */
async function addTasks(
  { db, callerId, appUrl }: Deps,
  familyId: string,
  items: TaskItemArgs[],
  listName?: string,
) {
  const [members, lists] = await Promise.all([loadMembers(db, familyId), loadLists(db, familyId)]);
  const list = listName ? resolveTaskList(lists, listName, callerId) : null;

  // The hook's sort_order rule: after the highest one in the list, or among
  // the tasks with no list.
  const inList = db.from("tasks").select("sort_order").eq("family_id", familyId);
  const scoped = list ? inList.eq("list_id", list.id) : inList.is("list_id", null);
  const last = rows(await scoped.order("sort_order", { ascending: false }).limit(1));
  const maxSortOrder = Number(last[0]?.sort_order ?? 0);

  const now = belgradeToday(new Date());
  const tasks = prepareAddTasks({
    items,
    list,
    callerId,
    members: namedMembers(members),
    maxSortOrder,
    now,
  });
  const inserted = rows(
    await db
      .from("tasks")
      .insert(tasks.map((t) => t.row))
      .select("id, sort_order"),
  );
  // Each item has its own sort_order, which ties the returned ids to the items.
  const idBySortOrder = new Map(inserted.map((t) => [Number(t.sort_order), t.id as string]));
  const taskIds = tasks.map((t) => idBySortOrder.get(t.row.sort_order));
  const assignments = tasks.flatMap((t, i) =>
    t.assignees.map((a) => ({
      task_id: taskIds[i],
      family_id: familyId,
      person_id: a.id,
    })),
  );
  let assigneesSaved = true;
  if (assignments.length > 0) {
    assigneesSaved = assignments.every((a) => a.task_id)
      ? await secondStep("task_assignees", db.from("task_assignees").insert(assignments))
      : false;
  }
  return addTasksResult({
    list,
    tasks,
    taskIds,
    assigneesSaved,
    callerId,
    today: now.date,
    appUrl,
  });
}

/** `useCreateExpense`, with the rate the expense form would fetch. */
async function addExpense(
  { db, appUrl, authorization }: Deps,
  familyId: string,
  args: AddExpenseArgs,
) {
  const day = today();
  const [members, categories] = await Promise.all([
    loadMembers(db, familyId),
    loadCategories(db, familyId),
  ]);
  const planned = prepareAddExpense(args, {
    categories,
    members: namedMembers(members),
    today: day,
  });
  const rate =
    planned.currency === "RSD"
      ? null
      : await fetchRate(authorization, planned.currency, planned.spentOn, "zapiši trošak u RSD");
  const columns = expenseColumns(planned, rate);
  const expenseId = insertedId(
    await db
      .from("expenses")
      .insert({ family_id: familyId, ...columns })
      .select("id")
      .single(),
  );
  return addExpenseResult({ planned, columns, expenseId, today: day, appUrl });
}

const EVENT_COLUMNS =
  "id, name, description, notes, date, end_date, start_time, end_time, remind_minutes_before, canceled_at";

/** The family's event `eventId` names. A mirrored Google event is not one. */
async function loadEvent(db: Db, familyId: string, eventId: string): Promise<EventDetails> {
  const id = assertEventId(eventId);
  const found = row(
    await db
      .from("events")
      .select(EVENT_COLUMNS)
      .eq("family_id", familyId)
      .eq("id", id)
      .maybeSingle(),
  );
  if (!found) throw noSuchEvent(eventId);
  return found as EventDetails;
}

/**
 * `useUpdateEvent` with the columns the event dialog sends. Its own id is not a
 * change: an update without columns is skipped, and the event has to show who
 * edited it last even when only its members changed.
 */
async function updateEvent(
  db: Db,
  familyId: string,
  eventId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  assertOneUpdated(
    "events",
    await db
      .from("events")
      .update({ id: eventId, ...patch })
      .eq("family_id", familyId)
      .eq("id", eventId)
      .select("id"),
  );
}

async function moveEvent(
  { db, appUrl }: Deps,
  familyId: string,
  eventId: string,
  args: MoveEventArgs,
) {
  const before = await loadEvent(db, familyId, eventId);
  const move = planMoveEvent(before, args);
  await updateEvent(db, familyId, before.id, { ...move });
  return moveEventResult({ before, move, today: today(), appUrl });
}

async function cancelEvent(
  { db, appUrl }: Deps,
  familyId: string,
  eventId: string,
  reason?: string,
) {
  const event = await loadEvent(db, familyId, eventId);
  const patch = planCancelEvent(event, reason, new Date());
  await updateEvent(db, familyId, event.id, patch);
  return cancelEventResult({ event, reason: patch.cancel_reason, today: today(), appUrl });
}

async function restoreEvent({ db, appUrl }: Deps, familyId: string, eventId: string) {
  const event = await loadEvent(db, familyId, eventId);
  await updateEvent(db, familyId, event.id, planRestoreEvent(event));
  return restoreEventResult({ event, today: today(), appUrl });
}

/** The event form's `useUpdateEvent`, then the members it adds. */
async function changeEvent(
  { db, appUrl }: Deps,
  familyId: string,
  eventId: string,
  args: ChangeEventArgs,
) {
  const [event, everyone] = await Promise.all([
    loadEvent(db, familyId, eventId),
    loadMembers(db, familyId),
  ]);
  const chosen = rows(
    await db
      .from("event_participants")
      .select("person_id")
      .eq("family_id", familyId)
      .eq("event_id", event.id),
  );
  const members = namedMembers(everyone);
  const participants = members.filter((m) => chosen.some((c) => c.person_id === m.id));
  const now = belgradeToday(new Date());
  const ctx = { event, participants };
  const change = planChangeEvent(ctx, args, members, now);

  const patched = Object.keys(change.patch).length > 0;
  await updateEvent(db, familyId, event.id, { ...change.patch });
  let participantsSaved = true;
  if (change.added.length > 0) {
    const insert = addParticipants(db, familyId, event.id, change.added);
    // With nothing else to change, a member who was not added is an error, not a half.
    if (patched) participantsSaved = await secondStep("event_participants", insert);
    else rows(await insert);
  }
  return changeEventResult({ ctx, change, participantsSaved, today: now.date, appUrl });
}

interface TerminChangeArgs {
  activity: string;
  person: string;
  date: string;
  start_time?: string;
  new_date?: string;
  new_start_time?: string;
  new_end_time?: string;
  reason?: string;
}

/**
 * move_termin and cancel_termin: find the termin by the agenda's rule check,
 * then `useUpsertActivityOverride`'s upsert, one change per termin.
 */
async function changeTermin(
  { db, appUrl }: Deps,
  familyId: string,
  args: TerminChangeArgs,
  kind: "move" | "cancel",
) {
  // A move's new date and times are checked before anything is read.
  const to =
    kind === "move"
      ? parseMoveTo(args, "if they do not know yet, use cancel_termin with the reason.")
      : null;
  const [members, activities] = await Promise.all([
    loadMembers(db, familyId),
    db.from("activities").select(ACTIVITY_COLUMNS).eq("family_id", familyId).order("name"),
  ]);
  const named = namedMembers(members);
  const activity = resolveByName(rows(activities) as ActivityRow[], args.activity, "activity");
  const person = resolveByName(named, args.person, "member");

  const [rules, participants, anchor] = await Promise.all([
    db
      .from("activity_schedule")
      .select(SCHEDULE_COLUMNS)
      .eq("family_id", familyId)
      .eq("activity_id", activity.id),
    db
      .from("activity_participants")
      .select("person_id")
      .eq("family_id", familyId)
      .eq("activity_id", activity.id),
    db
      .from("school_shift_anchors")
      .select(SHIFT_ANCHOR_COLUMNS)
      .eq("family_id", familyId)
      .eq("person_id", person.id)
      .maybeSingle(),
  ]);
  const attending = new Set(rows(participants).map((p) => p.person_id as string));
  const setup: TerminSetup = {
    activity,
    rules: rows(rules),
    attendees: named.filter((m) => attending.has(m.id)),
    person,
    anchor: (row(anchor) as ShiftAnchorRow | null) ?? undefined,
    today: today(),
  };
  const rule = findTermin(setup, args);
  const date = args.date;
  // The termin's change, if it has one: a move starts from it, and `done`
  // names what this call replaced.
  const existing = row(
    await db
      .from("activity_overrides")
      .select("action, override_start_time, override_end_time, override_date, note")
      .eq("family_id", familyId)
      .eq("schedule_id", rule.id)
      .eq("date", date)
      .eq("person_id", person.id)
      .maybeSingle(),
  ) as OverrideValues | null;
  const values = to
    ? planMoveTermin(rule, date, to, args.reason, existing)
    : planCancelTermin(args.reason);
  insertedId(
    await db
      .from("activity_overrides")
      .upsert(
        { schedule_id: rule.id, person_id: person.id, family_id: familyId, date, ...values },
        { onConflict: "schedule_id,date,person_id" },
      )
      .select("id")
      .single(),
  );
  const replaced = existing?.action ?? null;
  const input = { setup, rule, date, values, replaced, appUrl };
  return to ? moveTerminResult(input) : cancelTerminResult(input);
}

/** The first day of the month after a "YYYY-MM" month. */
function addMonthStart(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
}
