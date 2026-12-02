// Who may cancel an order, and when. Used by the commerce route and unit-tested on its own.
export type CancelInput = {
  role: "customer" | "vendor" | "operations" | "admin";
  status: string;
  /** a payment on the order is paid, captured, successful or refunded */
  paid: boolean;
  /** the order is a Food Drop, paid at the store */
  foodDrop: boolean;
  /** delivery date, YYYY-MM-DD */
  scheduledDate?: string | null;
  /** today's date, YYYY-MM-DD */
  today: string;
};

const OPEN_STATES = ["awaiting_payment", "awarded", "payment_failed", "expired"];
const CLOSED_STATES = ["completed", "delivered", "cancelled", "cancellation_requested"];

/**
 * Operations and admin can always cancel (they handle refunds). A customer or a vendor may cancel only an order that has not been
 * paid. One exception, for the customer only: a delivery whose date has already passed without being delivered can be closed,
 * because the plan's unused deliveries are not refunded, so closing it moves no money.
 */
export function canCancelOrder(input: CancelInput): boolean {
  if (input.role === "operations" || input.role === "admin") return true;
  const state = input.status.toLowerCase();
  if (!input.paid && !input.foodDrop && OPEN_STATES.includes(state)) return true;
  const missedDelivery = input.role === "customer" && !input.foodDrop && Boolean(input.scheduledDate) && String(input.scheduledDate) < input.today && !CLOSED_STATES.includes(state);
  return missedDelivery;
}
