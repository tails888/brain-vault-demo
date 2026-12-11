import { createContext, useCallback, useContext, useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { on } from './api';
import { Icon } from './icons';
import { goBack } from './router';

/* ---------- toasts ---------- */

interface Toast {
  id: number;
  text: string;
  tone: 'ok' | 'error';
  action?: { label: string; run: () => void };
}

const ToastContext = createContext<(text: string, options?: { tone?: Toast['tone']; action?: Toast['action'] }) => void>(() => {});

export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const show = useCallback((text: string, options: { tone?: Toast['tone']; action?: Toast['action'] } = {}) => {
    const id = nextId.current++;
    setToasts((list) => [...list.slice(-2), { id, text, tone: options.tone || 'ok', action: options.action }]);
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), options.action ? 8000 : 4000);
  }, []);

  const dismiss = (id: number) => setToasts((list) => list.filter((t) => t.id !== id));

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`}>
            <span>{t.text}</span>
            {t.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  t.action!.run();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/* ---------- modal sheet ---------- */

/** Close a sheet by pulling it down from its top edge (phones). */
export function usePullToClose(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef<number | null>(null);
  const onPointerDown = (e: RPointerEvent) => {
    if (e.pointerType === 'mouse' || (e.target as HTMLElement).closest('button, a, input')) return;
    start.current = e.clientY;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: RPointerEvent) => {
    if (start.current === null || !ref.current) return;
    const dy = Math.max(0, e.clientY - start.current);
    ref.current.style.transform = `translateY(${dy}px)`;
    ref.current.style.transition = 'none';
  };
  const onPointerUp = (e: RPointerEvent) => {
    if (start.current === null || !ref.current) return;
    const dy = e.clientY - start.current;
    start.current = null;
    ref.current.style.transition = '';
    ref.current.style.transform = '';
    if (dy > 70) onClose();
  };
  return { ref, handle: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } };
}

/** Keeps the page behind a sheet still, and closes the sheet with Escape. */
export function useModal(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);
}

export function Sheet({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useModal(onClose);
  const pull = usePullToClose(onClose);

  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={pull.ref} className={`sheet${wide ? ' sheet-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="sheet-head" {...pull.handle}>
          <span className="grab" aria-hidden="true" />
          <h2>{title}</h2>
          <button type="button" className="sheet-x" onClick={onClose} aria-label="Close">
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  );
}

/* ---------- top of each screen ---------- */

/** True once the page has scrolled past the large title. */
export function useScrolled(past = 44) {
  const [scrolled, setScrolled] = useState(() => window.scrollY > past);
  useEffect(() => {
    const check = () => setScrolled(window.scrollY > past);
    check();
    window.addEventListener('scroll', check, { passive: true });
    return () => window.removeEventListener('scroll', check);
  }, [past]);
  return scrolled;
}

/**
 * The thin bar along the top. With `back` it stays put and holds a back button, with `close` a black close button
 * on the right; without either, it only fades in once the large title has scrolled away.
 */
export function Bar({ back, close, center, actions, float }: { back?: boolean; close?: boolean; center?: ReactNode; actions?: ReactNode; float?: boolean }) {
  const scrolled = useScrolled();
  return (
    <div className={`bar${float ? ' bar-float' : ''}${scrolled ? ' is-stuck' : ''}`} inert={float && !scrolled ? true : undefined}>
      <div className="bar-side">
        {back && (
          <button type="button" className="rb" aria-label="Back" onClick={() => goBack()}>
            <Icon name="back" size={20} />
          </button>
        )}
      </div>
      <span className="bar-t">{center}</span>
      <div className="bar-side bar-end">
        {actions}
        {close && (
          <button type="button" className="rb dk" aria-label="Close" onClick={() => goBack()}>
            <Icon name="x" size={21} strokeWidth={2.4} />
          </button>
        )}
      </div>
    </div>
  );
}

/** A screen's large, heavy title, with a small grey line above it. */
export function Top({ title, kicker, back, actions }: { title: ReactNode; kicker?: ReactNode; back?: boolean; actions?: ReactNode }) {
  return (
    <>
      <Bar back={back} float={!back} center={<span aria-hidden="true">{title}</span>} actions={actions} />
      <header className="top">
        <div className="tt">
          {kicker !== undefined && <p className="kicker">{kicker}</p>}
          <h1>{title}</h1>
        </div>
        {!back && actions && <div className="top-actions">{actions}</div>}
      </header>
    </>
  );
}

/** How far the on-screen keyboard reaches up, so things pinned to the bottom can sit above it. */
export function useKeyboardInset() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const update = () => {
      const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      root.style.setProperty('--kb', `${covered > 60 ? covered : 0}px`);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      root.style.removeProperty('--kb');
    };
  }, []);
}

/* ---------- data loading ---------- */

/** Load something from the server and reload it whenever notes change. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(() => {
    let cancelled = false;
    loadRef
      .current()
      .then((value) => {
        if (cancelled) return;
        setData(value);
        setError(null);
      })
      .catch((err) => !cancelled && setError(err))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setLoading(true);
    const cancel = reload();
    const off = on('changed', reload);
    return () => {
      cancel();
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, error, loading, reload };
}

export function useOnline() {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <p className="empty-text">{children}</p>}
    </div>
  );
}

export function ErrorNote({ error, retry }: { error: Error; retry?: () => void }) {
  const offline = (error as any).offline;
  return (
    <div className="empty">
      <p className="empty-title">{offline ? 'You are offline' : 'This did not load'}</p>
      <p className="empty-text">{offline ? 'This is not on this device yet. It will appear when the connection is back.' : error.message}</p>
      {retry && (
        <button type="button" className="btn" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}
