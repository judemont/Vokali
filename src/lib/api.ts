/**
 * API base URL + endpoint.
 *
 * The backend is plain PHP files called directly by Apache/nginx (no router).
 * There is no audio cache: the single endpoint downloads and streams the MP3
 * straight back in the response body, with metadata in X-Vokali-* headers.
 *
 *     POST {API_BASE}/api/track.php   { "url": "…" }
 *       → 200 audio/mpeg body + X-Vokali-Id / X-Vokali-Title / X-Vokali-Duration
 *       → 4xx/5xx JSON { "error": "…" }
 *     GET  {API_BASE}/api/health.php  → { ok, ytdlp }
 *
 * Empty API_BASE = same origin (single vhost serving the frontend build and
 * the PHP files together, or local dev where Vite proxies to `php -S`).
 *
 * To point a statically-hosted frontend (GitHub Pages, Netlify, …) at an
 * external backend, build with:
 *
 *     VITE_API_URL=https://api.example.com npm run build
 *
 * The PHP side must then allow that origin (ALLOWED_ORIGIN env var).
 */
const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
const raw = env?.VITE_API_URL;

export const API_BASE: string = typeof raw === 'string' ? raw.replace(/\/+$/, '') : '';

/** Endpoint that turns a YouTube URL into an audio stream. */
export const TRACK_ENDPOINT = '/api/track.php';

/** Absolute URL for an API path. */
export function apiUrl(path: string): string {
  return API_BASE + path;
}

/** fetch() against the API base. */
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), init);
}
