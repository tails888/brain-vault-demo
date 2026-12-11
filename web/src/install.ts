/** Remembers the browser's "install this app" offer so Settings can show a button for it. */

type Listener = () => void;
const listeners = new Set<Listener>();

export const installPrompt = {
  event: null as any,
  subscribe(fn: Listener) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  async show() {
    const event = installPrompt.event;
    if (!event) return;
    event.prompt();
    try {
      await event.userChoice;
    } finally {
      installPrompt.event = null;
      listeners.forEach((fn) => fn());
    }
  },
};

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt.event = event;
  listeners.forEach((fn) => fn());
});

window.addEventListener('appinstalled', () => {
  installPrompt.event = null;
  listeners.forEach((fn) => fn());
});
