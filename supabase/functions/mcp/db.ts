// supabase/functions/mcp/db.ts
//
// What the tool files share to reach the database: what a call carries, the
// rows most tools load, and the error a failed query becomes. Every query goes
// through `Deps.db`, the caller's own client with the `x-mcp-secret` header.

import type { SupabaseContext } from "npm:@supabase/server@1.10.0";

import { belgradeToday } from "../_shared/mcp/dates.ts";
import type { CategoryRow, ListRow, MemberRow, ShopAliasRow } from "../_shared/mcp/reads.ts";
import { MemberRefusal } from "../_shared/mcp/results.ts";

/** The caller's client: their token plus the header. Never the admin client. */
export type Db = SupabaseContext["supabase"];

/** What a tool call runs with. */
export interface Deps {
  db: Db;
  callerId: string;
  /** Set for tool calls; the switch read found it. */
  familyId: string | null;
  appUrl: string;
  /** The caller's own `Authorization` header, for `exchange-rate`. */
  authorization: string;
}

// ──── Queries ────

/** A PostgREST failure. Only its code is logged. */
export class DataError extends Error {}

export type Result<T> = { data: T | null; error: { message: string; code?: string } | null };

export function rows<T>(result: Result<T[]>): T[] {
  if (result.error) throw new DataError(`query failed: ${result.error.code ?? "unknown"}`);
  return result.data ?? [];
}

export function row<T>(result: Result<T>): T | null {
  if (result.error) throw new DataError(`query failed: ${result.error.code ?? "unknown"}`);
  return result.data;
}

/** Every row of a query, a page at a time: PostgREST returns at most 1000 at once. */
export async function allPages<T>(
  page: (from: number, to: number) => PromiseLike<Result<T[]>>,
): Promise<T[]> {
  const PAGE = 1000;
  const MAX_PAGES = 50;
  const out: T[] = [];
  for (let i = 0; i < MAX_PAGES; i++) {
    const batch = rows(await page(i * PAGE, i * PAGE + PAGE - 1));
    out.push(...batch);
    if (batch.length < PAGE) return out;
  }
  throw new DataError("too many rows");
}

/** The id of the row an insert returned. */
export function insertedId(result: Result<{ id: string }>): string {
  const inserted = row(result);
  if (!inserted) throw new DataError("insert returned no row");
  return inserted.id;
}

/**
 * Throws unless an update of one record changed exactly one row: a policy can
 * turn an update into a no-op without an error. Pass its `.select("id")`.
 */
export function assertOneUpdated(table: string, result: Result<{ id: string }[]>): void {
  if (rows(result).length !== 1) throw new DataError(`${table} update matched no row`);
}

/**
 * The second half of a two-step write, as the hooks make them (plan 019,
 * 7.3). If it fails, the first half stays and the answer says what was not
 * saved instead of an error, so the AI app does not add the record again.
 */
export async function secondStep(
  table: string,
  write: PromiseLike<{ error: { code?: string } | null }>,
): Promise<boolean> {
  try {
    const { error } = await write;
    if (!error) return true;
    console.error(`mcp: ${table} write failed`, error.code ?? "unknown");
  } catch (error) {
    console.error(`mcp: ${table} write failed`, errorName(error));
  }
  return false;
}

/** An error's class name, for logs: never its message, which can hold data. */
export function errorName(error: unknown): string {
  if (error instanceof DataError) return error.message;
  return error instanceof Error ? error.name : typeof error;
}

export function today(): string {
  return belgradeToday(new Date()).date;
}

// ──── Rows most tools load ────

export async function loadMembers(db: Db, familyId: string): Promise<MemberRow[]> {
  return rows(
    await db
      .from("profiles_with_login")
      .select("id, first_name, last_name, has_login")
      .eq("family_id", familyId)
      .order("created_at"),
  );
}

export async function loadLists(db: Db, familyId: string): Promise<ListRow[]> {
  return rows(
    await db
      .from("lists")
      .select("id, name, description, scope, owner_id, smart_sort_enabled")
      .eq("family_id", familyId)
      .order("sort_order")
      .order("created_at"),
  );
}

export async function loadCategories(db: Db, familyId: string): Promise<CategoryRow[]> {
  return rows(
    await db
      .from("expense_categories")
      .select("id, name, monthly_limit")
      .eq("family_id", familyId)
      .order("sort_order")
      .order("created_at"),
  );
}

/** The family's own names for shops, for all of them or for one. */
export async function loadShopAliases(
  db: Db,
  familyId: string,
  merchant?: string,
): Promise<ShopAliasRow[]> {
  const query = db
    .from("merchant_aliases")
    .select("merchant, display_name")
    .eq("family_id", familyId);
  return rows(await (merchant === undefined ? query : query.eq("merchant", merchant)));
}

export const TASK_COLUMNS =
  "id, name, description, list_id, scope, owner_id, due_date, due_time, category, recurrence_period, recurrence_interval, recurrence_weekdays, recurrence_until, completion_mode, is_completed, remind_minutes_before, remind_days_before";
export const OCCURRENCE_COLUMNS = "task_id, occurrence_date, person_id, status, moved_to_date";
export const BILL_COLUMNS =
  "id, name, amount, currency, original_amount, exchange_rate, due_date, due_anchor_day, is_recurring, recurrence_period, recurrence_interval, remaining_occurrences, is_variable_amount, is_paid, paid_date, is_paused, category_id";
export const SHIFT_ANCHOR_COLUMNS =
  "person_id, anchor_week_start, anchor_shift, flip_interval_weeks, is_alternating";

// ──── exchange-rate ────

const RATE_TIMEOUT_MS = 10_000;

/**
 * That day's NBS rate from `exchange-rate`, asked with the member's own token
 * as the app's forms ask for it (the header secret stays here). Without a rate
 * nothing is written; `instead` finishes the refusal with what else the member
 * can do.
 */
export async function fetchRate(
  authorization: string,
  currency: string,
  date: string,
  instead: string,
): Promise<number> {
  try {
    const response = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/exchange-rate`, {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ currency, date }),
      signal: AbortSignal.timeout(RATE_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as { rate?: unknown } | null;
    if (response.ok && typeof body?.rate === "number" && body.rate > 0) return body.rate;
    console.error("mcp: exchange-rate answered", response.status);
  } catch (error) {
    console.error("mcp: exchange-rate failed", errorName(error));
  }
  throw new MemberRefusal(
    `Kurs za ${currency} trenutno nije dostupan. Pokušaj ponovo kasnije, ili ${instead}.`,
  );
}
