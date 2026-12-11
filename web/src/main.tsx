import '@fontsource-variable/geist';
import './styles.css';
import './install';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App';
import { whenQuiet } from './busy';
import { ToastProvider } from './ui';

// Keeps the app opening instantly, even without a connection. A new version is taken up by reloading the
// page, but only once nothing unsaved is on the screen: a recording or staged photos are never reloaded away.
const takeUpdate = registerSW({
  immediate: true,
  onNeedRefresh: () => whenQuiet(() => void takeUpdate(true)),
  onRegisteredSW: (_url, registration) => {
    if (!registration) return;
    // Look for a new version whenever the app is brought back to the front.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine) registration.update().catch(() => {});
    });
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </StrictMode>,
);
