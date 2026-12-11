import { useEffect, useMemo, useState } from 'react';
import { api, type NoteVersion } from '../api';
import { agoInSentence } from '../format';
import { Icon } from '../icons';
import { Sheet, useToast } from '../ui';

type Line = { kind: 'same' | 'gone' | 'new'; text: string };

/**
 * What changed between an earlier text and the text now, line by line: lines that are gone since,
 * lines that are new since, and the lines both share.
 */
export function compareLines(before: string, now: string): Line[] {
  const a = before.split('\n');
  const b = now.split('\n');
  // Very long notes: comparing every line with every line would stall the phone. Show the earlier text plainly.
  if (a.length * b.length > 4_000_000) return a.map((text) => ({ kind: 'same', text }));
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const out: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) {
      out.push({ kind: 'gone', text: a[i++] });
    } else {
      out.push({ kind: 'new', text: b[j++] });
    }
  }
  while (i < a.length) out.push({ kind: 'gone', text: a[i++] });
  while (j < b.length) out.push({ kind: 'new', text: b[j++] });
  return out;
}

const dayAndTime = (at: number) => {
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return `${date.toLocaleDateString(undefined, sameYear ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })}, ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
};

/** A version is the note as it read until someone changed it. */
const untilWhat = (version: NoteVersion) =>
  version.draft ? 'Your text from a device, never saved' : version.by ? `Before ${version.by} changed it` : 'Before you edited it';

/**
 * Earlier versions of one note. Pick one to see what is different from the note now, and put it back.
 * `open` goes straight to one version (used by "See what changed").
 */
export function HistorySheet({ path, content, open, onRestored, onClose }: { path: string; content: string; open?: string; onRestored: () => void; onClose: () => void }) {
  const toast = useToast();
  const [versions, setVersions] = useState<NoteVersion[] | null>(null);
  const [picked, setPicked] = useState<string | null>(open ?? null);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .versions(path)
      .then((list) => live && setVersions(list))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [path]);

  useEffect(() => {
    setText(null);
    if (!picked) return;
    let live = true;
    api
      .version(path, picked)
      .then((version) => live && setText(version.content))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [path, picked]);

  const lines = useMemo(() => (text === null ? null : compareLines(text.trim(), content.trim())), [text, content]);
  const version = versions?.find((v) => v.id === picked) ?? null;
  const same = lines ? lines.every((line) => line.kind === 'same') : false;

  const restore = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      await api.restoreVersion(path, picked);
      toast('That version is back. The text it replaced is kept in History.');
      onRestored();
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That version could not be put back.', { tone: 'error' });
      setBusy(false);
    }
  };

  return (
    <Sheet title={picked ? 'What changed' : 'History'} onClose={onClose} wide={Boolean(picked)}>
      {failed && <p className="muted">The history could not be loaded. Check the connection and try again.</p>}

      {!picked && !failed && !versions && <p className="loading" aria-label="Loading" />}
      {!picked && versions && versions.length === 0 && (
        <p className="muted">No earlier versions yet. From now on, the text is kept each time this note is changed, for 90 days.</p>
      )}
      {!picked && versions && versions.length > 0 && (
        <ul className="pick-list">
          {versions.map((v) => (
            <li key={v.id}>
              <button type="button" onClick={() => setPicked(v.id)}>
                <Icon name={v.by ? 'spark' : 'clock'} size={18} />
                <span>{dayAndTime(v.at)}</span>
                <small>{untilWhat(v)}</small>
              </button>
            </li>
          ))}
        </ul>
      )}

      {picked && !failed && (
        <>
          <p className="hist-what">
            {version ? `${untilWhat(version)}, ${agoInSentence(version.at)}.` : 'An earlier version.'} <span className="hist-gone">Red</span> was there then and is gone now.{' '}
            <span className="hist-new">Green</span> was added since.
          </p>
          {!lines && <p className="loading" aria-label="Loading" />}
          {lines && same && <p className="muted">This version reads the same as the note does now.</p>}
          {lines && !same && (
            <div className="hist-text">
              {lines.map((line, i) => (
                <p key={i} className={line.kind === 'same' ? undefined : line.kind === 'gone' ? 'hist-gone' : 'hist-new'}>
                  {line.text || ' '}
                </p>
              ))}
            </div>
          )}
          <div className="sheet-actions">
            {!open && (
              <button type="button" className="btn" onClick={() => setPicked(null)}>
                All versions
              </button>
            )}
            <button type="button" className="btn btn-primary" disabled={busy || !lines || same} onClick={restore}>
              Put this version back
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}
