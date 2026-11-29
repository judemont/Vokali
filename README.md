# Ambiflux

An ambient music visualizer for TVs — full-screen, cast-friendly, and deliberately slow. No backend, no API keys, no tracking.

## What it does

- **Audio input** from the device microphone via `getUserMedia` (requires a user gesture and HTTPS), with a fallback to uploading a local audio file.
- **Web Audio API** with an `AnalyserNode` (FFT size 2048) extracting bass / mid / treble band energy.
- **Beat detection** from bass energy variance against a ~1 s rolling average.
- All audio features are smoothed with **exponential smoothing (~0.05–0.2 per frame)**, so the visuals drift slowly and organically — no strobing.
- **Rendering**: a full-screen WebGL fragment shader using fractal Brownian motion noise (fBm). Bass drives noise scale, mid drives distortion, treble adds fine detail and intensity. Beat events trigger subtle brightness pulses and palette shifts.
- **4 curated palettes** — dark, moody, elegant (Ember, Abyss, Moss, Dusk). Colors drift slowly over time within each palette. Optional **auto rotation** switches palettes every ~2 minutes.
- **Minimalist UI**: a landing screen with a single Start button, then visuals only. Tapping the screen opens a small settings overlay (palette, mic, file input, full screen).
- **Screen Wake Lock API** keeps the display awake while running.
- Respects `prefers-reduced-motion`: slower smoothing, reduced pulse intensity, and calmer motion.

## Casting

Open the deployed site on a laptop or phone, cast the tab to a Chromecast, then press Start. For the microphone route, start the site on the device with the mic; for the cleanest TV experience, play music on a nearby speaker and use the mic input, or load an audio file.

## Development

```bash
npm install
npm run dev      # local dev server
npm run build    # static build in dist/
npm run preview  # preview the build
```

## Deployment (GitHub Pages)

The site is a fully static build. `npm run build` outputs to `dist/`, and `vite.config.ts` sets `base: '/Ambiflux/'` for a project-pages URL.

1. Push to `main`.
2. In **Settings → Pages**, choose **GitHub Actions** as the source.
3. The included workflow (`.github/workflows/deploy.yml`) builds and deploys on every push to `main`.

Microphone access requires HTTPS — GitHub Pages provides this automatically.

## License

MIT
