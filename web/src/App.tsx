import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { api, on } from './api';
import { plural } from './format';
import { startMirrorSync, startQueueSync, wipeLocalCopies } from './offline';
import { navigate, notePath, pathFromLocation, useLocation } from './router';
import { ScreenGuard } from './ScreenGuard';
import { Login, Setup } from './screens/Auth';
import { Home } from './screens/Home';
import { useKeyboardInset, useToast } from './ui';

// Only the list screen is part of the first download. Every other screen is fetched when it is first opened
// (the note screen, the heaviest, is fetched as soon as the list is up, so opening a note does not wait).
const loadNote = () => import('./screens/NoteScreen');
const NoteScreen = lazy(() => loadNote().then((m) => ({ default: m.NoteScreen })));
const Search = lazy(() => import('./screens/Search').then((m) => ({ default: m.Search })));
const Tasks = lazy(() => import('./screens/Tasks').then((m) => ({ default: m.Tasks })));
const Folders = lazy(() => import('./screens/Folders').then((m) => ({ default: m.Folders })));
const Graph = lazy(() => import('./screens/Graph').then((m) => ({ default: m.Graph })));
const Trash = lazy(() => import('./screens/Trash').then((m) => ({ default: m.Trash })));
const Settings = lazy(() => import('./screens/Settings').then((m) => ({ default: m.Settings })));
const Clip = lazy(() => import('./screens/Clip').then((m) => ({ default: m.Clip })));
const ConnectAgent = lazy(() => import('./screens/ConnectAgent').then((m) => ({ default: m.ConnectAgent })));

const Opening = ({ label = 'Loading' }: { label?: string }) => <p className="loading" aria-label={label} />;

type Phase = 'loading' | 'setup' | 'login' | 'app';

/** Opens today's note, creating it the first time. */
function Today() {
  const toast = useToast();
  useEffect(() => {
    api
      .daily()
      .then((note) => navigate(notePath(note.path), { replace: true }))
      .catch((err) => {
        toast(err instanceof Error ? err.message : "Today's note could not be opened.", { tone: 'error' });
        navigate('/', { replace: true });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <p className="loading" aria-label="Opening today" />;
}

function Shell({ demo }: { demo: boolean }) {
  const toast = useToast();
  const { pathname } = useLocation();
  useKeyboardInset();

  useEffect(
    () =>
      startQueueSync(
        (count) => toast(`${plural(count, 'note')} uploaded from this device`),
        (count) => toast(`${plural(count, 'note')} could not be uploaded. ${count === 1 ? 'It is' : 'They are'} still on this device: see the top of Home.`, { tone: 'error' }),
      ),
    [toast],
  );
  useEffect(() => startMirrorSync(), []);
  useEffect(() => {
    const timer = window.setTimeout(() => void loadNote().catch(() => {}), 1200);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        navigate('/search');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  let screen;
  if (pathname === '/' || pathname === '/notes') screen = <Home />;
  else if (pathname.startsWith('/n/')) screen = <NoteScreen key={pathname} path={pathFromLocation(pathname)} />;
  else if (pathname === '/search') screen = <Search />;
  else if (pathname === '/today') screen = <Today />;
  else if (pathname === '/tasks') screen = <Tasks />;
  else if (pathname === '/folders') screen = <Folders />;
  else if (pathname === '/graph') screen = <Graph />;
  else if (pathname === '/trash') screen = <Trash />;
  else if (pathname === '/settings') screen = <Settings />;
  else screen = <Home />;

  return (
    <div className="shell">
      {demo && (
        <div className="demo-bar" role="status">
          <span className="demo-dot" aria-hidden="true" />
          <span>Public Demo · Feel free to edit · Resets hourly</span>
        </div>
      )}
      <main className="content">
        <ScreenGuard key={pathname}>
          <Suspense fallback={<Opening />}>{screen}</Suspense>
        </ScreenGuard>
      </main>
    </div>
  );
}

export function App() {
  const { pathname } = useLocation();
  const [phase, setPhase] = useState<Phase>('loading');
  const [needsCode, setNeedsCode] = useState(false);
  const [passkey, setPasskey] = useState(false);
  const [demo, setDemo] = useState(false);

  const check = useCallback(async () => {
    try {
      const session = await api.session();
      setNeedsCode(session.needsCode);
      setPasskey(Boolean(session.passkey));
      setDemo(Boolean(session.demo));
      if (session.signedIn) localStorage.setItem('bv.signedIn', '1');
      setPhase(!session.setUp ? 'setup' : session.signedIn ? 'app' : 'login');
    } catch {
      // No connection: let someone who was signed in keep capturing offline.
      setPhase(localStorage.getItem('bv.signedIn') ? 'app' : 'login');
    }
  }, []);

  useEffect(() => {
    check();
    return on('signed-out', () => {
      localStorage.removeItem('bv.signedIn');
      wipeLocalCopies().catch(() => {}); // notes kept for offline reading leave with the sign-in
      setPhase('login');
    });
  }, [check]);

  if (phase === 'loading') return <p className="loading" aria-label="Opening your vault" />;
  if (phase === 'setup') return <Setup needsCode={needsCode} onDone={check} />;
  if (phase === 'login') return <Login onDone={check} passkey={passkey} />;
  if (pathname === '/clip' || pathname === '/connect-agent') {
    return (
      <ScreenGuard key={pathname}>
        <Suspense fallback={<Opening />}>{pathname === '/clip' ? <Clip /> : <ConnectAgent />}</Suspense>
      </ScreenGuard>
    );
  }
  return <Shell demo={demo} />;
}
