import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { passkeyName, passkeysWork, signInWithPasskey } from '../passkey';

function Brand() {
  return (
    <div className="brand brand-big">
      <img src="/icon.svg" alt="" width={56} height={56} />
      <span>Brain Vault</span>
    </div>
  );
}

/** First visit: choose the password that protects the vault. */
export function Setup({ needsCode, onDone }: { needsCode: boolean; onDone: () => void }) {
  const code = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('setup') || '';
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < 8) return setError('Use at least 8 characters.');
    if (password !== again) return setError('The two passwords are not the same.');
    setBusy(true);
    setError(null);
    try {
      await api.setup(password, code);
      window.history.replaceState(null, '', '/');
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  if (needsCode && !code) {
    return (
      <main className="auth">
        <Brand />
        <h1>This vault is not set up yet</h1>
        <p className="muted">Open the setup link you were given to choose your password.</p>
      </main>
    );
  }

  return (
    <main className="auth">
      <Brand />
      <h1>Choose your password</h1>
      <p className="muted">This password protects everything you save. You type it once on each device, then you stay signed in.</p>
      <form onSubmit={submit} className="auth-form">
        <label>
          <span>Password</span>
          <input className="field" type="password" autoComplete="new-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label>
          <span>Password again</span>
          <input className="field" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy}>
          {busy ? 'Setting up…' : 'Create my vault'}
        </button>
      </form>
    </main>
  );
}

export function Login({ onDone, passkey }: { onDone: () => void; passkey?: boolean }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const quick = Boolean(passkey) && passkeysWork();

  const withPasskey = async () => {
    setBusy(true);
    setError(null);
    try {
      if (await signInWithPasskey()) onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <Brand />
      <h1>Sign in</h1>
      {quick && (
        <div className="auth-quick">
          <button type="button" className="btn btn-primary btn-wide" disabled={busy} onClick={withPasskey}>
            Sign in with {passkeyName()}
          </button>
          <p className="muted">or with your password</p>
        </div>
      )}
      <form onSubmit={submit} className="auth-form">
        <label>
          <span>Password</span>
          <input className="field" type="password" autoComplete="current-password" autoFocus={!quick} value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button type="submit" className={`btn btn-wide${quick ? '' : ' btn-primary'}`} disabled={busy || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
