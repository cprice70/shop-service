const FIRST_YEAR = 1;
const LAST_YEAR = 9999;

/**
 * A marketplace's ship-by deadline as a real instant, or null.
 *
 * Takes what a connector hands over (a Date, or Amazon's ISO string) and returns
 * it only when it is a date subscribers can read back: a valid time whose UTC year
 * has four digits, since toISOString() writes any other year in an expanded form.
 * Everything else is null and never throws, because a wrong deadline is worse than
 * none and a bad one must not cost the order. Nothing is computed, and the instant
 * is kept whole: Walmart's is an evening cutoff, not the end of a day.
 */
export function deadlineOf(value: unknown): Date | null {
  let date: Date;
  if (value instanceof Date) {
    date = new Date(value.getTime());
  } else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value.trim())) {
    date = new Date(value.trim());
  } else {
    return null;
  }

  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= FIRST_YEAR && year <= LAST_YEAR ? date : null;
}
