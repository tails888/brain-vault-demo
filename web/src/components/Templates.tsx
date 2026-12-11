import { useEffect, useState } from 'react';
import { api, type Template } from '../api';
import { Icon } from '../icons';
import { Link, navigate, notePath } from '../router';
import { Sheet, useToast } from '../ui';

/** Pick a ready layout and start a new note from it. */
export function TemplateSheet({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<Template[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .templates()
      .then(setList)
      .catch((err) => setFailed(err?.offline ? 'Templates need a connection. Try again when you are back online.' : err instanceof Error ? err.message : 'The templates did not load.'));
  }, []);

  const start = async (template: Template) => {
    setBusy(true);
    try {
      const note = await api.useTemplate(template.path);
      onClose();
      navigate(notePath(note.path));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be started.', { tone: 'error' });
      setBusy(false);
    }
  };

  const addStarters = async () => {
    setBusy(true);
    try {
      setList(await api.addStarterTemplates());
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The templates could not be added.', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="Start from a template" onClose={onClose}>
      {failed && <p className="form-error">{failed}</p>}
      {!list && !failed && <p className="muted">Loading…</p>}

      {list && list.length === 0 && (
        <>
          <p>A template is a ready layout for a kind of note you write often. Pick one and a new note opens with the headings already in place.</p>
          <p className="sheet-actions sheet-actions-start">
            <button type="button" className="btn btn-primary" onClick={addStarters} disabled={busy}>
              Add three to start with
            </button>
          </p>
          <p className="muted">You get Meeting notes, Journal and Project plan. Change them as you like, or turn any note of your own into a template from its menu.</p>
        </>
      )}

      {list && list.length > 0 && (
        <>
          <ul className="pick-list pick-rich">
            {list.map((template) => (
              <li key={template.path}>
                <button type="button" onClick={() => start(template)} disabled={busy}>
                  <Icon name="notes" size={20} />
                  <span>
                    <strong>{template.title}</strong>
                    {template.excerpt && <small>{template.excerpt.replace(/\{\{\s*date[^}]*\}\}/gi, 'today’s date').replace(/\{\{[^}]*\}\}/g, '')}</small>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="muted sheet-foot">
            Templates are ordinary notes in the Templates folder.{' '}
            <Link to="/notes?folder=Templates" onClick={onClose}>
              Change or remove them
            </Link>
          </p>
        </>
      )}
    </Sheet>
  );
}
