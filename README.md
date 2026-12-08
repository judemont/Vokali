# Vokali

[![CI](https://github.com/judemont/Vokali/actions/workflows/ci.yml/badge.svg)](https://github.com/judemont/Vokali/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/judemont/Vokali)](https://github.com/judemont/Vokali/releases)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.en.html)

**Bring your music to life.**

Paste a YouTube link. Vokali pulls the audio, listens through the whole track once, then fills the screen: generative visuals that move with the music, and the lyrics, word by word, right on the voice.

*A TV, a playlist, no DJ, no tired visualizer from 2008 and everyone still singing along.*

<!-- DEMO: a clickable still of the video. GitHub strips <video> tags from a
     README, so the picture links to the file, which GitHub does play. -->
<p align="center">
  <a href="assets/demo.mp4">
    <img src="docs/screenshots/demo.jpg" alt="Watch the four-minute demo" width="840">
  </a>
  <br>
  <a href="assets/demo.mp4">▶ Watch the four-minute demo</a> — one song, start to finish,
  exported from Vokali itself.
</p>

## What it does

- **The lyrics, huge, word by word.** Everyone in the room can read them and sings along. When a word lands hard, the screen flashes with it.
- **A playlist, not just a song.** Paste a playlist link, it runs the whole set, and the next track is already loaded before the current one ends, the music never stops between two songs.
- **Visuals that answer the music.** Beats, colors, pulses: the picture moves with the song, and when the chorus comes in, the screen rises with it.
- **It has already heard the whole track.** Before the first frame, Vokali has listened through the entire song once. Nothing reacts late, every hit is already planned.
- **Take the night home.** One button in the player renders the karaoke into a video, picture and sound, ready to share before the party is even over.

<!-- SCREENSHOT: full-screen playback, ideally during a chorus -->
<p align="center">
  <img src="docs/screenshots/playback.png" alt="Vokali playing a track" width="840">
</p>

<!-- SCREENSHOT: the home screen with a few tracks in the library -->
<p align="center">
  <img src="docs/screenshots/home.png" alt="Vokali home screen" width="640">
</p>

## Install

### Linux and macOS

Open a terminal, paste this, press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.sh | bash
```

It finds the newest release, downloads the build for your machine, and asks
before it touches anything. On Linux you get to pick how it lands:

- **AppImage** — Vokali lives in your home folder and shows up in your
  applications menu, icon and all. No password, and it keeps itself up to date.
  It deliberately leaves WebKit, GTK and GStreamer to your distribution (that
  is the combination where audio and text rendering behave), so a minimal
  system needs `webkit2gtk-4.1` — which brings GTK 3 along — plus the GStreamer
  plugins `gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`,
  `gstreamer1.0-libav` and `gstreamer1.0-pulseaudio`, or their equivalent. The
  installer tells you if something is missing.
- **.deb** — for Debian, Ubuntu, Mint, Pop!_OS and friends: it installs like any
  other app, asks for your password, and stays put until you install the next
  version (same command again).

On macOS, Vokali is simply copied into `/Applications`.

### Windows

Download the `.exe` from the [latest
release](https://github.com/judemont/Vokali/releases/latest) and run it.

### Updating and removing

Already installed? The same command upgrades the AppImage, and the app tells you
when a new version is out. For a `.deb`, run it again.

To uninstall:

```sh
curl -fsSL https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.sh | bash -s -- --uninstall
```

On Windows, "Apps & features" does it.

Updates are signed: a download that someone tampered with cannot install itself.

## Build it yourself

You need Node.js 22+, the Rust toolchain, and on Linux the usual WebKitGTK packages, [tauri.app/start/prerequisites](https://tauri.app/start/prerequisites/) has the list for every distro.

```bash
git clone https://github.com/judemont/Vokali.git
cd Vokali
npm install

npm run dev        # run the app in development
npm run package    # build the installers (AppImage, .deb, NSIS)
```

## License

Vokali is free software under the [GPL-3.0](https://www.gnu.org/licenses/gpl-3.0.en.html) license.
