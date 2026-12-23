// supabase/functions/mcp/schoolTools.ts
//
// get_school: the children's school days. What is answered is in
// _shared/mcp/schoolDays.ts; this file loads the rows. Setting up school (the
// subjects, the shifts, the bells and the breaks) stays in the app.

import type { McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import { z } from "npm:zod@4.6.7";

import { assertRange } from "../_shared/mcp/dates.ts";
import { resolveByName } from "../_shared/mcp/names.ts";
import { memberName } from "../_shared/mcp/reads.ts";
import { schoolDaysAnswer } from "../_shared/mcp/schoolDays.ts";
import { READ_TOOL_TEXTS } from "../_shared/mcp/texts.ts";
import type { BellScheduleRow, SchoolAnchorRow } from "../_shared/school.ts";
import { type Deps, loadMembers, row, rows, SHIFT_ANCHOR_COLUMNS, today } from "./db.ts";
import { readTool } from "./register.ts";

export function registerSchoolTools(server: McpServer, deps: Deps): void {
  const texts = READ_TOOL_TEXTS.get_school;
  readTool(
    server,
    deps,
    "get_school",
    z.object({
      from: z.string().describe(texts.args.from),
      to: z.string().describe(texts.args.to),
      person: z.string().optional().describe(texts.args.person),
    }),
    (family, args) => getSchool(deps, family, args),
  );
}

async function getSchool(
  { db, appUrl }: Deps,
  familyId: string,
  args: { from: string; to: string; person?: string },
) {
  assertRange(args.from, args.to, 31);
  const [members, anchors, bell, entries, breaks, breakMembers] = await Promise.all([
    loadMembers(db, familyId),
    db
      .from("school_shift_anchors")
      .select(`${SHIFT_ANCHOR_COLUMNS}, fixed_time_band, afternoon_uses_predcas`)
      .eq("family_id", familyId),
    db
      .from("bell_schedules")
      .select(
        "period_minutes, small_break_minutes, big_break_minutes, max_periods, morning_start, morning_big_break_after, afternoon_start, afternoon_big_break_after, afternoon_predcas_start, afternoon_predcas_big_break_after",
      )
      .eq("family_id", familyId)
      .maybeSingle(),
    db
      .from("school_timetable_entries")
      .select("person_id, variant, day_of_week, period_index, subject")
      .eq("family_id", familyId),
    db
      .from("school_breaks")
      .select("id, name, start_month, start_day, end_month, end_day")
      .eq("family_id", familyId),
    db.from("school_break_members").select("break_id, person_id").eq("family_id", familyId),
  ]);
  const personId = args.person
    ? resolveByName(
        members.map((m) => ({ id: m.id, name: memberName(m) })),
        args.person,
        "member",
      ).id
    : null;

  return schoolDaysAnswer({
    appUrl,
    today: today(),
    from: args.from,
    to: args.to,
    personId,
    members,
    anchors: rows(anchors) as unknown as SchoolAnchorRow[],
    bell: row(bell) as BellScheduleRow | null,
    entries: rows(entries),
    breaks: rows(breaks),
    breakMembers: rows(breakMembers),
  });
}
