import { useEffect, useMemo, useState } from 'react';
import { api, type Repeat } from '../api';
import { REPEAT_TEXT, isoDate, nextRepeat, remindLabel, shiftDate } from '../format';
import { Icon } from '../icons';
import { enablePush, pushState, type PushState } from '../push';
import { Sheet, useToast } from '../ui';

export interface RemindTarget {
  path: string;
  /** The task's line in the note. Below zero: a new task, added at the end of the note. */
  line: number;
  text: string;
  remind: string | null;
  repeat?: Repeat | null;
}

const REPEATS: (Repeat | null)[] = [null, 'day', 'week', 'month'];

const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${isoDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** A few times people usually mean, worked out from the clock on this device. */
function quickChoices(now = new Date()) {
  const list: { label: string; when: string }[] = [];
  const soon = new Date(now.getTime() + 60 * 60_000);
  soon.setMinutes(Math.ceil(soon.getMinutes() / 5) * 5, 0, 0);
  list.push({ label: 'In 1 hour', when: stamp(soon) });
  const today = isoDate(now);
  if (now.getHours() * 60 + now.getMinutes() < 17 * 60 + 30) list.push({ label: 'This evening', when: `${today} 18:00` });
  list.push({ label: 'Tomorrow morning', when: `${shiftDate(today, 1)} 09:00` });
  const untilMonday = (8 - now.getDay()) % 7 || 7;
  list.push(untilMonday > 1 ? { label: 'Next Monday', when: `${shiftDate(today, untilMonday)} 09:00` } : { label: 'In a week', when: `${shiftDate(today, 7)} 09:00` });
  return list;
}

const PUSH_HINT: Record<Exclude<PushState, 'on' | 'off'>, string> = {
  blocked: 'Notifications are blocked for this site on this device. Allow them in the browser’s settings, or the reminder will only reach your other devices.',
  'needs-install': 'On an iPhone or iPad, add Brain Vault to the Home Screen first (Settings shows how). Reminders can only reach the installed app.',
  unsupported: 'This browser cannot show notifications. The reminder will reach the devices where you turned notifications on.',
};

/** Choose when to be reminded about one task, and whether the reminder comes round again. */
export function ReminderSheet({ task, onClose, onSet }: { task: RemindTarget; onClose: () => void; onSet?: () => void }) {
  const toast = useToast();
  const quick = useMemo(() => quickChoices(), []);
  const fresh = task.line < 0;
  const [words, setWords] = useState(task.text);
  const [repeat, setRepeat] = useState<Repeat | null>(task.repeat ?? null);
  // Start from the time already set, unless that time has passed (for a repeating reminder: its next time).
  const upcoming = task.remind && task.repeat && remindLabel(task.remind).late ? nextRepeat(task.remind, task.repeat) : task.remind;
  const [custom, setCustom] = useState(upcoming && !remindLabel(upcoming).late ? upcoming.replace(' ', 'T') : '');
  const [busy, setBusy] = useState(false);
  const [push, setPush] = useState<PushState | null>(null);

  useEffect(() => {
    pushState()
      .then(setPush)
      .catch(() => setPush('unsupported'));
  }, []);

  const set = async (when: string | null) => {
    if (fresh && (!when || !words.trim())) return;
    setBusy(true);
    try {
      if (fresh && when) await api.addTask(task.path, words.trim(), when, repeat);
      else await api.remind(task.path, task.line, when, when ? repeat : null);
      toast(when ? `Reminder set: ${remindLabel(when).text}${repeat ? `, then ${REPEAT_TEXT[repeat].toLowerCase()}` : ''}` : 'Reminder removed');
      onSet?.();
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The reminder could not be saved.', { tone: 'error' });
      setBusy(false);
    }
  };

  const turnOn = async () => {
    try {
      await enablePush();
      setPush('on');
      toast('Notifications are on for this device');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Notifications could not be turned on.', { tone: 'error' });
      setPush(await pushState().catch(() => 'off' as PushState));
    }
  };

  const customWhen = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(custom) ? custom.slice(0, 16).replace('T', ' ') : null;
  const customLate = customWhen ? remindLabel(customWhen).late : false;

  return (
    <Sheet title="Remind me" onClose={onClose}>
      {fresh ? (
        <label className="remind-what">
          <span>What to remind you about</span>
          <input className="field" value={words} maxLength={300} onChange={(e) => setWords(e.target.value)} />
        </label>
      ) : (
        <p className="remind-task">{task.text}</p>
      )}

      {push === 'off' && (
        <div className="notice remind-notice">
          <Icon name="bell" size={18} />
          <span>
            Notifications are off on this device, so a reminder cannot reach it yet.{' '}
            <button type="button" className="link-btn" onClick={turnOn}>
              Turn on notifications
            </button>
          </span>
        </div>
      )}
      {push && push !== 'on' && push !== 'off' && (
        <div className="notice remind-notice">
          <Icon name="bell" size={18} />
          <span>{PUSH_HINT[push]}</span>
        </div>
      )}

      <div className="remind-repeat" role="radiogroup" aria-label="Repeat">
        {REPEATS.map((choice) => (
          <button key={choice ?? 'once'} type="button" role="radio" aria-checked={repeat === choice} className={repeat === choice ? 'is-on' : ''} onClick={() => setRepeat(choice)}>
            {choice ? REPEAT_TEXT[choice] : 'Once'}
          </button>
        ))}
      </div>

      <ul className="pick-list pick-times">
        {quick.map((choice) => (
          <li key={choice.label}>
            <button type="button" disabled={busy || (fresh && !words.trim())} onClick={() => set(choice.when)}>
              <span>{choice.label}</span>
              <small>{remindLabel(choice.when).text}</small>
            </button>
          </li>
        ))}
      </ul>

      <form
        className="remind-own"
        onSubmit={(e) => {
          e.preventDefault();
          if (customWhen && !customLate) set(customWhen);
        }}
      >
        <label>
          <span>Or pick a day and time</span>
          <input type="datetime-local" className="field" value={custom} onChange={(e) => setCustom(e.target.value)} />
        </label>
        {customLate && <p className="form-error">That time has already passed.</p>}
        <div className="sheet-actions">
          {task.remind && (
            <button type="button" className="btn" disabled={busy} onClick={() => set(null)}>
              Remove reminder
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy || !customWhen || customLate || (fresh && !words.trim())}>
            Set reminder
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** Reminders from inside a note: the note's own open tasks, and a new reminder about the note itself. */
export function NoteReminders({ path, title, onChanged, onClose }: { path: string; title: string; onChanged: () => void; onClose: () => void }) {
  const [tasks, setTasks] = useState<RemindTarget[] | null>(null);
  const [picked, setPicked] = useState<RemindTarget | null>(null);

  useEffect(() => {
    let live = true;
    api
      .tasks()
      .then((groups) => {
        const mine = groups.find((g) => g.path === path)?.tasks.filter((t) => !t.done) ?? [];
        if (!live) return;
        setTasks(mine.map((t) => ({ path, line: t.line, text: t.text, remind: t.remind, repeat: t.repeat })));
        // Nothing to choose from: go straight to a new reminder about this note.
        if (mine.length === 0) setPicked({ path, line: -1, text: title, remind: null });
      })
      .catch(() => live && setTasks([]));
    return () => {
      live = false;
    };
  }, [path, title]);

  if (picked) return <ReminderSheet task={picked} onSet={onChanged} onClose={onClose} />;
  return (
    <Sheet title="Remind me" onClose={onClose}>
      {!tasks && <p className="loading" aria-label="Loading" />}
      {tasks && (
        <ul className="pick-list">
          {tasks.map((task) => {
            const when = task.remind ? remindLabel(task.repeat && remindLabel(task.remind).late ? nextRepeat(task.remind, task.repeat) : task.remind) : null;
            return (
              <li key={task.line}>
                <button type="button" onClick={() => setPicked(task)}>
                  <Icon name="bell" size={18} />
                  <span>{task.text}</span>
                  {when && <small>{task.repeat ? `${REPEAT_TEXT[task.repeat]} · ` : ''}{when.text}</small>}
                </button>
              </li>
            );
          })}
          <li>
            <button type="button" onClick={() => setPicked({ path, line: -1, text: title, remind: null })}>
              <Icon name="plus" size={18} />
              <span>A new reminder in this note</span>
            </button>
          </li>
        </ul>
      )}
    </Sheet>
  );
}
