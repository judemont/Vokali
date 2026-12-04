# Vokali

[![CI](https://github.com/judemont/Vokali/actions/workflows/ci.yml/badge.svg)](https://github.com/judemont/Vokali/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/judemont/Vokali)](https://github.com/judemont/Vokali/releases)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.en.html)

**Bring your music to life.**

Paste a YouTube link. Vokali pulls the audio, listens through the whole track once, then fills the screen: generative visuals that move with the music, and the lyrics, word by word, right on the voice.

It was made for parties. A TV, a playlist, no DJ, no tired visualizer from 2008 — and everyone still singing along.

<!-- SCREENSHOT: full-screen playback, ideally during a chorus -->
<p align="center">
  <img src="docs/screenshots/playback.png" alt="Vokali playing a track" width="840">
</p>

## What it does

- **The lyrics, huge, word by word.** Everyone in the room can read them — and sings along. When a word lands hard, the screen flashes with it.
- **Visuals that answer the music.** Beats, colors, pulses: the picture moves with the song, and when the chorus comes in, the screen rises with it.
- **It has already heard the whole track.** Before the first frame, Vokali has listened through the entire song once. Nothing reacts late — every hit is already planned.
- **Take the night home.** One button in the player renders the karaoke into a video, picture and sound — ready to share before the party is even over.

<!-- SCREENSHOT: the home screen with a few tracks in the library -->
<p align="center">
  <img src="docs/screenshots/home.png" alt="Vokali home screen" width="640">
</p>

## Privacy

Vokali runs entirely on your machine. There is no account, no server, and no analytics — the app never measures anything about you.

It talks to exactly three places on the internet:

| Where | Why |
| --- | --- |
| YouTube | download the audio of the link you gave, from your machine |
| [LRCLIB](https://lrclib.net) | fetch the lyrics |
| GitHub | check for updates |

That is the whole list. The audio files and the library live in a local folder you can empty at any time. And Vokali does not listen to your room: it analyzes the file, never the microphone.

## Install

Two minutes, no account, nothing to compile.

### Linux and macOS

Open a terminal, paste this, press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.sh | bash
```

It finds the newest release, downloads the build for your machine, and asks
before it touches anything. On Linux you get to pick how it lands:

- **AppImage** — Vokali lives in your home folder and shows up in your
  applications menu, icon and all. No password, and it keeps itself up to date.
- **.deb** — for Debian, Ubuntu, Mint, Pop!_OS and friends: it installs like any
  other app, asks for your password, and stays put until you install the next
  version (same command again).

On macOS, Vokali is simply copied into `/Applications`.

### Windows

Download the `.exe` from the [latest
release](https://github.com/judemont/Vokali/releases/latest) and run it. It
installs for your user only — Start-menu entry, icon, no administrator rights.

### Updating and removing

Already installed? The same command upgrades the AppImage, and the app tells you
when a new version is out. For a `.deb`, run it again.

To uninstall:

```sh
curl -fsSL https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.sh | bash -s -- --uninstall
```

On Windows, "Apps & features" does it.

Updates are signed: a download that someone tampered with cannot install itself.

### One extra for the video export

Saving a video needs FFmpeg, a free media tool that most Linux distributions
already include (`sudo apt install ffmpeg` if yours doesn't). Vokali tells you
if it is missing — playback works without it.

## Build it yourself

You need Node.js 22+, the Rust toolchain, and on Linux the usual WebKitGTK packages — [tauri.app/start/prerequisites](https://tauri.app/start/prerequisites/) has the list for every distro.

```bash
git clone https://github.com/judemont/Vokali.git
cd Vokali
npm install

npm run dev        # run the app in development
npm run package    # build the installers (AppImage, .deb, NSIS)
```

## License

Vokali is free software under the [GPL-3.0](https://www.gnu.org/licenses/gpl-3.0.en.html) license.
