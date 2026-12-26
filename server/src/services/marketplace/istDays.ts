/**
 * India days for the Overview numbers, and reading every row of a query. A day is the calendar day in India time
 * (UTC+05:30, no daylight saving), so 00:10 in India counts on the new day, not on the UTC day before.
 */

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** The India day of an instant, as `2026-12-26`. */
export function istDay(iso: string): string {
  return new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The last `n` India days up to `nowIso`: oldest first, today last. */
export function lastIstDays(n: number, nowIso: string): string[] {
  const today = Date.parse(`${istDay(nowIso)}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(today - (n - 1 - i) * DAY_MS).toISOString().slice(0, 10));
}

const PAGE_SIZE = 1000;
/** Far above any real read here; only a server that ignores the range gets this far. */
const MAX_TOTAL_ROWS = 100_000;

/**
 * Every row of a query, page by page. `page` must apply `.range(from, to)` and a fixed total order. The next page
 * starts after the rows really received and only an empty page ends the read, so a server whose own limit is below
 * the page asked for loses nothing. A failed page or too many rows is an error, never a short answer.
 */
export async function readAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message?: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read rows: ${error.message ?? 'unknown error'}`);
    if (!data || data.length === 0) return rows;
    rows.push(...data);
    if (rows.length > MAX_TOTAL_ROWS) throw new Error('Failed to read rows: too many rows');
  }
}
