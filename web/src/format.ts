/** "2 minutes ago", "Yesterday", "3 Dec" - short and human. */
export function timeAgo(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  const minute = 60_000;
  const hour = 60 * minute;
  if (diff < minute) return 'Just now';
  if (diff < hour) return `${Math.floor(diff / minute)} min ago`;
  const date = new Date(ms);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ms >= startOfToday) return `${Math.floor(diff / hour)} h ago`;
  if (ms >= startOfToday - 24 * hour) return 'Yesterday';
  if (ms >= startOfToday - 6 * 24 * hour) return date.toLocaleDateString(undefined, { weekday: 'long' });
  const sameYear = date.getFullYear() === today.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

export function fullDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function isoDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function shiftDate(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return isoDate(new Date(y, m - 1, d + days));
}

export function niceDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const today = isoDate();
  if (iso === today) return 'Today';
  if (iso === shiftDate(today, -1)) return 'Yesterday';
  if (iso === shiftDate(today, 1)) return 'Tomorrow';
  return date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A reminder time ("2026-12-10 09:00") in words: "Tomorrow, 09:00". `late` when that moment has passed. */
export function remindLabel(remind: string, now = new Date()): { text: string; late: boolean } {
  const [day, clock = '09:00'] = remind.split(' ');
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = clock.split(':').map(Number);
  const at = new Date(y, m - 1, d, h, min);
  const today = isoDate(now);
  let name: string;
  if (day === today) name = 'Today';
  else if (day === shiftDate(today, 1)) name = 'Tomorrow';
  else if (day === shiftDate(today, -1)) name = 'Yesterday';
  else name = at.toLocaleDateString(undefined, at.getFullYear() === now.getFullYear() ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
  return { text: `${name}, ${clock}`, late: at.getTime() < now.getTime() };
}

export const REPEAT_TEXT = { day: 'Every day', week: 'Every week', month: 'Every month', year: 'Every year' } as const;

/** The first time a repeating reminder is due after now: it steps from the time first set, keeping the hour. */
export function nextRepeat(remind: string, repeat: keyof typeof REPEAT_TEXT, now = new Date()): string {
  const [day, clock = '09:00'] = remind.split(' ');
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = clock.split(':').map(Number);
  const at = (count: number) => {
    if (repeat === 'day' || repeat === 'week') return new Date(y, m - 1, d + count * (repeat === 'week' ? 7 : 1), h, min);
    const months = m - 1 + count * (repeat === 'year' ? 12 : 1);
    return new Date(y, months, Math.min(d, new Date(y, months + 1, 0).getDate()), h, min);
  };
  let count = 0;
  while (at(count).getTime() <= now.getTime() && count < 40000) count += 1;
  return `${isoDate(at(count))} ${clock}`;
}

/** The same as timeAgo, worded to sit inside a sentence: "just now", "5 min ago", "yesterday", "on Monday". */
export function agoInSentence(ms: number, now = Date.now()): string {
  const text = timeAgo(ms, now);
  if (text === 'Just now' || text === 'Yesterday') return text.toLowerCase();
  return text.endsWith('ago') ? text : `on ${text}`;
}
