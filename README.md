# Vokali

Paste a **YouTube link** → the audio is downloaded automatically → the **entire track** is analyzed offline → the music plays while a generative artwork paints it in slow, flowing color on a black screen. Made to run on a TV behind a DJ or in a living room.

Because the whole track is known in advance, the visuals are not reactive guesses — they are **exact**: onsets, a kick-locked beat grid and musical sections are computed up front, and playback renders them sample-accurately against the audio clock. The piece moves through several color palettes as the music changes energy (calm intro → melodic verse → peak-time drop each get their own palette).

- **Frontend:** Svelte 5 + TypeScript (strict, zero `any`) + Vite. Raw WebGL (WebGL2, WebGL1 fallback) — one full-screen quad, one fragment shader, everything on the GPU. **Zero runtime dependencies beyond Svelte.**
- **Backend:** a small **PHP** script (no Composer dependencies) that turns the link into an MP3 streamed straight back using `yt-dlp` + `ffmpeg` — no disk cache, nothing stored.
- **Performance:** analysis of a 3.5-minute track takes ~0.1–1 s once; rendering is one draw call per frame with no per-frame allocation. 60 fps from a laptop to a 4K TV.

---

## Requirements

- Node 20+ (only to build/run the frontend)
- **PHP 8+** (CLI) on the machine running the server
- Python 3 + `yt-dlp`: `pip install -U yt-dlp`
- `ffmpeg` (used by yt-dlp for MP3 conversion): `apt install ffmpeg` / `brew install ffmpeg`

## Running

Two processes in dev: the PHP backend and the Vite dev server (which proxies `/api/*` to it).

```bash
npm install
npm run dev:server   # terminal 1 — php -S 127.0.0.1:8787 -t server (direct-file mode, like Apache)
npm run dev          # terminal 2 — http://localhost:5173
```

Open http://localhost:5173, paste a YouTube link, press **generate**. Each request downloads the audio fresh (a few seconds) and streams it straight to the browser — nothing is stored on the server.

### Production on Apache / nginx (plain PHP files, no router)

The backend is just these files, called directly by the web server:

```
server/
├── lib.php            # shared: config, CORS, URL parsing, yt-dlp download (temp spool, no cache)
├── api/track.php      # POST { "url": "…" } → 200 audio/mpeg body + X-Vokali-* headers
└── api/health.php     # GET → { ok, ytdlp }
```

**Single vhost (same-origin, zero frontend config):** upload the contents of `server/` into your document root together with the frontend build (`dist/`):

```
/var/www/vokali/
├── index.html          # from dist/
├── assets/             # from dist/
├── lib.php             # from server/
└── api/track.php, api/health.php
```

**API subdomain + static frontend elsewhere:** upload `server/` into the docroot of `api.example.com`, then build the frontend with `VITE_API_URL=https://api.example.com npm run build` and host `dist/` on any static host (GitHub Pages, Netlify, Cloudflare Pages…). Without `VITE_API_URL` the build stays same-origin (verified: the default bundle contains no absolute URL).

nginx example for the API subdomain:

```nginx
server {
    listen 443 ssl;                       # Let's Encrypt cert here
    server_name api.example.com;
    root /var/www/vokali-api;             # contient lib.php, api/
    location / { try_files $uri =404; }
    location ~ \.php$ {
        fastcgi_pass unix:/run/php/php8.3-fpm.sock;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    }
}
```

Apache needs nothing special beyond mod_php/php-fpm: `.php` files in the docroot just execute. Set the env vars for the vhost/pool: `ALLOWED_ORIGIN` (the frontend origin — required for cross-origin, `*` for local dev), `YTDLP` if the binary isn't in PATH. Nothing is cached on disk; PHP only needs its system temp dir to be writable.

> TLS is required if the frontend is HTTPS (browsers block mixed content): Let's Encrypt via nginx/Caddy/Cloudflare Tunnel, or the PaaS's own HTTPS.
> YouTube extraction occasionally needs a JS runtime — the server passes `--js-runtimes node` to yt-dlp automatically. Age-restricted or private videos fail with a calm error message in the UI.
>
> **Troubleshooting — shared hosting:** many shared hosts disable PHP process functions (`disable_functions=proc_open,…`). The server detects this and falls back to `popen`/`exec`/`shell_exec` (with a `timeout` guard); if *everything* is disabled, `api/health.php` reports `"blocked (process execution disabled on this host)"` and `api/track.php` returns a calm error instead of a fatal. In that case yt-dlp cannot run on that host — use a VPS, or ask the host to enable `proc_open`. yt-dlp + ffmpeg must also be installed/allowed on the host.

## Hosting the backend on an external server

That is exactly the "API subdomain" setup above: any VPS or PaaS with PHP 8+ / php-fpm, ffmpeg and `yt-dlp` (`pip install -U yt-dlp`) works. Copy `server/` to the server, set `ALLOWED_ORIGIN=https://your-frontend.example`, and build the frontend with `VITE_API_URL=https://api.example.com`. CORS preflight (`OPTIONS`) is handled inside each PHP file. No persistent volume needed — nothing is cached.

## How it works

```
server/
├── lib.php          # PHP, zéro dépendance : config, CORS, validation d'URL,
│                    # téléchargement yt-dlp (-x mp3 128k), spool temporaire, AUCUN cache
├── api/track.php    # POST { url } → corps audio/mpeg + en-têtes X-Vokali-*
└── api/health.php   # GET → statut + version yt-dlp
src/
├── App.svelte       # phases: input → downloading → analyzing → playing; transport wiring
├── UrlScreen.svelte # the link input + progress / error states
├── Transport.svelte # minimal auto-hiding player bar (play/pause, seek, new track, fullscreen)
└── lib/
    ├── config.ts      # EVERY tunable, commented for non-coders
    ├── analysis.ts    # offline full-track analysis (see below)
    ├── timeline.ts    # walks the analysis against the audio clock, per frame
    ├── player.ts      # Web Audio playback (play/pause/seek/loop), audio-clock position
    ├── engine.ts      # rAF loop + visibility + wake lock
    ├── visual.ts      # raw WebGL renderer: circle pool, seeded spawn positions
    ├── shaders.ts     # the GLSL (heavily commented), pool-size templated
    ├── wakeLock.ts    # Screen Wake Lock with graceful fallback
    └── color.ts       # hex/RGB/HSL helpers
```

### The offline analysis (`analysis.ts`)

The decoded audio is resampled to mono 22.05 kHz and scanned once with a 1024-point FFT (hop 512 ≈ 23 ms):

- **Band curves** — low (20–250 Hz), mid (250–2 kHz), high (2 kHz+) energies per frame, per-track normalized, then pre-smoothed with asymmetric attack/release. These become the background breathing and the circles' continuous brightness.
- **Onsets per band** — spectral flux vs a rolling local mean, peak-picked, with a refractory period. Mid onsets spawn the big soft circles, high onsets the sparkles.
- **Beat grid** — tempo from a normalized autocorrelation of the kick envelope (with octave folding into 70–175 BPM), phase refined by least-squares against the actual detected kicks, then every grid tick is snapped to the strongest real kick within ±80 ms. Result: the brightness pulse lands exactly on the kick, everywhere in the track, including breaks (no kick → no pulse).
- **Sections** — a spectral-novelty curve over 1-second feature windows finds structural boundaries (verse/drop/break…). Each section's mean energy picks a palette from `config.palettes` (its `energyRange`), and adjacent sections never share a palette when an alternative fits. Palettes crossfade over a few seconds at each boundary.

Everything is deterministic: same track → same picture, every time. Circle spawn positions are seeded by the event index, so replays are identical.

### The renderer (`visual.ts` + `shaders.ts`)

A fixed pool of circles is passed to the fragment shader as uniform arrays; the shader grows each circle fast (ease-out) and fades it exponentially, all in one additive pass. Colors are strictly palette-bound per band; tone mapping never reaches pure white; dithering kills banding on big screens. Handles resize/DPR, WebGL context loss/restoration, and tab visibility.

## Tuning

Open [`src/lib/config.ts`](src/lib/config.ts) — every knob is commented in plain language. The essentials:

| Want… | Turn… |
| --- | --- |
| More / fewer circles | `analysis.bands.*.onsetThreshold` (lower = more sensitive) |
| Punchier kick pulse | `visual.beatPulse.strength` (keep ≤ 0.15) |
| More palette changes | `analysis.sections.noveltySigma` ↓ or `maxSections` ↑ |
| Different color journeys | the `palettes` array + their `energyRange`s |
| Bigger calmer washes | `visual.circles.mid.radiusMax` ↑, `opacity` ↓, `fadeTime` ↑ |
| More sparkle | `visual.circles.high.opacity` ↑ |
| Stronger bass breathing | `visual.background.breathIntensity` |
| Symmetry style | `visual.mirror.x` / `mirror.y` |
| Softer on weak hardware | `visual.maxPixelRatio: 1.5` or `1`; `analysis.frameSize` 2048 for finer bands |
| Faster analysis | `analysis.targetSampleRate` 16000 |

**Tuning note (genres):** the analysis defaults were tuned against full YouTube tracks of **melodic techno / deep house (~120–126 BPM)**, **melodic drum & bass (~174 BPM)**, **lo-fi / EDM pop (~90 BPM)** (tested with Alan Walker – Faded, detected 89 BPM vs true 90) and **ambient/classical**. If your music reacts too much or too little, adjust `onsetThreshold` first (1.3–1.8 is the musical range), then `beat.bpmRange` / `octaveFoldRange`.

## UI

One input, one action. While playing, a minimal bar (play/pause, seek, new track, fullscreen) fades out after 3 idle seconds; move the pointer to bring it back. `Space` toggles play/pause. The screen never sleeps while playing (Wake Lock API, graceful fallback). The track loops forever — it's wall art.
