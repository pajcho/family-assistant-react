import { Amount } from "@/components/common/Amount";
import { categoryIcon } from "@/components/budget/categoryIcons";
import { cn } from "@/lib/cn";

/** One category's month: what was spent in it, and how it is drawn. */
export type CategoryBreakdown = {
  key: string;
  name: string;
  color: string;
  icon: string;
  total: number;
  count: number;
};

/**
 * One row of the "Po kategorijama" card: the name and the month's total, a bar
 * as long as the spend, and for a category with a limit one more line under it.
 *
 * The limit stays off the first line on purpose: next to a big total it left no
 * room for the name, on a phone and in the two-column desktop layout alike. For
 * the same reason nothing in here is cut off - whatever does not fit wraps.
 */
export function CategoryBreakdownRow({
  row,
  limit,
  scaleMax,
  onOpen,
}: {
  row: CategoryBreakdown;
  /** Monthly limit in RSD; null = the category has none. */
  limit: number | null;
  /** The amount a full-width bar stands for - one scale for the whole card. */
  scaleMax: number;
  onOpen: () => void;
}) {
  const Icon = categoryIcon(row.icon);
  const fillPct = scaleMax > 0 ? (row.total / scaleMax) * 100 : 0;
  const tickPct = limit != null && scaleMax > 0 ? (limit / scaleMax) * 100 : null;
  const overLimit = limit != null && row.total >= limit;
  const nearLimit = limit != null && !overLimit && row.total >= 0.8 * limit;
  // Whole dinars, so a limit spent to the last one does not read "Preko za 0".
  const overBy = limit != null ? Math.round(row.total - limit) : 0;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-start gap-[11px] border-b border-border py-[11px] text-left last:border-b-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span
        className="grid size-[34px] shrink-0 place-items-center rounded-[11px]"
        style={{ backgroundColor: `${row.color}1f`, color: row.color }}
      >
        {/* oxlint-disable-next-line react/static-components -- categoryIcon() returns a module-level icon from a static map, never one created during render */}
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-3 text-[13.5px] font-semibold">
          <span className="min-w-0 break-words">
            {/* Non-breaking, so a wrapped name takes its count along instead of
                leaving it alone on a line. */}
            {row.name}
            {"\u00a0"}
            <span className="text-[11px] font-normal whitespace-nowrap text-muted-foreground">
              · {row.count}
            </span>
          </span>
          <span className="shrink-0 font-bold tabular-nums">
            <Amount value={row.total} />
          </span>
        </span>
        <span className="relative mt-1.5 block h-1.5 rounded-full bg-muted">
          <span
            className={cn(
              "absolute inset-y-0 left-0 rounded-full transition-[width]",
              overLimit ? "bg-neg" : nearLimit ? "bg-warn" : null,
            )}
            style={{
              width: `${Math.max(fillPct, 2)}%`,
              backgroundColor: overLimit || nearLimit ? undefined : row.color,
            }}
          />
          {tickPct != null ? (
            <span
              className="absolute -inset-y-0.5 w-0.5 rounded-full bg-foreground/70"
              style={{ left: `${tickPct}%` }}
              aria-hidden="true"
            />
          ) : null}
        </span>
        {limit != null ? (
          <span className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-[12px] font-normal tabular-nums text-muted-foreground">
            <span>
              Limit <Amount value={limit} />
            </span>
            {overBy > 0 ? (
              <span className="font-semibold text-neg">
                Preko za <Amount value={overBy} />
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </button>
  );
}
