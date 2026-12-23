import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  useIsDesktop,
} from "@/components/ui/responsive-dialog";
import { SheetStackHeader, SheetStackViews, useSheetStack } from "@/components/common/SheetStack";
import { useCurrencyAmount } from "@/components/common/CurrencyAmountField";
import { CategoryGridPicker } from "@/components/budget/CategoryGridPicker";
import {
  PaymentForm,
  initialPaymentFormState,
  type PaymentFormPayload,
  type PaymentFormState,
  type PaymentFormViewKind,
} from "@/components/payments/PaymentForm";
import { PaymentDetailsSheet, PaymentTipSheet } from "@/components/payments/PaymentFormSheets";
import {
  paymentLinkSeed,
  parsePaymentLinkSeed,
  type PaymentLinkValue,
} from "@/components/payments/PaymentLinkField";
import { PaymentLinkPickerSheet } from "@/components/payments/PaymentLinkPickerSheet";
import type { Payment } from "@/types/database";
import { useToday } from "@/hooks/useToday";
import { preloadReceiptScanDialog } from "@/components/budget/receipt/lazyReceiptScanDialog";

export type PaymentFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  payment: Payment | null;
  /**
   * Add mode only - pre-fills the name (starter-chip "+ Kirija" on the empty
   * state). Ignored while editing.
   */
  initialName?: string;
  /**
   * Add mode only - pre-links the payment (add-payment from an activity
   * detail). Ignored while editing.
   */
  initialLink?: PaymentLinkValue | null;
  /** Assignees of the payment being edited; empty/omitted when adding. */
  initialPersonIds?: string[];
  /** When the payment already has history, recurrence type radios get disabled. */
  hasHistory?: boolean;
  /** Inline error banner shown above the form (e.g. mutation failure). */
  error?: string | null;
  saving?: boolean;
  onSubmit: (payload: PaymentFormPayload) => void;
  /** When adding, offers a scan-receipt shortcut into the receipt scanner. */
  onScanReceipt?: () => void;
};

// "link" is one level deeper than the other sub-views: more details -> link to.
type View = { kind: "form" | PaymentFormViewKind | "link" };

const personIdsFromSeed = (seed: string) => (seed ? seed.split(",") : []);

/** The loaded assignees with the user's changes, which they made to `before`. */
function withPicks(loaded: string[], before: string[], picked: string[]): string[] {
  const isRemoved = (id: string) => before.includes(id) && !picked.includes(id);
  const added = picked.filter((id) => !before.includes(id) && !loaded.includes(id));
  return [...loaded.filter((id) => !isRemoved(id)), ...added];
}

/**
 * The "Brzi unos" shell around PaymentForm.
 *
 * Owns three things the form itself must not:
 *   - the SheetStack - the mobile picker rows (payment type / category /
 *     more details) push sub-views into this same sheet, "back" pops;
 *   - the form state + currency control - lifted here so the SheetStack's
 *     sub-view opening over the form (which remounts the form's subtree
 *     behind it) can't drop what the user already typed;
 *   - the reseed: state resets on every open and when the edited payment
 *     changes. Its assignees load on their own and change nothing else.
 *
 * On desktop (sm+) the form renders fully expanded and none of the sub-views
 * are reachable - the dialog behaves exactly like the pre-redesign one.
 * The parent page still wires submit → mutation.
 */
export function PaymentFormDialog({
  open,
  onOpenChange,
  payment,
  initialName,
  initialLink,
  initialPersonIds,
  hasHistory,
  error,
  saving,
  onSubmit,
  onScanReceipt,
}: PaymentFormDialogProps) {
  const today = useToday();
  const stack = useSheetStack<View>(open, onOpenChange, { kind: "form" });
  const seedName = payment ? undefined : initialName;
  const seedLink = payment ? null : (initialLink ?? null);
  const [form, setForm] = useState<PaymentFormState>(() => ({
    ...initialPaymentFormState(payment, initialPersonIds ?? [], today.str),
    ...(seedName ? { name: seedName } : null),
    ...(seedLink ? { link: seedLink } : null),
  }));
  const ca = useCurrencyAmount(payment, form.due_date);
  const { reset: resetCurrency } = ca;
  const { reset: resetStack } = stack;

  // Serialized, because callers build a fresh array on every render.
  const personSeed = (initialPersonIds ?? []).join(",");
  // Same trick for the link - callers build `initialLink` inline.
  const linkSeed = paymentLinkSeed(seedLink);
  // Read through refs so a midnight rollover or reloaded assignees don't wipe a
  // form mid-typing. Synced in an effect declared before the reseed effect, so
  // the reseed always reads the current values without depending on them.
  const todayRef = useRef(today.str);
  const personSeedRef = useRef(personSeed);
  useEffect(() => {
    todayRef.current = today.str;
    personSeedRef.current = personSeed;
  }, [today.str, personSeed]);

  // The assignees can load after the form opened, and load again when a save
  // stopped halfway. What the user typed and picked stays, so that they can save
  // again. Adjusted during render instead of in an effect.
  const savedPersonIds = personIdsFromSeed(personSeed);
  const [filledPersonSeed, setFilledPersonSeed] = useState(personSeed);
  if (personSeed !== filledPersonSeed) {
    setFilledPersonSeed(personSeed);
    setForm((s) => ({
      ...s,
      personIds: withPicks(savedPersonIds, personIdsFromSeed(filledPersonSeed), s.personIds),
    }));
  }

  // The dialog stays mounted at the route level, so state must reseed on
  // every open - and while open, whenever the edited entity itself changes.
  useEffect(() => {
    if (!open) return;
    const link = parsePaymentLinkSeed(linkSeed);
    setForm({
      ...initialPaymentFormState(
        payment,
        personIdsFromSeed(personSeedRef.current),
        todayRef.current,
      ),
      ...(payment ? null : initialName ? { name: initialName } : null),
      ...(payment || !link ? null : { link }),
    });
    resetCurrency(payment?.currency, payment?.exchange_rate);
    resetStack();
  }, [open, payment, initialName, linkSeed, resetCurrency, resetStack]);

  // Warm the scanner chunk while the form is open - same reason as
  // ExpenseFormDialog: a cold hop otherwise reads as "the dialog just closed".
  useEffect(() => {
    if (open && onScanReceipt) preloadReceiptScanDialog();
  }, [open, onScanReceipt]);

  const title = payment ? "Izmeni plaćanje" : "Dodaj plaćanje";
  const isDesktop = useIsDesktop();

  // Mobile root view pins the actions below the scroll area (thumb reach,
  // nothing hides behind them); the submit reaches the form via `form=`.
  // Desktop and sub-views keep no pinned bar.
  const mobileFooterFor = (view: View) =>
    !isDesktop && view.kind === "form" ? (
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => onOpenChange(false)}
          disabled={saving}
        >
          Odustani
        </Button>
        <Button type="submit" form="payment-form" disabled={saving} className="flex-1">
          {payment ? "Sačuvaj izmene" : "Dodaj"}
        </Button>
      </div>
    ) : undefined;

  return (
    <SheetStackViews
      stack={stack}
      render={(view) => (
        <ResponsiveDialogContent stickyFooter={mobileFooterFor(view)}>
          {view.kind === "form" ? (
            <>
              <ResponsiveDialogHeader>
                <ResponsiveDialogTitle>{title}</ResponsiveDialogTitle>
              </ResponsiveDialogHeader>
              {error ? (
                <div className="mb-4 rounded-lg bg-neg-soft p-3 text-sm font-normal text-neg">
                  {error}
                </div>
              ) : null}
              <PaymentForm
                form={form}
                setForm={setForm}
                ca={ca}
                payment={payment}
                savedPersonIds={savedPersonIds}
                hasHistory={hasHistory}
                saving={saving}
                // The form is still there while the sheet slides away, and saving an
                // edited bill once more would then go out as adding a new one.
                onSubmit={(payload) => open && onSubmit(payload)}
                onCancel={() => onOpenChange(false)}
                onOpenView={(kind) => stack.push({ kind })}
                onScanReceipt={onScanReceipt}
              />
            </>
          ) : view.kind === "tip" ? (
            <>
              <SheetStackHeader title="Tip plaćanja" onBack={stack.pop} />
              <PaymentTipSheet
                form={form}
                setForm={setForm}
                hasHistory={!!hasHistory}
                isEdit={!!payment?.id}
              />
            </>
          ) : view.kind === "category" ? (
            <>
              <SheetStackHeader title="Kategorija" onBack={stack.pop} />
              <CategoryGridPicker
                value={form.category_id}
                onChange={(category_id) => {
                  setForm((s) => ({ ...s, category_id }));
                  // Nothing else to configure here - selection pops right back.
                  stack.pop();
                }}
              />
            </>
          ) : view.kind === "link" ? (
            <>
              <SheetStackHeader title="Poveži sa" onBack={stack.pop} />
              <PaymentLinkPickerSheet
                value={form.link}
                onChange={(link) => setForm((s) => ({ ...s, link }))}
                onDone={stack.pop}
                suggest={payment?.id ? null : { name: form.name, date: form.due_date }}
              />
            </>
          ) : (
            <>
              <SheetStackHeader title="Detalji" onBack={stack.pop} />
              <PaymentDetailsSheet
                form={form}
                setForm={setForm}
                isEdit={!!payment?.id}
                onOpenLink={() => stack.push({ kind: "link" })}
              />
            </>
          )}
        </ResponsiveDialogContent>
      )}
    />
  );
}
