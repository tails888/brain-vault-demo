import { useEffect, useRef, useState } from 'react';
import { api, type NoteSummary } from '../api';
import { NoteList } from '../components/NoteList';
import { plural } from '../format';
import { Icon } from '../icons';
import { goBack, navigate, useLocation } from '../router';
import { Empty } from '../ui';

export function Search() {
  const { query } = useLocation();
  const initial = query.get('q') ?? '';
  const [text, setText] = useState(initial);
  const [results, setResults] = useState<NoteSummary[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const latest = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const term = text.trim();
    navigate(term ? `/search?q=${encodeURIComponent(term)}` : '/search', { replace: true });
    if (!term) {
      setResults(null);
      setFailed(null);
      return;
    }
    const ticket = ++latest.current;
    const timer = window.setTimeout(async () => {
      try {
        const found = await api.search(term);
        if (ticket === latest.current) {
          setResults(found);
          setFailed(null);
        }
      } catch (err) {
        if (ticket === latest.current) setFailed(err instanceof Error ? err.message : 'Search did not work.');
      }
    }, 160);
    return () => window.clearTimeout(timer);
  }, [text]);

  const kicker = results && text.trim() ? (results.length ? plural(results.length, 'note') : 'No notes') : 'Words in photos, PDFs and voice notes too';

  return (
    <div className="page page-home halo is-filtered">
      <header className="ht">
        <h1 className="sr-only">Search</h1>
        <span className="ht-lens is-still">{kicker}</span>
      </header>

      <div className="hb-dock">
        <form
          className="hb"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            input.current?.blur();
          }}
        >
          <div className="hb-row">
            <span className="hb-b" aria-hidden="true">
              <Icon name="search" size={20} />
            </span>
            <input
              ref={input}
              className="hb-text"
              type="search"
              autoFocus
              placeholder="Search"
              aria-label="Search your notes"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && !text && goBack()}
              enterKeyHint="search"
            />
            <button
              type="button"
              className="hb-go"
              aria-label={text ? 'Clear' : 'Close search'}
              onClick={() => {
                if (!text) return goBack();
                setText('');
                input.current?.focus();
              }}
            >
              <Icon name="x" size={18} strokeWidth={2.4} />
            </button>
          </div>
        </form>
      </div>

      {failed && <Empty title="Search did not work">{failed}</Empty>}
      {!failed && results && results.length > 0 && <NoteList notes={results} find={text} />}
      {!failed && results && results.length === 0 && <Empty title={`Nothing for “${text.trim()}”`}>Try fewer or other words.</Empty>}
    </div>
  );
}
