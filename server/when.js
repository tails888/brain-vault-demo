/**
 * Times on the owner's own clock ("2026-12-10 09:00"), and reminders that come round again:
 * every day, every week, every month or every year from the time first set.
 */

export const REPEATS = ['day', 'week', 'month', 'year'];

export function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return typeof zone === 'string' && zone.length < 64;
  } catch {
    return false;
  }
}

/** "2026-12-10 09:00" on the user's clock -> the moment it means. */
export function momentOf(local, zone) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(local);
  if (!m) return NaN;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (!zone || !validZone(zone)) return new Date(y, mo - 1, d, h, mi).getTime();
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const offsetAt = (ms) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first); // second pass settles the hours around a clock change
}

const pad = (n, width = 2) => String(n).padStart(width, '0');

/** The time `count` repeats after `start`. The 31st of a month lands on the last day of a shorter one. */
export function repeatOf(start, repeat, count) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(start);
  if (!m || !REPEATS.includes(repeat)) return start;
  const [y, mo, d] = m.slice(1, 4).map(Number);
  let date;
  if (repeat === 'day' || repeat === 'week') {
    date = new Date(Date.UTC(y, mo - 1, d + count * (repeat === 'week' ? 7 : 1)));
  } else {
    const months = mo - 1 + count * (repeat === 'year' ? 12 : 1);
    const lastDay = new Date(Date.UTC(y, months + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(y, months, Math.min(d, lastDay)));
  }
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${m[4]}`;
}

/**
 * For a repeating reminder first set for `start`: the latest time it was due (null before the first)
 * and the next time it will be, as seen at the moment `now`.
 */
export function around(start, repeat, zone, now = Date.now()) {
  const first = momentOf(start, zone);
  if (!Number.isFinite(first)) return { last: null, next: null };
  if (!REPEATS.includes(repeat)) return first > now ? { last: null, next: start } : { last: start, next: null };
  if (first > now) return { last: null, next: start };
  const roughly = { day: 86_400_000, week: 7 * 86_400_000, month: 31 * 86_400_000, year: 366 * 86_400_000 }[repeat];
  let count = Math.max(0, Math.floor((now - first) / roughly) - 1);
  while (momentOf(repeatOf(start, repeat, count + 1), zone) <= now) count += 1;
  return { last: repeatOf(start, repeat, count), next: repeatOf(start, repeat, count + 1) };
}
