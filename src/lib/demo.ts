/**
 * DEMO ATTRACT MODE — the festive home screen.
 *
 * Runs the REAL renderer on the REAL canvas with a gentle synthetic "music"
 * so the entry screen is a living preview of the piece: the background
 * washes through every configured palette (one every ~20 s, crossfaded),
 * soft circles bloom on the beat of nothing in particular, and everything
 * breathes. Stopped the moment a real track takes over.
 *
 * Determinism is irrelevant here (it's just a preview), so Math.random is fine.
 */

import type { Config } from './config';
import { hexToRgb, hueShift, mixRgb, type Rgb } from './color';
import { Band, type FrameState } from './timeline';
import { Renderer } from './visual';

export class DemoAttract {
  private readonly renderer: Renderer;
  private readonly palettes: Rgb[][];
  private readonly drift: Config['visual']['paletteDrift'];

  /** One palette swap every ~20 s: the screen cycles through all the colors. */
  private static readonly PALETTE_PERIOD = 20;
  private static readonly CROSSFADE_SHARE = 0.15; // last 15% of each period blends

  private readonly state: FrameState = {
    low: 0,
    mid: 0,
    high: 0,
    loudness: 0,
    beatPulse: 0,
    flash: 0,
    camera: 0,
    shock: 0,
    spawns: [],
    colors: new Float32Array(15)
  };

  private raf = 0;
  private t = 0;
  private last = 0;
  private pulse = 0;
  private flash = 0;
  private midAcc = 0;
  private highAcc = 0;
  private beatAcc = 0;
  private lowAcc = 0;
  private midNext = 0.8;

  constructor(canvas: HTMLCanvasElement, private readonly cfg: Config) {
    this.renderer = new Renderer(canvas, cfg);
    this.palettes = cfg.palettes.map(
      (p): Rgb[] => [hexToRgb(p.bgA), hexToRgb(p.bgB), hexToRgb(p.low), hexToRgb(p.mid), hexToRgb(p.high)]
    );
    this.drift = cfg.visual.paletteDrift;
  }

  start(): void {
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.loop);
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.renderer.dispose();
  }

  private readonly loop = (now: number): void => {
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(Math.max((now - this.last) / 1000, 0), 0.1);
    this.last = now;
    this.t += dt;

    // Events live for exactly one frame — cleared before anything pushes.
    const s = this.state;
    s.spawns.length = 0;

    // A calm synthetic ambience: nothing sharp, just flow and gentle beats.
    s.low = 0.3 + 0.25 * Math.sin(this.t * 0.9);
    s.mid = 0.35 + 0.2 * Math.sin(this.t * 0.55 + 1.3);
    s.high = 0.25 + 0.2 * Math.sin(this.t * 0.35 + 2.1);
    s.loudness = 0.4 + 0.15 * Math.sin(this.t * 0.2);

    this.midAcc += dt;
    if (this.midAcc >= this.midNext) {
      this.midAcc = 0;
      this.midNext = 1.6 + Math.random() * 1.2; // one calm bloom every ~2 s
      s.spawns.push({
        band: Band.Mid,
        strength: 0.45 + Math.random() * 0.5,
        seed: randomSeed(),
        kind: 'circle'
      });
    }
    this.highAcc += dt;
    if (this.highAcc >= 0.9) {
      this.highAcc = 0;
      s.spawns.push({
        band: Band.High,
        strength: 0.3 + Math.random() * 0.4,
        seed: randomSeed(),
        kind: 'circle'
      });
    }
    this.beatAcc += dt;
    if (this.beatAcc >= 2.4) {
      this.beatAcc = 0;
      this.pulse = 1;
    }
    this.lowAcc += dt;
    if (this.lowAcc >= 2.8) {
      this.lowAcc = 0;
      this.flash = Math.min(1, this.flash + 0.18);
    }
    this.pulse *= Math.exp(-dt / this.cfg.visual.beatPulse.tau);
    this.flash *= Math.exp(-dt / this.cfg.visual.lowFlash.tau);
    s.beatPulse = this.pulse;
    s.flash = this.flash;

    this.computeColors();
    this.renderer.render(s, dt);
  };

  /** Current palette (crossfaded to the next near the end of its period) + drift. */
  private computeColors(): void {
    const n = this.palettes.length;
    const k = (this.t / DemoAttract.PALETTE_PERIOD) % n;
    const i = Math.floor(k);
    const cur = this.palettes[i];
    const next = this.palettes[(i + 1) % n];
    const frac = k - i;

    let colors: Rgb[] = cur;
    if (frac > 1 - DemoAttract.CROSSFADE_SHARE) {
      const blend = smoothstep((frac - (1 - DemoAttract.CROSSFADE_SHARE)) / DemoAttract.CROSSFADE_SHARE);
      colors = cur.map((c, idx) => mixRgb(c, next[idx], blend));
    }

    const shift = this.drift.enabled
      ? this.drift.amplitudeDeg * Math.sin((2 * Math.PI * this.t) / this.drift.periodSeconds)
      : 0;

    for (let c = 0; c < 5; c++) {
      const rgb = hueShift(colors[c], shift);
      this.state.colors[c * 3] = rgb[0];
      this.state.colors[c * 3 + 1] = rgb[1];
      this.state.colors[c * 3 + 2] = rgb[2];
    }
  }
}

function smoothstep(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

function randomSeed(): number {
  return Math.floor(Math.random() * 0x100000000);
}
