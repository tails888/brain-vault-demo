import { useState } from 'react';
import { api } from '../api';
import { plural } from '../format';
import { Icon } from '../icons';
import { Link, notePath } from '../router';
import { Empty, ErrorNote, Top, useData, useToast } from '../ui';

/** Every checkbox from every note, in one list. */
export function Tasks() {
  const toast = useToast();
  const [showDone, setShowDone] = useState(false);
  const { data, error, loading, reload } = useData(() => api.tasks());
  const [busy, setBusy] = useState<string | null>(null);

  const toggle = async (path: string, line: number, done: boolean) => {
    setBusy(`${path}:${line}`);
    try {
      await api.toggleTask(path, line, done);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That task could not be changed.', { tone: 'error' });
      reload();
    } finally {
      setBusy(null);
    }
  };

  const groups = (data ?? [])
    .map((g) => ({ ...g, tasks: g.tasks.filter((t) => showDone || !t.done) }))
    .filter((g) => g.tasks.length > 0);
  const open = (data ?? []).reduce((sum, g) => sum + g.tasks.filter((t) => !t.done).length, 0);
  const done = (data ?? []).reduce((sum, g) => sum + g.tasks.filter((t) => t.done).length, 0);

  return (
    <div className="page">
      <Top
        back
        title="Tasks"
        kicker={data ? (open > 0 ? `${open} to do` : done > 0 ? 'All done' : '') : ''}
        actions={
          done > 0 && (
            <button
              type="button"
              className={`rb${showDone ? ' is-on' : ''}`}
              aria-pressed={showDone}
              aria-label={showDone ? 'Hide done tasks' : `Show ${plural(done, 'done task')}`}
              title={showDone ? 'Hide done' : `Show ${done} done`}
              onClick={() => setShowDone((v) => !v)}
            >
              <Icon name="check" size={20} strokeWidth={2.4} />
            </button>
          )
        }
      />

      {error && <ErrorNote error={error} retry={reload} />}
      {!error && loading && !data && <p className="loading" aria-label="Loading" />}
      {data && open === 0 && done === 0 && <Empty title="No tasks yet">Checklists from your notes gather here.</Empty>}
      {data && open === 0 && done > 0 && !showDone && <Empty title="All done" />}

      {groups.map((group) => (
        <section key={group.path} className="task-group">
          <h2 className="day">
            <Link to={notePath(group.path)}>{group.title}</Link>
          </h2>
          <ul>
            {group.tasks.map((task) => (
              <li key={task.line} className="task-row">
                <label className={`task${task.done ? ' task-done' : ''}`}>
                  <input
                    type="checkbox"
                    checked={task.done}
                    disabled={busy === `${group.path}:${task.line}`}
                    onChange={(e) => toggle(group.path, task.line, e.target.checked)}
                  />
                  <span>{task.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
