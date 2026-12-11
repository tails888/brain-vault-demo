import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { navigate, useLocation } from '../router';

/**
 * An AI app (Claude, ChatGPT…) asks to connect to the vault. It sent the browser here through
 * /oauth/authorize; the owner signs in if needed, sees which app is asking and where it goes back to,
 * and decides. The app only gets a key after "Allow".
 */
export function ConnectAgent() {
  const { query } = useLocation();
  const id = query.get('r') || '';
  const [ask, setAsk] = useState<{ name: string; back: string; wantsWrite: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [write, setWrite] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = 'Connect an AI app · Brain Vault';
    return () => {
      document.title = 'Brain Vault';
    };
  }, []);

  useEffect(() => {
    if (!id) {
      setProblem('This page is opened by an AI app, such as Claude or ChatGPT, when you add Brain Vault to it.');
      return;
    }
    api
      .agentRequest(id)
      // Writing stays off until the owner turns it on, even when the app asks for it.
      .then(setAsk)
      .catch((err) => setProblem(err instanceof Error ? err.message : 'This request could not be read.'));
  }, [id]);

  const answer = async (allow: boolean) => {
    setBusy(true);
    try {
      const { redirect } = await api.answerAgent(id, allow, allow && write);
      window.location.assign(redirect);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'That did not work. Please try again.');
      setBusy(false);
    }
  };

  const brand = (
    <div className="brand brand-big">
      <img src="/icon.svg" alt="" width={56} height={56} />
    </div>
  );

  if (problem) {
    return (
      <main className="auth clip">
        {brand}
        <h1>Nothing to connect</h1>
        <p className="muted">{problem}</p>
        <div className="clip-actions">
          <button type="button" className="btn btn-primary" onClick={() => navigate('/', { replace: true })}>
            Open my vault
          </button>
        </div>
      </main>
    );
  }

  if (!ask) return <p className="loading" aria-label="Loading" />;

  return (
    <main className="auth clip">
      {brand}
      <h1>Connect {ask.name}?</h1>
      <p className="muted">
        <strong>{ask.name}</strong> will be able to search and read all your notes.
      </p>
      <label className="toggle connect-write">
        <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} disabled={busy} />
        <span>Also let it add notes and change them</span>
      </label>
      <button type="button" className="btn btn-primary btn-wide" onClick={() => answer(true)} disabled={busy} autoFocus>
        {busy ? (
          'Connecting…'
        ) : (
          <>
            <Icon name="check" size={20} /> Allow
          </>
        )}
      </button>
      <p>
        <button type="button" className="link-btn connect-no" onClick={() => answer(false)} disabled={busy}>
          Not now
        </button>
      </p>
      <p className="muted connect-back">
        You go back to <strong>{ask.back}</strong>. Only allow it if you just added Brain Vault there. You can disconnect it any time in Settings.
      </p>
    </main>
  );
}
