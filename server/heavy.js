/**
 * Heavy work in the background (writing down recordings, reading words in photos and PDFs, reading notes
 * for search by meaning) takes turns: one piece at a time. On a shared server the three together could
 * ask for more memory than the host allows, and it would stop them half-way.
 * A search someone is waiting for does not queue here.
 */

let line = Promise.resolve();
let current = null;
let waiting = 0;

/** Run `work` when no other heavy work is running. `label` says what it is, for Settings and the log. */
export function run(label, work) {
  waiting += 1;
  const mine = line.then(async () => {
    waiting -= 1;
    current = label;
    try {
      return await work();
    } finally {
      current = null;
    }
  });
  line = mine.catch(() => {});
  return mine;
}

/** What heavy work is running now, and how much is waiting. */
export const status = () => ({ running: current, waiting });
