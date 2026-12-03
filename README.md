# Vokali

A **desktop app** ([Tauri](https://tauri.app) + Rust shell, system WebView) that turns a YouTube link into a living artwork: the audio is downloaded on your machine, the **entire track** is analyzed offline, then the music plays while generative visuals paint it in slow, flowing color on a black screen — with **large karaoke lyrics** that are part of the visual system. Made to run full screen on a TV behind a DJ or in a living room.

Because the whole track is known in advance, the visuals are not reactive guesses — they are **exact**: onsets, a kick-locked beat grid and musical sections are computed up front, and playback renders them sample-accurately against the audio clock. The piece moves through several color palettes as the music changes energy (calm intro → melodic verse → peak-time drop each get their own palette).

- **App shell:** Tauri 2. The Rust backend (`src-tauri/`) owns the full-screen window, yt-dlp, the local library and sleep inhibition; the UI is plain Svelte in the system WebView and talks to it through a typed IPC bridge (`src/lib/ipc.ts`, contract in `src/lib/ipc-types.ts`). **No server, no account, no Chromium inside the bundle.**
- **Downloader:** `yt-dlp`, auto-installed on **first launch** into the app's data dir from the official GitHub release (SHA256 verified against the release sums), and **self-heals** — if an extraction fails, the binary is re-downloaded once and the request retried. A system `yt-dlp` can be forced with `VOKALI_YTDLP=/path/to/yt-dlp`.
- **Library:** every downloaded track stays in `~/.config/Vokali/tracks/` (Linux) and replays instantly from the home screen — no re-download, no network. A library built with the previous Electron version is picked up as is.
- **Lyrics:** LRCLIB for the text and — for most popular tracks — for the **word-level timing too**: the `lyricsfile` field carries a YAML with one `start_ms` per word (`hasWordSync`). Zero computation, nothing to download, and usually more accurate than a transcription would be on sung audio. Tracks without word sync fall back to per-line LRC timestamps and the beat grid of `motion.ts`, so lyrics never freeze or drift.
- **Renderer:** Svelte 5 + TypeScript (strict, no `any`) + Vite. Raw WebGL (WebGL2, WebGL1 fallback) — one full-screen quad, one fragment shader, everything on the GPU. Only runtime dependency: `@tauri-apps/api`.
- **Weight:** one self-contained AppImage (~165 MB) and a 3 MB `.deb`. The AppImage carries the WebKitGTK stack (91 MB of `libwebkit2gtk`, 39 MB of JavaScriptCore, 38 MB of ICU) plus 271 GStreamer plugins and their codecs, so it plays audio on any x86-64 desktop without a package manager; the `.deb` names those packages as dependencies instead.
- **Performance:** analysis of a 3.5-minute track takes ~0.1–1 s once; rendering is one draw call per frame with no per-frame allocation. 60 fps from a laptop to a 4K TV.

---

## Requirements

- Node 20+ (Vite, Svelte, Tauri CLI)
- Rust toolchain (`rustup`, stable) and the native build tools of your platform
- Linux only: `webkit2gtk-4.1`, `libsoup-3.0`, GTK 3 development packages, plus the usual `pkg-config`/`libssl` — on Debian/Ubuntu:

  ```bash
  sudo apt install libwebkit2gtk-4.1-dev libsoup-3.0-dev libgtk-3-dev \
       build-essential curl wget file libssl-dev libayatana-appindicator3-dev librsvg2-dev
  ```

  The WebView decodes audio through **GStreamer**: install `gst-plugins-base`, `gst-plugins-good`, `gst-plugins-bad` and `gst-libav` so M4A/AAC files decode. Without them the app starts but cannot read a downloaded track. For the AppImage they are *not* just a runtime detail — `bundleMediaFramework` copies them into the bundle, so the build machine needs them installed too, plus `patchelf` (which linuxdeploy's GStreamer plugin calls).
- macOS: Xcode Command Line Tools. Windows: WebView2 runtime (preinstalled on Windows 11) + MSVC build tools.

## Running (dev)

```bash
npm install
npm run dev          # Vite + Tauri, hot reload of the renderer
```

Paste a YouTube link, press **generate**. First launch downloads yt-dlp (~15 MB, with progress); after that, everything is local.

```bash
npm run build        # renderer only → dist/
npm run package      # renderer + Rust + bundles → AppImage + .deb
npm run selftest     # headless check: yt-dlp installed, library readable (no display needed)
npm run selftest -- --download "https://youtu.be/…"   # + a real download
```

## Packaging

```bash
npm run package      # → Vokali_3.0.0_amd64.AppImage (165 MB) + Vokali_3.0.0_amd64.deb (3 MB)
```

One AppImage, built to run on any x86-64 desktop: no package manager, no missing library. `tauri build` hands the bundle to linuxdeploy, which copies **every** library the app links against — WebKitGTK (91 MB), JavaScriptCore (39 MB), ICU (38 MB) — and `bundle.linux.appimage.bundleMediaFramework` adds the GStreamer plugins WebKit needs to decode audio. Without them WebKit warns `GStreamer element appsink not found` and the app is silent: the generated `AppRun` points `GST_PLUGIN_SYSTEM_PATH_1_0` at `$APPDIR/usr/lib/gstreamer-1.0`, so that folder has to be populated. The `.deb` stays at 3 MB because it names those packages as dependencies instead of shipping them.

`scripts/package.mjs` wraps the build (`npm run package`) because two linuxdeploy behaviours break the AppImage on non-Debian build machines. It looks for the GStreamer helpers (`gst-plugin-scanner`, `gst-ptp-helper`) under `/usr/lib/<arch>-linux-gnu/…`, a Debian path, so on Arch or Fedora no helper is copied while the generated `AppRun` still exports `GST_PLUGIN_SCANNER_1_0` to that missing file — GStreamer warns *External plugin loader failed* and falls back to loading plugins in the WebKit process. And it copies **every** plugin installed on the machine, including `libgstpython.so`, which starts a Python interpreter with `PYTHONHOME` pointing at an AppImage that ships `libpython` but no standard library: *Fatal Python error: Failed to import encodings module*, and the audio process dies. The wrapper stages a plugin directory without the Python plugin and passes the real helper directory, so the bundle keeps 269 plugins and drops 6 MB of `libpython`.

That is the trade: 165 MB that works everywhere, versus ~35 MB that works only where WebKitGTK 4.1 and the GStreamer plugins are already installed. The app is meant to be copied onto a party laptop or a TV box, so the self-contained one wins — the extra weight is video codecs (`libx265` 21 MB, `libavcodec` 21 MB, `libaom` 9 MB) that arrive with the GStreamer plugins; they are left in on purpose, since trimming them is exactly how audio silently breaks.

Windows/macOS targets are added to `bundle.targets` in `src-tauri/tauri.conf.json`; the Rust side already picks the right yt-dlp asset per platform (`yt-dlp_linux`, `yt-dlp_linux_aarch64`, `yt-dlp.exe`, `yt-dlp_macos…`).

## Data & privacy

Everything stays on the user's machine, under the OS app-data dir:

```
~/.config/Vokali/          (Linux — %APPDATA%\Vokali on Windows, ~/Library/Application Support/Vokali on macOS)
├── bin/yt-dlp             # auto-installed downloader (+ version.txt)
└── tracks/                # the library: <videoId>.m4a + <videoId>.json (title, duration, date)
```

The folder name is kept from the Electron era on purpose (see `src-tauri/src/paths.rs`): an existing library keeps working. A fresh install uses `~/.config/coffee.jdm.vokali`.

Optional env vars: `VOKALI_YTDLP` (use a system yt-dlp), `VOKALI_COOKIES` (Netscape cookies file passed to yt-dlp — only if YouTube ever asks for a sign-in on that network; residential IPs are rarely flagged).

## If a download fails

The UI shows a calm one-line reason. The usual suspects: private/unavailable video, age-restricted video, live stream, or YouTube's anti-bot check. On the rare anti-bot case, retry first; if it persists, export cookies from a logged-in YouTube session (`yt-dlp --cookies-from-browser chrome --cookies cookies.txt`) and point `VOKALI_COOKIES` at the file.

## How it works

```
src-tauri/
├── Cargo.toml
├── tauri.conf.json     # full-screen window, CSP, bundle (AppImage/deb), icons
├── capabilities/       # permissions granted to the WebView (core only)
└── src/
    ├── main.rs         # thin entry point
    ├── lib.rs          # Tauri builder: single instance, commands, exit hook
    ├── commands.rs     # IPC surface (download/read/list/delete/status/keep-awake/quit)
    ├── ytdlp.rs        # yt-dlp manager: auto-install + SHA256, download, progress, errors
    ├── http.rs         # LRCLIB requests from the backend (no CORS in the WebView)
    ├── library.rs      # local library (tracks/<id>.m4a + .json)
    ├── paths.rs        # data dir (with migration from ~/.config/Vokali)
    ├── awake.rs        # sleep inhibition (systemd-inhibit / caffeinate)
    └── selftest.rs     # --selftest, runs before any GTK init (headless)
src/
├── App.svelte       # phases: input → download → analyze → lyrics → playing (or "no lyrics")
├── UrlScreen.svelte # link input + local library + progress / "no lyrics" / error states
├── Lyrics.svelte    # karaoke overlay: huge centered lines, progressive fill
├── Transport.svelte # minimal auto-hiding player bar (play/pause, seek, new track)
└── lib/
    ├── config.ts      # EVERY tunable, commented for non-coders
    ├── analysis.ts    # offline full-track analysis (see below)
    ├── lyrics.ts      # LRC + LRCLIB word-sync parsing, chorus detection, fetch
    ├── ipc.ts         # typed bridge to the Rust backend (invoke + events)
    ├── ipc-types.ts   # IPC contract shared by Rust and renderer
    ├── timeline.ts    # walks the analysis + lyrics against the audio clock, per frame
    ├── player.ts      # Web Audio playback (play/pause/seek/loop), audio-clock position
    ├── engine.ts      # rAF loop + visibility + wake lock
    ├── visual.ts      # raw WebGL renderer: circle pool, seeded spawn positions
    ├── shaders.ts     # the GLSL (heavily commented), pool-size templated
    ├── demo.ts        # festive attract mode behind the home screen
    ├── wakeLock.ts    # Screen Wake Lock, with system inhibition fallback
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

- The app tries LRCLIB's exact `get` (duration-assisted) and its `search` at the same time, then picks the candidate closest in duration **that has word-sync**, falling back to one with synchronized lines only. Instrumental entries are ignored.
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

The app opens **directly in full screen** and stays there (no full-screen button, no windowed mode). One input, one action, plus the local library under it (recent tracks, click to replay instantly, × to remove). While playing: karaoke lyrics centered as the main subject (viewport-sized lines, progressive fill, chorus emphasis), a minimal bar (play/pause, seek, new track) that fades out after 3 idle seconds — move the pointer to bring it back. `Space` toggles play/pause, `Escape` stops the track and goes straight back to the home screen (the player bar also shows a visible “new track” button on mouse move). No native menu bar: `Ctrl+N` brings the input back, `Ctrl+Q` quits, `Ctrl+R` reloads, `F12` opens the inspector (development builds only) — all handled in the renderer. When the track reaches its end the picture fades to black (`playback.endFadeSeconds`) and the home screen comes back for the next link — set `playback.loop: true` if you would rather have wall art that never stops.

**Screen sleep.** WebKitGTK does not implement the Screen Wake Lock API, so `wakeLock.ts` falls back to the Rust backend: `systemd-inhibit … sleep infinity` on Linux, `caffeinate` on macOS. WebViews that do expose the API (WebView2 on Windows) use it directly.

## Notes on the system WebView

The renderer is identical to the Chromium build, but the engine is the OS one — worth knowing:

- **WebGL2** is available in WebKitGTK 2.40+ with hardware acceleration; if a machine renders in software, lower `visual.maxPixelRatio` to `1`. `engine.ts` already handles context loss.
- **Audio decoding** goes through GStreamer on Linux (see the requirements above).
- **CSP** is enforced from `tauri.conf.json` and stays closed to the outside: the WebView makes no cross-origin request. Lyrics are fetched by the Rust backend (`src-tauri/src/http.rs`, host allow-list), which avoids WebKitGTK's CORS and forbidden-header quirks. A new remote service goes in the backend, not in the CSP.
