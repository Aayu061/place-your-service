/**
 * S14 R1 (F6): working days and the enquiry deadlines. A working day is Monday to Saturday in India time
 * (Asia/Kolkata, UTC+05:30, no daylight saving); Sundays are skipped; public holidays are not tracked.
 * Nothing here closes or messages anyone: the deadlines only flag a line for staff.
 */

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** Formats an instant (ms) as an ISO string in India time: `2026-12-14T13:00:00+05:30`. */
function formatIst(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().replace(/\.\d{3}Z$/, '+05:30');
}

/**
 * The India time `n` working days after `fromIso`. The time of day is kept. A start on a Sunday counts from the
 * Monday after it (same time of day), so Sunday + 1 is Tuesday. Throws on an unreadable date.
 */
export function addWorkingDays(fromIso: string, n: number): string {
  const start = new Date(fromIso).getTime();
  if (!Number.isFinite(start)) throw new Error(`Invalid date: ${fromIso}`);
  // work on an "IST wall clock" shifted into UTC fields, so getUTCDay() is the India weekday
  let wall = start + IST_OFFSET_MS;
  if (new Date(wall).getUTCDay() === 0) wall += DAY_MS;
  for (let i = 0; i < n; i++) {
    wall += DAY_MS;
    if (new Date(wall).getUTCDay() === 0) wall += DAY_MS;
  }
  return formatIst(wall - IST_OFFSET_MS);
}

export type DueFlag = 'ON_TIME' | 'OVERDUE' | 'ESCALATE';
export type DueState = {
  handoverDueAt: string | null;
  priceDueAt: string | null;
  escalateAt: string | null;
  flag: DueFlag | null;
};

export const HANDOVER_DUE_DAYS = 1;
export const PRICE_DUE_DAYS = 2;
export const ESCALATE_DAYS = 5;

const OPEN_STATUSES = new Set(['QUOTE_PENDING', 'QUOTED']);

/**
 * Deadlines of one enquiry line (spec F6). `approvedAt` is the time PYS approved the enquiry.
 * - Outside seller: hand-over due 1 working day after approval; price due 2 and escalation 5 working days after the hand-over.
 * - ESS line: no hand-over; the price clock starts at approval; no escalation.
 * - flag: null for QUOTED and closed lines; ESCALATE from the escalation time; OVERDUE from the current due time.
 * - A closed line has no dates at all.
 */
export function dueState(
  line: { approvedAt: string; sellerNotifiedAt: string | null; status: string; isFirstParty: boolean },
  nowIso: string,
): DueState {
  const none: DueState = { handoverDueAt: null, priceDueAt: null, escalateAt: null, flag: null };
  if (!OPEN_STATUSES.has(line.status)) return none;

  const handoverDueAt = !line.isFirstParty && !line.sellerNotifiedAt ? addWorkingDays(line.approvedAt, HANDOVER_DUE_DAYS) : null;
  const priceStart = line.sellerNotifiedAt ?? (line.isFirstParty ? line.approvedAt : null);
  const priceDueAt = priceStart ? addWorkingDays(priceStart, PRICE_DUE_DAYS) : null;
  const escalateAt = !line.isFirstParty && line.sellerNotifiedAt ? addWorkingDays(line.sellerNotifiedAt, ESCALATE_DAYS) : null;

  let flag: DueFlag | null = null;
  if (line.status === 'QUOTE_PENDING') {
    const now = new Date(nowIso).getTime();
    const reached = (iso: string | null) => iso !== null && now >= new Date(iso).getTime();
    if (reached(escalateAt)) flag = 'ESCALATE';
    else if (reached(handoverDueAt ?? priceDueAt)) flag = 'OVERDUE';
    else flag = 'ON_TIME';
  }
  return { handoverDueAt, priceDueAt, escalateAt, flag };
}
