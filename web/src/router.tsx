import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type Ref } from 'react';

/** A very small page router built on the browser's own history. */

const subscribers = new Set<() => void>();
const notify = () => subscribers.forEach((fn) => fn());

/** How far down each page was when it was left, so a list is found where it was on the way back. */
const leftAt = new Map<string, number>();
let cameBack = false;

window.addEventListener('popstate', () => {
  cameBack = true;
  notify();
});

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

const snapshot = () => window.location.pathname + window.location.search;

export function navigate(to: string, options: { replace?: boolean } = {}) {
  if (to === snapshot()) return;
  leftAt.set(snapshot(), window.scrollY);
  cameBack = false;
  if (options.replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  notify();
  window.scrollTo(0, 0);
}

/** Where this page was scrolled to when it was left, if it was reached by going back. Otherwise 0. */
export function scrollOnReturn() {
  return cameBack ? (leftAt.get(snapshot()) ?? 0) : 0;
}

export function goBack(fallback = '/') {
  if (window.history.length > 1) window.history.back();
  else navigate(fallback, { replace: true });
}

export function useLocation() {
  const url = useSyncExternalStore(subscribe, snapshot);
  const [pathname, search = ''] = url.split('?');
  return { url, pathname, query: new URLSearchParams(search) };
}

/** Address of a note's page. */
export function notePath(path: string) {
  return `/n/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export function pathFromLocation(pathname: string) {
  try {
    return decodeURIComponent(pathname.slice(3));
  } catch {
    return pathname.slice(3);
  }
}

export function Link({ to, onClick, ...rest }: { to: string; ref?: Ref<HTMLAnchorElement> } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest} />;
}
