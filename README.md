# Vokali

A **desktop app** (Electron) that turns a YouTube link into a living artwork: the audio is downloaded on your machine, the **entire track** is analyzed offline, then the music plays while generative visuals paint it in slow, flowing color on a black screen — with **large karaoke lyrics** that are part of the visual system. Made to run full screen on a TV behind a DJ or in a living room.

Because the whole track is known in advance, the visuals are not reactive guesses — they are **exact**: onsets, a kick-locked beat grid and musical sections are computed up front, and playback renders them sample-accurately against the audio clock. The piece moves through several color palettes as the music changes energy (calm intro → melodic verse → peak-time drop each get their own palette).

- **App shell:** Electron. The main process (`electron/main.ts`, strict TS) owns the window, the downloads and the local library; the renderer is sandboxed (`contextIsolation`, no Node) and talks only through a typed IPC bridge (`window.vokali`, exposed by `electron/preload.ts`, typed in `src/lib/ipc.ts`). **No server, no PHP, no CORS, no account.**
- **Downloader:** `yt-dlp`, auto-installed on **first launch** into the app's data dir from the official GitHub release (SHA256 verified against the release sums), and **self-heals** — if an extraction fails, the binary is re-downloaded once and the request retried. A system `yt-dlp` can be forced with `VOKALI_YTDLP=/path/to/yt-dlp`.
- **Library:** every downloaded track stays in `~/.config/Vokali/tracks/` (Linux) and replays instantly from the home screen — no re-download, no network.
- **Lyrics:** LRCLIB for the text and — for most popular tracks — for the **word-level timing too**: the `lyricsfile` field carries a YAML with one `start_ms` per word (`hasWordSync`). Zero computation, nothing to download, and usually more accurate than a transcription would be on sung audio. Tracks without word sync fall back to per-line LRC timestamps and the beat grid of `motion.ts`, so lyrics never freeze or drift.
- **Renderer:** Svelte 5 + TypeScript (strict, no `any`) + Vite. Raw WebGL (WebGL2, WebGL1 fallback) — one full-screen quad, one fragment shader, everything on the GPU. **Zero runtime dependencies beyond Svelte.**
- **Performance:** analysis of a 3.5-minute track takes ~0.1–1 s once; rendering is one draw call per frame with no per-frame allocation. 60 fps from a laptop to a 4K TV.

---

## Requirements

- Node 20+ (to build and run the app in dev)
- Nothing else: yt-dlp installs itself, no Python, no ffmpeg (the raw audio stream is decoded directly by the app)

## Running (dev)

```bash
npm install
npm run dev          # Vite + Electron, hot reload of the renderer
```

Paste a YouTube link, press **generate**. First launch downloads yt-dlp (~15 Mo, with progress); after that, everything is local.

```bash
npm run build        # dist/ (renderer) + dist-electron/ (main, preload)
npm start            # run the built app
npm run selftest     # headless check: yt-dlp installed, library readable
npm run selftest -- --download "https://youtu.be/…"   # + a real download
```

## Packaging (Linux)

```bash
npm run package      # → release/Vokali-<version>.AppImage  (electron-builder)
```

Windows/macOS targets are a one-line change in `package.json` (`build.win` / `build.mac`); the main process already picks the right yt-dlp asset per platform (`yt-dlp_linux`, `yt-dlp_linux_aarch64`, `yt-dlp.exe`, `yt-dlp_macos…`).

## Data & privacy

Everything stays on the user's machine, under the OS app-data dir:

```
~/.config/Vokali/          (Linux — %APPDATA%\Vokali on Windows, ~/Library/Application Support/Vokali on macOS)
├── bin/yt-dlp             # auto-installed downloader (+ version.txt)
├── tracks/                # the library: <videoId>.m4a + <videoId>.json (title, duration, date)
└── window.json            # remembered window size/position
```

Optional env vars (main process): `VOKALI_YTDLP` (use a system yt-dlp), `VOKALI_COOKIES` (Netscape cookies file passed to yt-dlp — only if YouTube ever asks for a sign-in on that network; residential IPs are rarely flagged).

## If a download fails

The UI shows a calm one-line reason. The usual suspects: private/unavailable video, age-restricted video, live stream, or YouTube's anti-bot check. On the rare anti-bot case, retry first; if it persists, export cookies from a logged-in YouTube session (`yt-dlp --cookies-from-browser chrome --cookies cookies.txt`) and point `VOKALI_COOKIES` at the file.

## How it works

```
electron/
├── main.ts          # window, IPC, yt-dlp manager (auto-install + SHA256), downloads, library
├── preload.ts       # contextBridge: window.vokali (typed in src/lib/ipc-types.ts)
src/
├── App.svelte       # phases: input → download → analyze → lyrics → playing (or "no lyrics")
├── UrlScreen.svelte # link input + local library + progress / "no lyrics" / error states
├── Lyrics.svelte    # karaoke overlay: huge centered lines, progressive fill
├── Transport.svelte # minimal auto-hiding player bar (play/pause, seek, new track, fullscreen)
└── lib/
    ├── config.ts      # EVERY tunable, commented for non-coders
    ├── analysis.ts    # offline full-track analysis (see below)
    ├── lyrics.ts      # LRC + LRCLIB word-sync parsing, chorus detection, fetch
    ├── ipc.ts         # typed bridge to the Electron main (download/read/library)
    ├── ipc-types.ts   # IPC contract shared by main and renderer
    ├── timeline.ts    # walks the analysis + lyrics against the audio clock, per frame
    ├── player.ts      # Web Audio playback (play/pause/seek/loop), audio-clock position
    ├── engine.ts      # rAF loop + visibility + wake lock
    ├── visual.ts      # raw WebGL renderer: circle pool, seeded spawn positions
    ├── shaders.ts     # the GLSL (heavily commented), pool-size templated
    ├── demo.ts        # festive attract mode behind the home screen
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

### The lyrics (`lyrics.ts`, `Lyrics.svelte`)

Lyrics are fetched from **LRCLIB** (public API, no key) using the cleaned video title (noise tags like “Official Video”, “4K Remaster” and trailing `feat.` are stripped to get artist + track) and the track duration:

- The app tries LRCLIB's exact `get` (duration-assisted), then `search` and picks the candidate closest in duration **that has synchronized lyrics** (karaoke needs them). Instrumental entries are ignored.
- **If no synced lyrics are found, playback is blocked** and the app asks: “play without lyrics” or “change track”.
- **Display** — one huge line at the center of the screen, filled progressively as the line plays (karaoke), with the next line previewed small and dimmed. **Chorus lines** (repeated ≥ `lyrics.chorusMinRepeats` times) render larger with a stronger glow and size follows the track's loudness at the line's moment.
- **One sentence, one direction** — each line is auto-fitted to a single row (the font shrinks until it fits, with a legibility floor), so the karaoke sweep always reads left to right. Normally long lines fall back to two rows, and the fill is still per-word in reading order (row 1 then row 2), never two rows filling at the same time. The overlay advances on `requestAnimationFrame` with a `setInterval` safety net, so throttled frames can't freeze the text while the music plays.
- **Part of the graphics, not just text** — the timeline turns every lyric line into a visual event: a mid-circle bloom sized by the music's energy *at that instant* (refrains also pulse the brightness and bloom the background, like a soft kick). The same deterministic pipeline drives them, so text and image breathe together.

### Word-level choreography (`motion.ts`)

When LRCLIB has a word-sync file, each word already has its real `start_ms` — `motion.ts` uses it directly (`cuesFromWordTimes`), so words land on the actual vocal. For tracks without word sync, the offline analysis decides instead: it already knows every kick (detected on the bass) and the tempo, so `buildMotion()` places the words on that grid — kicks first, then the eighth-note subdivision between them, interpolated between consecutive kicks so a live-played tempo doesn't drift. Two words never land closer than `minCueGap`, so nothing double-flashes.

Each line then gets a style, chosen from what the music is doing:

| Style | When | What you see |
| --- | --- | --- |
| `flow` | verses, calm sections | the whole line fitted on one row, words light up in order |
| `punch` | track ≥ `punch.minBpm` and loud enough | same layout, but unsung words are nearly dark and each word slams in on the beat |
| `slam` | a chorus line lasting ≥ `slam.chorusMinSpan` | **one word at a time, huge** (up to `slam.maxScale`), revealed on the bass, with the rest of the phrase kept dim underneath |

Every reveal also has a size (`strength`, from the hit + the bass envelope) that drives the word's pop, and in punch/slam lines each word blooms the artwork (`lyrics.motion.wordBloom`) — so a slow chorus physically moves the picture word by word. All of it lives in `CONFIG.lyrics.motion`.

**Flashes.** Some words do not simply appear, they hit the screen: a burst of size plus a white glow, landing slightly off-center, that settles in about half a second (`lyrics.motion.flash`). A word flashes when its musical hit is strong enough (`minStrength`) or every `everyN` words, so quiet passages keep a beat. The burst stays at its maximum for `holdSeconds` before decaying (`decay`), so the hit is readable at party distance. In slam mode (chorus word by word) each flashed word keeps its own resting position (`restOffset` + `offset`/`offsetX` in vh): consecutive words visibly land at different spots, and the same word always lands at the same place (deterministic hash). In full-line modes the words come back to the line, unless `offsetInPunch` lets the burst shift them. The fitting reserves room for the burst + offset so a giant word never spills off screen.

### The renderer (`visual.ts` + `shaders.ts`)

A fixed pool of circles is passed to the fragment shader as uniform arrays; the shader grows each circle fast (ease-out) and fades it exponentially, all in one additive pass. Colors are strictly palette-bound per band; tone mapping never reaches pure white; dithering kills banding on big screens. Handles resize/DPR, WebGL context loss/restoration, and tab visibility.

## Tuning

Open [`src/lib/config.ts`](src/lib/config.ts) — every knob is commented in plain language. The essentials:

| Want… | Turn… |
| --- | --- |
| More / fewer circles | `analysis.bands.*.onsetThreshold` (lower = more sensitive) |
| Punchier kick pulse | `visual.beatPulse.strength` (keep ≤ 0.15) |
| More palette changes | `analysis.sections.noveltySigma` ↓ or `maxSections` ↑ |
| Ignore word-level timing (line-level only) | `lyrics.wordSync.enabled: false` |
| Fewer / more lyrics counted as chorus | `lyrics.chorusMinRepeats` ↑ / ↓, `chorusMinLength` |
| Different color journeys | the `palettes` array + their `energyRange`s |
| Bigger calmer washes | `visual.circles.mid.radiusMax` ↑, `opacity` ↓, `fadeTime` ↑ |
| More sparkle | `visual.circles.high.opacity` ↑ |
| Stronger bass breathing | `visual.background.breathIntensity` |
| Symmetry style | `visual.mirror.x` / `mirror.y` |
| Softer on weak hardware | `visual.maxPixelRatio: 1.5` or `1`; `analysis.frameSize` 2048 for finer bands |
| Faster analysis | `analysis.targetSampleRate` 16000 |

**Tuning note (genres):** the analysis defaults were tuned against full YouTube tracks of **melodic techno / deep house (~120–126 BPM)**, **melodic drum & bass (~174 BPM)**, **lo-fi / EDM pop (~90 BPM)** (tested with Alan Walker – Faded, detected 89 BPM vs true 90) and **ambient/classical**. If your music reacts too much or too little, adjust `onsetThreshold` first (1.3–1.8 is the musical range), then `beat.bpmRange` / `octaveFoldRange`.

## UI

The app opens **directly in full screen**. One input, one action, plus the local library under it (recent tracks, click to replay instantly, × to remove). While playing: karaoke lyrics centered as the main subject (viewport-sized lines, progressive fill, chorus emphasis), a minimal bar (play/pause, seek, new track, fullscreen) that fades out after 3 idle seconds — move the pointer to bring it back. `Space` toggles play/pause, `Escape` stops the track and goes straight back to the home screen (the player bar also shows a visible “new track” button on mouse move). The screen never sleeps while playing (Wake Lock API, graceful fallback). When the track reaches its end the picture fades to black (`playback.endFadeSeconds`) and the home screen comes back for the next link — set `playback.loop: true` if you would rather have wall art that never stops.
