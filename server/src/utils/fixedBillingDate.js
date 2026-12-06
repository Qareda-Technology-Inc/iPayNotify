/**
 * Fixed monthly billing dates: the renewal day never moves, even when paid late. Dates are whole days at 00:00 UTC,
 * which is also Ghana time (Africa/Accra is UTC+0 all year).
 */
export const DAY_MS = 86400000;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** Midnight UTC of the calendar day of `d`. */
export function startOfDay(d) {
  const x = new Date(d);
  return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()));
}

/** "2027-01-05" or a Date → midnight UTC of that day; null when not a real date. */
export function parseDay(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : startOfDay(value);
  const s = String(value || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  const [y, mo, da] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  if (mo < 0 || mo > 11 || da < 1 || da > daysInMonth(y, mo)) return null;
  return new Date(Date.UTC(y, mo, da));
}

/**
 * The due date `months` after `due`, on `billingDay`. A billing day of 31 falls on the
 * last day of shorter months (28/29 Feb, 30 Apr…) and goes back to the 31st after.
 */
export function addBillingMonths(due, months, billingDay) {
  const d = new Date(due);
  const total = d.getUTCMonth() + Math.floor(Number(months) || 0);
  const year = d.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const day = Math.min(Math.max(1, Math.floor(Number(billingDay) || d.getUTCDate())), daysInMonth(year, month));
  return new Date(Date.UTC(year, month, day));
}

/** Whole days from today to `date` (negative once it has passed). */
export function daysFromToday(date, now = new Date()) {
  return Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / DAY_MS);
}
