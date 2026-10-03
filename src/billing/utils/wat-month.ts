/**
 * West Africa Time (UTC+1) calendar month utilities for billing.
 * "A calendar month" means WAT, resetting at 00:00 WAT on the 1st.
 */

const WAT_OFFSET_MS = 60 * 60 * 1000; // UTC+1

export function watMonthBounds(date: Date = new Date()): { start: Date; end: Date } {
  const watTime = new Date(date.getTime() + WAT_OFFSET_MS);
  const year = watTime.getUTCFullYear();
  const month = watTime.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1) - WAT_OFFSET_MS);
  const nextMonth = new Date(Date.UTC(year, month + 1, 1) - WAT_OFFSET_MS);
  return { start, end: nextMonth };
}

export function isInCurrentWatMonth(date: Date): boolean {
  const { start, end } = watMonthBounds();
  return date >= start && date < end;
}
