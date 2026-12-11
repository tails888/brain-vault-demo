/**
 * Whether something on the screen would be lost by reloading the page: words typed in the bar, photos
 * waiting to be saved, a recording, a note that has not reached the server yet. A new version of the
 * app waits for a quiet moment instead of reloading under the owner's hands.
 */

const busy = new Set<string>();
let waiting: (() => void) | null = null;
let timer = 0;

/** Say that a part of the app holds unsaved work (or no longer does). */
export function setBusy(key: string, on: boolean) {
  if (on) busy.add(key);
  else busy.delete(key);
  if (!on) settle();
}

export const isBusy = () => busy.size > 0;

/** Run this once nothing unsaved is on the screen: now, or a moment after the last of it is saved. */
export function whenQuiet(run: () => void) {
  waiting = run;
  settle();
}

function settle() {
  window.clearTimeout(timer);
  if (!waiting || busy.size > 0) return;
  // A short pause, so a save that has just finished can show before the page reloads.
  timer = window.setTimeout(() => {
    if (!waiting || busy.size > 0) return;
    const run = waiting;
    waiting = null;
    run();
  }, 1500);
}
