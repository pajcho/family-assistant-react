import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { BanknotesIcon, PlusIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/EmptyState";
import { FilterChip, FilterChipRow } from "@/components/common/FilterChips";
import { MemberFilterChips } from "@/components/common/MemberFilterChips";
import { CategoryFilterChip } from "@/components/budget/CategoryFilterChip";
import { HeaderIconButton, MoneyCard, ProgressTrack } from "@/components/money/moneyUi";
import { PaymentDetailDialog } from "@/components/payments/PaymentDetailDialog";
import { PaymentFormDialog } from "@/components/payments/PaymentFormDialog";
import { PaymentListSkeleton } from "@/components/payments/PaymentListSkeleton";
import { PaymentOccurrenceDialog } from "@/components/payments/PaymentOccurrenceDialog";
import { OverduePayments, PaymentTimeline } from "@/components/payments/PaymentTimeline";
import {
  computeCombinedList,
  computeOverdueList,
  computeSummary,
  livePaymentRow,
} from "@/components/payments/paymentsPageModel";
import type {
  HistoryRowItem,
  PaymentListItemUnion,
  UpcomingRowItem,
} from "@/components/payments/paymentRowTypes";
import type { PaymentFormPayload } from "@/components/payments/PaymentForm";
import {
  hasPaymentHistory,
  useCreatePayment,
  usePaymentHistory,
  usePaymentsList,
  useUpdatePayment,
} from "@/hooks/usePayments";
import { usePaymentParticipants } from "@/hooks/usePaymentParticipants";
import { usePaymentOverrides } from "@/hooks/usePaymentOverrides";
import type { Payment } from "@/types/database";
import { formatDate } from "@/utils/date";
import { useToday } from "@/hooks/useToday";
import { Amount } from "@/components/common/Amount";
import { matchesCategoryFilter } from "@/utils/categoryFilter";

/* --- Search + pagination constants ----------------------------------------- */

/** Minimum characters before the client-side search kicks in. */
const MIN_SEARCH_CHARS = 2;
/** Rows revealed per show-more click (and the initial page size). */
const PAGE_SIZE = 30;

/* --- The page itself ------------------------------------------------------ */

export interface PaymentsPageProps {
  /** "YYYY-MM" or "all" (every payment), owned by the Money hub's month pager. */
  month: string;
  /** Hub-owned search term; while active it spans ALL months. */
  searchTerm: string;
  /** Header node the hub lends this view for its "Dodaj" (null until mounted). */
  addSlot: HTMLElement | null;
}

/**
 * The payments view of Money: the late bills on top, then this month's bills,
 * every status, grouped by day. The month, the search field and the QR scanner
 * live in the hub header (see `MoneyScreen`); everything below - person filter,
 * the resolved-rows toggle, and the whole dialog layer - stays here.
 */
export function PaymentsPage({ month, searchTerm, addSlot }: PaymentsPageProps) {
  // The hub owns the month; "all" (every payment) is picked in its pager.
  const selectedMonth = month;
  // Resolved (paid/canceled) rows are hidden by default - the list opens with
  // what's still outstanding. Revealing them is a chip AND the
  // hidden-count link under the list.
  const [showPaid, setShowPaid] = useState(false);
  const searchActive = searchTerm.trim().length >= MIN_SEARCH_CHARS;
  // Person + category filters - same convention as the dashboard's person
  // facet: an empty set means "no filter"; a non-empty set narrows to those.
  const [selectedPersonIds, setSelectedPersonIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Form dialog
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingPayment, setEditingPayment] = useState<Payment | null>(null);
  const [editingHasHistory, setEditingHasHistory] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Starter-chip prefill ("+ Kirija" on the empty state) - seeds the add
  // form's name via the dialog's reseed effect.
  const [addInitialName, setAddInitialName] = useState<string | null>(null);

  // Detail popups - the live occurrence gets the full manage dialog; paid /
  // skipped / upcoming rows get the read-only occurrence dialog.
  const [selectedPayment, setSelectedPayment] = useState<Payment | null>(null);
  const [selectedOccurrence, setSelectedOccurrence] = useState<
    HistoryRowItem | UpcomingRowItem | null
  >(null);

  // Data - always fetch everything (hidePaid is a client-side display toggle here, matching Vue)
  const paymentsQuery = usePaymentsList({ hidePaid: false });
  const historyQuery = usePaymentHistory();
  const { byPayment } = usePaymentParticipants();
  const { byKey: overridesByKey, isLoading: overridesLoading } = usePaymentOverrides();
  const { str: todayStr } = useToday();

  // Mutations - the detail dialogs own the rest (mark paid, pause, reschedule,
  // cancel, delete, undo), so the page keeps only create/edit.
  const createPayment = useCreatePayment();
  const updatePayment = useUpdatePayment();

  const payments = useMemo(() => paymentsQuery.data ?? [], [paymentsQuery.data]);
  const history = useMemo(() => historyQuery.data ?? [], [historyQuery.data]);

  const togglePerson = (personId: string) => {
    setSelectedPersonIds((prev) => {
      const next = new Set(prev);
      if (next.has(personId)) next.delete(personId);
      else next.add(personId);
      return next;
    });
  };

  // A history row carries no category of its own - the category classifies the
  // SERIES, not the instalment (see the payment→expense sync trigger), so the
  // live payment is the only place to read it from. `payment_id` is NOT NULL
  // with ON DELETE CASCADE, so every history row still has one.
  const categoryByPayment = useMemo(
    () => new Map(payments.map((p) => [p.id, p.category_id])),
    [payments],
  );

  // Person and category filters applied at the source, so the list AND the
  // month summary both reflect the selection. Same semantics as
  // `matchesAgendaFilter` on the dashboard: empty selection shows everything;
  // with members selected only payments assigned to at least one of them pass
  // (unassigned ones hide).
  const visiblePayments = useMemo(() => {
    if (selectedPersonIds.size === 0 && selectedCategoryIds.size === 0) return payments;
    return payments.filter((p) => {
      if (
        selectedPersonIds.size > 0 &&
        !(byPayment.get(p.id) ?? []).some((id) => selectedPersonIds.has(id))
      ) {
        return false;
      }
      return matchesCategoryFilter(p.category_id, selectedCategoryIds);
    });
  }, [payments, byPayment, selectedPersonIds, selectedCategoryIds]);

  const visibleHistory = useMemo(() => {
    if (selectedPersonIds.size === 0 && selectedCategoryIds.size === 0) return history;
    return history.filter((entry) => {
      if (
        selectedPersonIds.size > 0 &&
        !(byPayment.get(entry.payment_id) ?? []).some((id) => selectedPersonIds.has(id))
      ) {
        return false;
      }
      return matchesCategoryFilter(
        categoryByPayment.get(entry.payment_id) ?? null,
        selectedCategoryIds,
      );
    });
  }, [history, byPayment, categoryByPayment, selectedPersonIds, selectedCategoryIds]);

  const combinedList = useMemo(
    () =>
      computeCombinedList({
        payments: visiblePayments,
        history: visibleHistory,
        selectedMonth,
        overridesByKey,
      }),
    [visiblePayments, visibleHistory, selectedMonth, overridesByKey],
  );

  // Not while searching: there a late bill is one of the hits, with its own chip.
  const overdueList = useMemo(
    () =>
      searchActive
        ? []
        : computeOverdueList({
            payments: visiblePayments,
            selectedMonth,
            overridesByKey,
            today: todayStr,
          }),
    [searchActive, visiblePayments, selectedMonth, overridesByKey, todayStr],
  );

  // The rows left for the day-by-day list, the late ones being in their own block.
  const restOfList = useMemo(() => {
    const overdueIds = new Set(overdueList.map((item) => item.id));
    return combinedList.filter((item) => !overdueIds.has(item.id));
  }, [combinedList, overdueList]);

  // Search mode: match name/description over ALL payments (live rows, every
  // month, ignoring the hide-paid toggle), newest due date first. The month and
  // paid filters would hide exactly what the user is trying to find.
  const searchResults = useMemo<PaymentListItemUnion[]>(() => {
    if (!searchActive) return [];
    const q = searchTerm.trim().toLowerCase();
    const items: PaymentListItemUnion[] = visiblePayments
      .filter(
        (p) => p.name.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q),
      )
      .map((payment) => livePaymentRow(payment, overridesByKey));
    items.sort((a, b) => b.due_date.localeCompare(a.due_date));
    return items;
  }, [searchActive, searchTerm, visiblePayments, overridesByKey]);

  const displayedList = useMemo<PaymentListItemUnion[]>(() => {
    if (searchActive) return searchResults;
    if (showPaid) return restOfList;
    return restOfList.filter((item) => {
      // The default view hides everything RESOLVED - paid AND canceled - so the
      // list shows only what's still outstanding. Paused rows stay (they're on
      // hold, not done); resolved occurrences remain in the history popup.
      if (item.type === "history") return false;
      if (item.type === "payment" && item.is_paid) return false;
      const override = "override" in item ? item.override : null;
      if (override?.action === "cancel") return false;
      return true;
    });
  }, [searchActive, searchResults, restOfList, showPaid]);

  // How many resolved rows the default view is hiding - feeds the quiet
  // hidden-count link under the list.
  const hiddenResolvedCount =
    searchActive || showPaid ? 0 : restOfList.length - displayedList.length;

  // Long lists (all-time view, search) reveal in pages of PAGE_SIZE.
  // Any filter change starts from the first page again. Adjusted during render
  // instead of in an effect to avoid a cascading render.
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const pageResetDeps = [
    selectedMonth,
    showPaid,
    searchTerm,
    selectedPersonIds,
    selectedCategoryIds,
  ] as const;
  const [pagedFor, setPagedFor] = useState(pageResetDeps);
  if (pageResetDeps.some((dep, i) => !Object.is(dep, pagedFor[i]))) {
    setPagedFor(pageResetDeps);
    setVisibleCount(PAGE_SIZE);
  }
  const pagedList = useMemo(
    () => displayedList.slice(0, visibleCount),
    [displayedList, visibleCount],
  );
  const remainingCount = displayedList.length - pagedList.length;

  const summary = useMemo(
    () =>
      computeSummary({
        payments: visiblePayments,
        history: visibleHistory,
        selectedMonth,
        overridesByKey,
      }),
    [visiblePayments, visibleHistory, selectedMonth, overridesByKey],
  );

  // Counts + next due date for the month summary card (a paid-of-total count, the next due date:
  // 15.07."). Canceled and paused occurrences are neither paid nor due.
  const monthStats = useMemo(() => {
    if (selectedMonth === "all") return null;
    let paidCount = 0;
    let dueCount = 0;
    let nextDue: string | null = null;
    for (const item of combinedList) {
      const override = "override" in item ? item.override : null;
      if (override?.action === "cancel") continue;
      if (item.type === "history") {
        if (item.status === "paid") paidCount += 1;
        continue;
      }
      if (item.type === "payment") {
        if (item.is_paused) continue;
        if (item.is_paid) {
          paidCount += 1;
          continue;
        }
      }
      dueCount += 1;
      if (item.due_date >= todayStr && (nextDue === null || item.due_date < nextDue)) {
        nextDue = item.due_date;
      }
    }
    return { paidCount, totalCount: paidCount + dueCount, nextDue };
  }, [combinedList, selectedMonth, todayStr]);

  const filtersActive = selectedPersonIds.size > 0 || selectedCategoryIds.size > 0 || showPaid;
  const resetFilters = () => {
    setSelectedPersonIds(new Set());
    setSelectedCategoryIds(new Set());
    setShowPaid(false);
  };

  // The late block needs no history, so it is there at once on the way from Danas.
  const billsLoading = paymentsQuery.isLoading || overridesLoading;
  const isLoading = billsLoading || historyQuery.isLoading;
  const showEmpty = !isLoading && displayedList.length === 0 && overdueList.length === 0;
  const emptyListMessage = searchActive
    ? "Nema plaćanja koja odgovaraju pretrazi."
    : combinedList.length === 0
      ? selectedPersonIds.size > 0 || selectedCategoryIds.size > 0
        ? "Nema plaćanja za izabrane filtere."
        : "Nema plaćanja za prikaz."
      : "Nema neplaćenih stavki - sve za ovaj mesec je rešeno. 🎉";

  /* --- Action handlers -------------------------------------------------- */

  const openAdd = () => {
    setEditingPayment(null);
    setEditingHasHistory(false);
    setFormError(null);
    setAddInitialName(null);
    setDialogOpen(true);
  };

  const openAddWithName = (name: string) => {
    setEditingPayment(null);
    setEditingHasHistory(false);
    setFormError(null);
    setAddInitialName(name);
    setDialogOpen(true);
  };

  const openEdit = async (payment: Payment) => {
    setEditingPayment(payment);
    setFormError(null);
    setDialogOpen(true);
    // Async - disable recurrence radios if payment_history exists.
    try {
      setEditingHasHistory(await hasPaymentHistory(payment.id));
    } catch {
      setEditingHasHistory(false);
    }
  };

  const handleSubmit = async (payload: PaymentFormPayload) => {
    setFormError(null);
    try {
      if (editingPayment) {
        await updatePayment.mutateAsync({ payment: editingPayment, payload });
      } else {
        await createPayment.mutateAsync(payload);
      }
      setDialogOpen(false);
      setEditingPayment(null);
      setEditingHasHistory(false);
    } catch (err) {
      const fallback = editingPayment
        ? "Greška pri izmeni plaćanja"
        : "Greška pri dodavanju plaćanja";
      setFormError(err instanceof Error && err.message ? err.message : fallback);
    }
  };

  const handleDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (!open) {
      setEditingPayment(null);
      setEditingHasHistory(false);
      setFormError(null);
      setAddInitialName(null);
    }
  };

  // Row tap → the right detail popup. The live occurrence carries the full
  // manage dialog (mark paid / pause / reschedule / cancel / delete / edit);
  // paid, skipped and upcoming rows open the read-only occurrence dialog. The
  // live row's `due_date` is the EFFECTIVE (rescheduled) date, but the manage
  // dialog keys overrides off the ORIGINAL due_date - so hand it the raw
  // payment from the query, not the transformed row item.
  const handleSelect = (item: PaymentListItemUnion) => {
    if (item.type === "payment") {
      setSelectedPayment(payments.find((p) => p.id === item.id) ?? null);
    } else {
      setSelectedOccurrence(item);
    }
  };

  // Underlying series row for the selected occurrence (history / upcoming) -
  // powers that dialog's edit / history.
  const occurrencePaymentId = selectedOccurrence
    ? selectedOccurrence.type === "history"
      ? selectedOccurrence.payment_id
      : selectedOccurrence.paymentId
    : null;
  const occurrencePayment = occurrencePaymentId
    ? (payments.find((p) => p.id === occurrencePaymentId) ?? null)
    : null;

  return (
    <div className="animate-fade-in">
      {/* The bottom bar's "+" is the touch entry point; on desktop the button
          sits in the Novac header with the rest of the chrome, so it stays put
          across all three tabs instead of floating over each view's content. */}
      {addSlot
        ? createPortal(
            <HeaderIconButton
              icon={PlusIcon}
              label="Dodaj plaćanje"
              onClick={openAdd}
              className="hidden lg:grid"
            />,
            addSlot,
          )
        : null}

      {/* One swipeable line, same shape as Danas / Kalendar / Aktivnosti: the
          neutral chip first, then the facets, then a chip per member. The
          members used to hide behind a sheet trigger here alone, which meant
          two different member pickers in one app. */}
      <FilterChipRow className="mb-3" ariaLabel="Filter plaćanja">
        <FilterChip active={!filtersActive} onToggle={resetFilters}>
          Sva
        </FilterChip>
        <CategoryFilterChip selected={selectedCategoryIds} onChange={setSelectedCategoryIds} />
        <FilterChip active={showPaid} onToggle={() => setShowPaid((v) => !v)}>
          Samo plaćena
        </FilterChip>
        {/* Same member chips as Danas / Kalendar, emoji and all - this row used
            to draw its own, without them. One member = nobody to narrow to, and
            the shared component drops itself on that rule. */}
        <MemberFilterChips selected={selectedPersonIds} onToggle={togglePerson} />
      </FilterChipRow>

      {billsLoading ? null : (
        <OverduePayments
          className="mb-3"
          items={overdueList}
          byPayment={byPayment}
          onSelect={handleSelect}
        />
      )}

      {/* Summary - one card: how far through the month's bills we are. */}
      {!searchActive && combinedList.length > 0 ? (
        summary.type === "all" ? (
          <MoneyCard className="px-3.5 py-3.5">
            <div className="flex items-center gap-2 text-xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
              <span className="size-1.5 rounded-full bg-warn" />
              Ukupno za platiti
            </div>
            <div className="mt-1 text-[22px] font-bold tracking-[-0.03em] tabular-nums">
              <Amount value={summary.total} />
            </div>
          </MoneyCard>
        ) : (
          <MoneyCard className="px-3.5 py-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                Plaćeno ovog meseca
              </span>
              {monthStats && monthStats.totalCount > 0 ? (
                <span className="text-xs font-semibold tabular-nums text-muted-foreground">
                  {monthStats.paidCount} od {monthStats.totalCount}
                </span>
              ) : null}
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
              <span className="text-[22px] font-bold tracking-[-0.03em] tabular-nums">
                <Amount value={summary.paidTotal} />
              </span>
              <span className="text-[13px] font-semibold tabular-nums text-muted-foreground">
                od <Amount value={summary.paidTotal + summary.unpaidTotal} />
              </span>
            </div>
            <ProgressTrack
              className="mt-2.5"
              segments={[
                {
                  key: "paid",
                  pct:
                    summary.paidTotal + summary.unpaidTotal > 0
                      ? Math.max(
                          (summary.paidTotal / (summary.paidTotal + summary.unpaidTotal)) * 100,
                          summary.paidTotal > 0 ? 2 : 0,
                        )
                      : 0,
                  className: "bg-pos",
                },
              ]}
            />
            <div className="mt-2 flex items-center justify-between gap-2 text-[12.5px] font-normal text-muted-foreground">
              {summary.unpaidTotal > 0 ? (
                <span>
                  Preostalo{" "}
                  <span className="font-bold tabular-nums text-foreground">
                    <Amount value={summary.unpaidTotal} />
                  </span>
                </span>
              ) : (
                <span className="font-semibold text-pos">
                  {overdueList.length > 0 ? "Za ovaj mesec je sve plaćeno" : "Sve je plaćeno 🎉"}
                </span>
              )}
              {monthStats?.nextDue && summary.unpaidTotal > 0 ? (
                <span>Sledeće: {formatDate(monthStats.nextDue)}</span>
              ) : null}
            </div>
          </MoneyCard>
        )
      ) : null}

      {searchActive ? (
        <p className="mt-3 text-xs font-normal text-muted-foreground">
          Rezultati pretrage obuhvataju sve mesece (filteri meseca i plaćenih se ne primenjuju).
        </p>
      ) : null}

      {isLoading ? <PaymentListSkeleton className="mt-6" /> : null}

      {showEmpty ? (
        payments.length === 0 && history.length === 0 ? (
          <EmptyState
            className="mt-6"
            icon={BanknotesIcon}
            tone="amber"
            title="Sva porodična plaćanja na jednom mestu"
            description="Kirija, struja, vrtić... Dodaj plaćanje i stiže podsetnik pre roka."
            action={{ label: "Dodaj plaćanje", onClick: openAdd }}
            examples={["Kirija", "Struja", "Internet", "Vrtić"].map((name) => ({
              label: name,
              onClick: () => openAddWithName(name),
            }))}
          />
        ) : (
          <EmptyState className="mt-6" variant="filter" description={emptyListMessage} />
        )
      ) : null}

      {!isLoading && pagedList.length > 0 ? (
        <div className="mt-4">
          <PaymentTimeline
            items={pagedList}
            byPayment={byPayment}
            onSelect={handleSelect}
            flat={searchActive}
          />
        </div>
      ) : null}

      {remainingCount > 0 ? (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}>
            Prikaži još ({remainingCount})
          </Button>
        </div>
      ) : null}

      {/* Quiet reveal for the default hide-resolved view (Gmail-style). */}
      {hiddenResolvedCount > 0 ? (
        <div className="mt-4 text-center text-[12.5px] font-normal text-muted-foreground">
          Sakriveno {hiddenResolvedCount}{" "}
          {hiddenResolvedCount === 1 ? "plaćeno/otkazano" : "plaćenih/otkazanih"} ·{" "}
          <button
            type="button"
            onClick={() => setShowPaid(true)}
            className="px-1 py-1.5 font-bold text-accent-deep underline-offset-4 hover:underline"
          >
            Prikaži
          </button>
        </div>
      ) : null}

      <PaymentFormDialog
        open={dialogOpen}
        onOpenChange={handleDialogOpenChange}
        payment={editingPayment}
        initialName={addInitialName ?? undefined}
        initialPersonIds={editingPayment ? (byPayment.get(editingPayment.id) ?? []) : []}
        hasHistory={editingHasHistory}
        error={formError}
        saving={createPayment.isPending || updatePayment.isPending}
        onSubmit={(payload) => {
          void handleSubmit(payload);
        }}
      />

      <PaymentDetailDialog
        open={!!selectedPayment}
        onOpenChange={(open) => {
          if (!open) setSelectedPayment(null);
        }}
        payment={selectedPayment}
        personIds={selectedPayment ? (byPayment.get(selectedPayment.id) ?? []) : []}
        onEdit={(p) => {
          void openEdit(p);
        }}
      />

      <PaymentOccurrenceDialog
        open={!!selectedOccurrence}
        onOpenChange={(open) => {
          if (!open) setSelectedOccurrence(null);
        }}
        item={selectedOccurrence}
        personIds={occurrencePaymentId ? (byPayment.get(occurrencePaymentId) ?? []) : []}
        payment={occurrencePayment}
        onEdit={(p) => {
          void openEdit(p);
        }}
      />
    </div>
  );
}
