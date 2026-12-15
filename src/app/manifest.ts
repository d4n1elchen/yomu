import type { MetadataRoute } from 'next';

/**
 * Home-screen manifest for PWA installation.
 *
 * Paired with `public/sw.js` (registered in production by `ServiceWorker.tsx`):
 * the service worker caches only `/offline` and static build assets, while
 * downloaded chapters live in IndexedDB (`src/lib/offline/store.ts`). Every
 * database-rendered route stays `force-dynamic` and uncached, redirecting to
 * `/offline` when the network is unreachable so offline state is never confused
 * with a stale server snapshot.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Yomu',
    short_name: 'Yomu',
    description: '讀日文，累積自己的文章庫與辭典。',
    // Straight to the Library. `/` only redirects there, and paying for a
    // round trip on every launch is exactly what a home-screen icon is for
    // avoiding.
    start_url: '/library',
    scope: '/',
    display: 'standalone',
    // The warm paper ground, which is the design. `background_color` is what
    // Android paints behind the splash before the first render, so anything
    // else here would flash a colour the app never shows.
    background_color: '#fbfaf7',
    theme_color: '#fbfaf7',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      // The same file, declared separately rather than as "any maskable": the
      // glyph is drawn at half the canvas, well inside the centre 80% a mask
      // can crop to, so it survives a circle as well as a square.
      {
        src: '/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
