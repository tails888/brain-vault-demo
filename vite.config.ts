import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const API = 'http://localhost:4580';

export default defineConfig({
  root: 'web',
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 1200 },
  server: {
    port: 5173,
    proxy: { '/api': API, '/files': API, '/share': API, '/s': API, '/mcp': API, '/oauth': API, '/.well-known': API },
  },
  plugins: [
    react(),
    VitePWA({
      // A new version waits until the page asks for it (see main.tsx), so it never reloads over unsaved work.
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        id: '/',
        name: 'Brain Vault',
        short_name: 'Brain Vault',
        description: 'Save thoughts, notes, photos, voice and video in one private place.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        background_color: '#0B0B0C',
        theme_color: '#0B0B0C',
        icons: [
          { src: '/icon-192.png?v=2', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png?v=2', sizes: '512x512', type: 'image/png' },
          { src: '/icon-maskable-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        shortcuts: [
          { name: 'New note', url: '/?new=1' },
          { name: 'Today', url: '/today' },
        ],
        share_target: {
          action: '/share',
          method: 'POST',
          enctype: 'multipart/form-data',
          params: {
            title: 'title',
            text: 'text',
            url: 'url',
            files: [{ name: 'files', accept: ['image/*', 'video/*', 'audio/*', 'application/pdf', 'text/*', '*/*'] }],
          },
        },
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,woff2,png,svg}'],
        globIgnores: ['push-sw.js'],
        navigateFallback: '/index.html',
        // /s/… are the public pages of notes shared by link: always fetched from the server.
        // /oauth/… and /mcp are for AI agents: the server answers them, never the cached app.
        navigateFallbackDenylist: [/^\/api\//, /^\/files\//, /^\/share/, /^\/s\//, /^\/oauth\//, /^\/mcp/, /^\/\.well-known\//, /\.zip$/],
        // Showing reminders when the app is closed.
        importScripts: ['/push-sw.js'],
        // Photos you have looked at stay on the device, so notes still show them offline.
        runtimeCaching: [
          {
            urlPattern: ({ url, request, sameOrigin }) => sameOrigin && url.pathname.startsWith('/files/') && request.destination === 'image',
            handler: 'CacheFirst',
            options: {
              cacheName: 'bv-photos',
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 400, maxAgeSeconds: 90 * 24 * 60 * 60, purgeOnQuotaError: true },
            },
          },
        ],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
      },
    }),
  ],
});
