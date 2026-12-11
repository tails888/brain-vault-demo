import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { api } from '../api';
import { plural } from '../format';
import { createOrb, groupLabel, prepare, type Orb, type RGB } from '../graph/orb';
import { Icon } from '../icons';
import { goBack, navigate, notePath } from '../router';
import { Empty, ErrorNote, Top, useData } from '../ui';

const css = (c: RGB) => `rgb(${c[0] | 0} ${c[1] | 0} ${c[2] | 0})`;

/** Every note on a glass globe: linked and alike notes on it, notes on their own as dust around it. */
export function Graph() {
  const { data, error, loading, reload } = useData(() => api.graph());
  const model = useMemo(() => (data && data.nodes.length > 0 ? prepare(data) : null), [data]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const orbRef = useRef<Orb | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!model || !canvas) return;
    const orb = createOrb(canvas, model, {
      onFocus: setFocusId,
      onGroup: setGroup,
      onOpen: (id) => navigate(notePath(id)),
      onTouch: () => setTouched(true),
    });
    orbRef.current = orb;
    return () => {
      orb.destroy();
      orbRef.current = null;
    };
  }, [model]);

  useEffect(() => {
    if (touched) return;
    const timer = window.setTimeout(() => setTouched(true), 6000);
    return () => window.clearTimeout(timer);
  }, [touched]);

  if (!model) {
    return (
      <div className="page page-graph">
        <Top back title="Graph" />
        {error && <ErrorNote error={error} retry={reload} />}
        {!error && loading && !data && <p className="loading" aria-label="Loading" />}
        {data && data.nodes.length === 0 && <Empty title="Nothing to map yet">Link one note to another and a line joins them.</Empty>}
      </div>
    );
  }

  const note = focusId ? model.byId.get(focusId) : undefined;
  const focusOn = (id: string | null) => {
    setFocusId(id);
    orbRef.current?.focus(id);
  };
  const groupOn = (name: string | null) => {
    setGroup(name);
    orbRef.current?.showGroup(name);
  };
  const near = note
    ? [...note.linked.map((id) => ({ id, alike: false })), ...note.alike.map((id) => ({ id, alike: true }))].flatMap((n) => {
        const other = model.byId.get(n.id);
        return other ? [{ ...n, title: other.title, rgb: model.colorOf.get(other.group)! }] : [];
      })
    : [];
  const alikeCount = model.alike.length;

  return (
    <div className="page orb">
      <canvas ref={canvasRef} className="orb-canvas" role="img" aria-label="A globe of your notes. Drag to turn it, tap a dot to see the note." />

      <div className="orb-top">
        <button type="button" className="rb orb-rb" aria-label="Back" onClick={() => goBack()}>
          <Icon name="back" size={20} />
        </button>
        <div className="orb-title">
          <h1>Graph</h1>
          <p>
            {plural(model.notes.length, 'note')} · {plural(model.edges.length, 'link')}
            {alikeCount > 0 && ` · ${alikeCount} alike`}
          </p>
        </div>
      </div>

      {!note && (
        <div className={`orb-foot${touched ? ' is-quiet' : ''}`}>
          <p className="orb-hint">Drag to turn · tap a dot</p>
          {model.groups.length > 1 && (
            <div className="orb-legend" role="group" aria-label="Folders">
              {model.groups.map((g) => (
                <button
                  key={g.name}
                  type="button"
                  className={`orb-chip${group === g.name ? ' is-on' : group !== null ? ' is-off' : ''}`}
                  style={{ '--c': css(g.rgb) } as CSSProperties}
                  aria-pressed={group === g.name}
                  onClick={() => groupOn(group === g.name ? null : g.name)}
                >
                  <i />
                  {g.label}
                  <span>{g.count}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {note && (
        <div className="orb-card" role="dialog" aria-label={note.title}>
          <div className="orb-meta">
            <i style={{ background: css(model.colorOf.get(note.group)!) }} />
            <span>{note.folder ? note.folder.replace(/\//g, ' / ') : groupLabel('')}</span>
            {note.linked.length > 0 && <span>· {plural(note.linked.length, 'link')}</span>}
            <button type="button" className="orb-x" aria-label="Close" onClick={() => focusOn(null)}>
              <Icon name="x" size={16} strokeWidth={2.4} />
            </button>
          </div>
          <h2 key={note.id}>{note.title}</h2>
          {note.excerpt && <p className="orb-excerpt">{note.excerpt}</p>}
          {near.length > 0 && (
            <div className="orb-near">
              {near.slice(0, 12).map((n) => (
                <button key={n.id} type="button" className={n.alike ? 'is-alike' : ''} onClick={() => focusOn(n.id)} title={n.alike ? 'Alike in meaning' : 'Linked'}>
                  <i style={{ background: css(n.rgb) }} />
                  <span>{n.title}</span>
                </button>
              ))}
            </div>
          )}
          <button type="button" className="orb-open" onClick={() => navigate(notePath(note.id))}>
            Open
            <Icon name="forward" size={18} />
          </button>
        </div>
      )}
    </div>
  );
}
