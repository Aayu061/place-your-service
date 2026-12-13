/**
 * S14 R1 (F6): what staff may do with one AC enquiry line. Pure rules; the service loads the line and seller,
 * asks here, and turns a refusal into a 409. The marketplace switch and the product's publish state are never
 * checked here: a line PYS already approved keeps its workflow whatever happens to the product or the switch.
 */

export const LINE_TRANSITIONS: Record<string, string[]> = {
  QUOTE_PENDING: ['QUOTED', 'FULFILLED', 'CANCELLED'],
  QUOTED: ['QUOTED', 'FULFILLED', 'CANCELLED'],
  FULFILLED: [],
  CANCELLED: [],
};

export const OPEN_LINE_STATUSES = ['QUOTE_PENDING', 'QUOTED'] as const;

export interface RuleLine {
  line_status: string;
  seller_notified_at: string | null;
}
export interface RuleSeller {
  is_first_party: boolean;
  status: string;
}
export type Rule = { ok: true } | { ok: false; message: string };

const OK: Rule = { ok: true };
const no = (message: string): Rule => ({ ok: false, message });

export function canTransition(from: string, to: string): boolean {
  return (LINE_TRANSITIONS[from] ?? []).includes(to);
}

const closedMessage = 'This enquiry is not approved yet or is already closed.';
const suspendedMessage = 'This seller is not active. Reactivate the seller first.';

/** Price: the line is open, the seller is active, and an outside seller has been sent the details first. */
export function canQuote(line: RuleLine, seller: RuleSeller): Rule {
  if (!canTransition(line.line_status, 'QUOTED')) return no(closedMessage);
  if (seller.status !== 'ACTIVE') return no(suspendedMessage);
  if (!seller.is_first_party && !line.seller_notified_at) return no('Send the details to the seller before saving their price.');
  return OK;
}

/** Hand-over: outside sellers only, active, line open. */
export function canHandover(line: RuleLine, seller: RuleSeller): Rule {
  if (!canTransition(line.line_status, 'QUOTED')) return no(closedMessage);
  if (seller.is_first_party) return no('ESS lines need no hand-over.');
  if (seller.status !== 'ACTIVE') return no(suspendedMessage);
  return OK;
}

/** Close: not taken is always allowed on an open line (a suspended seller's enquiry must be closable); sold needs an active seller. */
export function canClose(line: RuleLine, seller: RuleSeller, result: 'SOLD' | 'NOT_TAKEN'): Rule {
  const to = result === 'SOLD' ? 'FULFILLED' : 'CANCELLED';
  if (!canTransition(line.line_status, to)) return no(closedMessage);
  // R10-5 (amended): a suspended seller's line that was already quoted may still be closed as sold.
  if (result === 'SOLD' && seller.status !== 'ACTIVE' && !(seller.status === 'SUSPENDED' && line.line_status === 'QUOTED')) return no(suspendedMessage);
  return OK;
}
