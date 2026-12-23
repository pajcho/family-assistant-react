import { Suspense, useState } from "react";

import { ExpenseFormDialog } from "@/components/budget/ExpenseFormDialog";
import type { ExpenseFormPayload } from "@/components/budget/ExpenseForm";
import { ReceiptExpenseDialog } from "@/components/budget/ReceiptExpenseDialog";
// Same lazy chunk as Novac - camera + zxing stay out of the main bundle.
import { ReceiptScanDialog } from "@/components/budget/receipt/lazyReceiptScanDialog";
import { PaymentDetailDialog } from "@/components/payments/PaymentDetailDialog";
import { useDeleteExpense, useUpdateExpense } from "@/hooks/useExpenses";
import { usePaymentParticipants } from "@/hooks/usePaymentParticipants";
import { usePaymentById } from "@/hooks/usePayments";
import type { Expense, Payment } from "@/types/database";

export type LinkedMoneyTarget =
  | { kind: "payment"; payment: Payment }
  | { kind: "expense"; expense: Expense };

export type LinkedMoneyViewerProps = {
  /** The tapped linked-money row; null renders nothing. */
  target: LinkedMoneyTarget | null;
  /** Called when the popup is dismissed (the host sheet comes back). */
  onClose: () => void;
};

/**
 * Detail popup for a money row tapped inside another entity's detail sheet
 * (event / birthday / activity occurrence). The HOST hides its own sheet
 * while `target` is set (`open={… && !target}`) and returns when this closes -
 * the same hide-don't-close trick as the payment sheet's link editor, so two
 * overlays never fight over the body scroll lock.
 *
 * Routing mirrors the Budget page rows: payments open the full
 * `PaymentDetailDialog` (its "Izmeni" self-hosts the edit form), receipt
 * expenses open the receipt detail, manual expenses open the edit form.
 */
export function LinkedMoneyViewer({ target, onClose }: LinkedMoneyViewerProps) {
  const { byPayment } = usePaymentParticipants();
  const livePayment = usePaymentById(target?.kind === "payment" ? target.payment.id : null).data;
  const updateExpense = useUpdateExpense();
  const deleteExpense = useDeleteExpense();
  const [expenseError, setExpenseError] = useState<string | null>(null);
  // Scan-receipt on a manual row swaps this popup for the scanner in
  // attach mode - same request, one level of the same flow.
  const [attaching, setAttaching] = useState(false);

  // Each new target starts clean. Adjusted during render instead of in an
  // effect, so a new target never renders with the previous one's state.
  const [seededTarget, setSeededTarget] = useState(target);
  if (target !== seededTarget) {
    setSeededTarget(target);
    setExpenseError(null);
    setAttaching(false);
  }

  const handleDismiss = (open: boolean) => {
    if (!open) onClose();
  };

  if (!target) return null;

  if (target.kind === "payment") {
    // The target is the bill as it was when tapped, and "Izmeni" comes back to
    // this sheet: show a newer version once there is one, or paying, moving and
    // skipping would be refused for the old due date. The tapped bill stays
    // otherwise, because the sheet goes back to its first view on a new object.
    const isNewer = !!livePayment && livePayment.updated_at > target.payment.updated_at;
    return (
      <PaymentDetailDialog
        open
        onOpenChange={handleDismiss}
        payment={isNewer ? livePayment : target.payment}
        personIds={byPayment.get(target.payment.id) ?? []}
      />
    );
  }

  const expense = target.expense;
  if (expense.source === "receipt") {
    return <ReceiptExpenseDialog open onOpenChange={handleDismiss} expense={expense} />;
  }

  const handleExpenseSubmit = async (payload: ExpenseFormPayload) => {
    setExpenseError(null);
    try {
      await updateExpense.mutateAsync({ id: expense.id, payload });
      onClose();
    } catch (err) {
      setExpenseError(
        err instanceof Error && err.message ? err.message : "Greška pri izmeni troška",
      );
    }
  };

  const handleExpenseDelete = async () => {
    try {
      await deleteExpense.mutateAsync(expense.id);
      onClose();
    } catch {
      // Toast surfaced by the hook; the form stays open for retry.
    }
  };

  if (attaching) {
    return (
      <Suspense fallback={null}>
        <ReceiptScanDialog open onOpenChange={handleDismiss} attachTo={expense} />
      </Suspense>
    );
  }

  return (
    <ExpenseFormDialog
      open
      onOpenChange={handleDismiss}
      expense={expense}
      error={expenseError}
      saving={updateExpense.isPending}
      onSubmit={(payload) => {
        void handleExpenseSubmit(payload);
      }}
      // Payment-sourced rows also land on this form; only a hand-typed one
      // with no receipt yet can take one on.
      onAttachReceipt={
        expense.source === "manual" && !expense.receipt_id && !expense.receipt_url
          ? () => setAttaching(true)
          : undefined
      }
      onDelete={() => {
        void handleExpenseDelete();
      }}
      deleting={deleteExpense.isPending}
    />
  );
}
