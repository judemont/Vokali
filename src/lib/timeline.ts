/**
 * TIMELINE — plays the precomputed analysis against the audio clock.
 *
 * The analysis module turned the track into exact curves and events; the
 * timeline is the thing that walks them at playback time. Every frame it:
 *
 *   • samples the pre-smoothed band/loudness curves at the audio position
 *     (with linear interpolation — butter-smooth at any frame rate);
 *   • emits the onset events the playhead crossed since last frame — each
 *     with a deterministic seed, so the same moment of the track always
 *     paints the same picture;
 *   • decays the kick pulse and the low-band bloom;
 *   • blends the section palettes (long crossfades at section boundaries)
 *     plus the slow hue drift, into a flat color array for the renderer.
 *
 * Zero allocation per frame: one persistent FrameState is filled in place.
 */

import { assignPalettes, sampleCurve, type BeatEvent, type OnsetEvent, type SectionInfo, type TrackAnalysis } from './analysis';
import { hexToRgb, hueShift, mixRgb, type Rgb } from './color';
import type { Config } from './config';
import type { Lyrics } from './lyrics';
import type { LineMotion } from './motion';

/** Frequency bands, in the order the shader indexes them. */
export enum Band {
  Low = 0,
  Mid = 1,
  High = 2
}

/** How a spawn is painted: a plain circle, a particle burst, or confetti. */
export type SpawnKind = 'circle' | 'burst' | 'confetti';

/** A visual event the playhead crossed this frame. */
export interface SpawnEvent {
  band: Band;
  /** 0..1, from the onset's strength. */
  strength: number;
  /** Deterministic seed → deterministic spawn position (replayable art). */
  seed: number;
  kind: SpawnKind;
}

/** A lyrics line as a visual event: a bloom at its start. */
interface LyricEvent {
  time: number;
  /** Size of the bloom, derived from the musical energy of the instant + chorus. */
  strength: number;
  /** Choruses pulse on top, like soft kicks. */
  chorus: boolean;
}

/** Everything the renderer needs for one frame. Reused, never reallocated. */
export interface FrameState {
  low: number;
  mid: number;
  high: number;
  loudness: number;
  /** Kick pulse envelope, 0..1 (renderer applies the strength). */
  beatPulse: number;
  /** Low-band bloom on the background, 0..1. */
  flash: number;
  /** Beat-synced camera zoom envelope, 0..1 (renderer applies the strength). */
  camera: number;
  /** Chorus shockwave progress 0..1 (0 = no ring on screen). */
  shock: number;
  spawns: SpawnEvent[];
  /** 15 floats: bgA, bgB, low, mid, high — the blended palette + drift. */
  colors: Float32Array;
}

/** One palette as five RGB triplets (bgA, bgB, low, mid, high). */
type PaletteColors = readonly [Rgb, Rgb, Rgb, Rgb, Rgb];

export class Timeline {
  private readonly paletteColors: PaletteColors[];
  private readonly crossfade: number;
  private readonly drift: Config['visual']['paletteDrift'];

  /** Event cursors: first not-yet-consumed index per event list. */
  private lowCursor = 0;
  private midCursor = 0;
  private highCursor = 0;
  private beatCursor = 0;
  private lyricCursor = 0;
  private lastTime = 0;

  private pulse = 0;
  private flash = 0;
  private camera = 0;
  /** 0 = idle; otherwise the shockwave progress, advancing in sample(). */
  private shock = 0;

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

  /** Visual bloom at the start of each lyrics line (keyed to the energy). */
  private readonly lyricEvents: LyricEvent[] = [];

  constructor(
    private readonly analysis: TrackAnalysis,
    private readonly cfg: Config,
    lyrics?: Lyrics,
    motion?: LineMotion[]
  ) {
    this.paletteColors = cfg.palettes.map((p): PaletteColors => [
      hexToRgb(p.bgA),
      hexToRgb(p.bgB),
      hexToRgb(p.low),
      hexToRgb(p.mid),
      hexToRgb(p.high)
    ]);
    this.crossfade = cfg.visual.sectionCrossfade;
    this.drift = cfg.visual.paletteDrift;
    // Decide which palette each section wears, based on its measured energy.
    assignPalettes(
      analysis.sections,
      cfg.palettes.map((p) => p.energyRange)
    );
    // The lyrics become visual events: at each line, a bloom
    // sized by the loudness of the instant; choruses pulse on top.
    // In punch/slam mode, each revealed WORD also blooms the decor
    // (`lyrics.motion.wordBloom`): the text and the image breathe together.
    if (lyrics) {
      const bloom = cfg.lyrics.motion.enabled ? cfg.lyrics.motion.wordBloom : 0;
      for (let li = 0; li < lyrics.lines.length; li++) {
        const line = lyrics.lines[li];
        const energy = sampleCurve(analysis.loudness, analysis.hopTime, line.time);
        this.lyricEvents.push({
          time: line.time,
          strength: line.chorus ? 0.75 + 0.25 * energy : 0.3 + 0.5 * energy,
          chorus: line.chorus
        });
        const lineMotion = motion?.[li];
        if (!lineMotion || lineMotion.mode === 'flow' || bloom <= 0) {continue;}
        for (let w = 1; w < lineMotion.cues.length; w++) {
          const cue = lineMotion.cues[w];
          this.lyricEvents.push({
            time: cue.time,
            strength: bloom * (0.35 + 0.5 * cue.strength),
            chorus: false
          });
        }
      }
    }
  }

  /**
   * Produce the frame state at playback time `t` (seconds into the track).
   * `dt` is the frame delta in seconds. Safe to call when paused (decay only).
   */
  sample(t: number, dt: number): FrameState {
    const st = this.state;
    st.spawns.length = 0;

    // ── events the playhead crossed since last frame ──────────────────────
    if (t > this.lastTime) {
      const window: [number, number] = [this.lastTime, t];
      this.collectLow(this.analysis.onsets.low, window);
      this.collectSpawns(this.analysis.onsets.mid, this.midCursor, Band.Mid, window, (c) => (this.midCursor = c));
      this.collectSpawns(this.analysis.onsets.high, this.highCursor, Band.High, window, (c) => (this.highCursor = c));
      this.collectBeats(this.analysis.beats, window);
      this.collectLyrics(window);
    }
    this.lastTime = t;

    // ── envelope decays (kick pulse, background bloom, camera, shockwave) ──
    this.pulse *= Math.exp(-dt / this.cfg.visual.beatPulse.tau);
    this.flash *= Math.exp(-dt / this.cfg.visual.lowFlash.tau);
    this.camera *= Math.exp(-dt / this.cfg.visual.effects.camera.tau);
    if (this.shock > 0) {
      this.shock += dt / this.cfg.visual.effects.shockwave.durationSeconds;
      if (this.shock >= 1) {
        this.shock = 0;
      }
    }
    st.beatPulse = this.pulse;
    st.flash = this.flash;
    st.camera = this.camera;
    st.shock = this.shock;

    // ── curve sampling with linear interpolation ──────────────────────────
    const { hopTime } = this.analysis;
    const fi = Math.min(this.analysis.low.length - 1, Math.max(0, t / hopTime));
    const i0 = Math.floor(fi);
    const i1 = Math.min(i0 + 1, this.analysis.low.length - 1);
    const frac = fi - i0;
    st.low = lerp(this.analysis.low[i0] ?? 0, this.analysis.low[i1] ?? 0, frac);
    st.mid = lerp(this.analysis.mid[i0] ?? 0, this.analysis.mid[i1] ?? 0, frac);
    st.high = lerp(this.analysis.high[i0] ?? 0, this.analysis.high[i1] ?? 0, frac);
    st.loudness = lerp(this.analysis.loudness[i0] ?? 0, this.analysis.loudness[i1] ?? 0, frac);

    // ── palette (section colors, crossfaded, hue-drifted) ──────────────────
    this.computeColors(t);
    return st;
  }

  /** Jump the playhead (seek / restart): skip events silently, reset envelopes. */
  reset(t: number): void {
    this.lastTime = t;
    this.lowCursor = firstIndexAtOrAfter(this.analysis.onsets.low, t);
    this.midCursor = firstIndexAtOrAfter(this.analysis.onsets.mid, t);
    this.highCursor = firstIndexAtOrAfter(this.analysis.onsets.high, t);
    this.beatCursor = firstIndexAtOrAfter(this.analysis.beats, t);
    this.lyricCursor = firstIndexAtOrAfter(this.lyricEvents, t);
    this.pulse = 0;
    this.flash = 0;
    this.camera = 0;
    this.shock = 0;
    this.state.spawns.length = 0;
  }

  // ── private ────────────────────────────────────────────────────────────────

  private collectLow(events: OnsetEvent[], window: Readonly<[number, number]>): void {
    let i = this.lowCursor;
    for (; i < events.length; i++) {
      const ev = events[i];
      if (ev.time > window[1]) {break;}
      if (ev.time > window[0]) {
        this.flash = Math.min(
          1,
          this.flash + this.cfg.visual.lowFlash.strength * ev.strength
        );
        // A strong kick also bursts particles outward from the center.
        if (ev.strength >= this.cfg.visual.effects.burst.minStrength) {
          this.state.spawns.push({
            band: Band.Low,
            strength: ev.strength,
            seed: (i + 1) * 2246822519,
            kind: 'burst'
          });
        }
      }
    }
    this.lowCursor = i;
  }

  private collectSpawns(
    events: OnsetEvent[],
    from: number,
    band: Band,
    window: Readonly<[number, number]>,
    setCursor: (c: number) => void
  ): void {
    let i = from;
    for (; i < events.length; i++) {
      const ev = events[i];
      if (ev.time > window[1]) {break;}
      if (ev.time > window[0]) {
        // Seed from the event index: the same moment always looks the same.
        this.state.spawns.push({
          band,
          strength: ev.strength,
          seed: (i + 1) * 2654435761 + band,
          kind: 'circle'
        });
      }
    }
    setCursor(i);
  }

  private collectBeats(events: BeatEvent[], window: Readonly<[number, number]>): void {
    let i = this.beatCursor;
    for (; i < events.length; i++) {
      const ev = events[i];
      if (ev.time > window[1]) {break;}
      if (ev.time > window[0]) {
        this.pulse = Math.max(this.pulse, ev.strength);
        this.camera = Math.max(this.camera, ev.strength);
      }
    }
    this.beatCursor = i;
  }

  /**
   * Each lyrics line triggers a bloom; a chorus pulses and lights up
   * the background like a soft kick — the text IS a musical event.
   */
  private collectLyrics(window: Readonly<[number, number]>): void {
    let i = this.lyricCursor;
    for (; i < this.lyricEvents.length; i++) {
      const ev = this.lyricEvents[i];
      if (ev.time > window[1]) {break;}
      if (ev.time > window[0]) {
        this.state.spawns.push({
          band: Band.Mid,
          strength: ev.strength,
          seed: (i + 1) * 1013904223,
          kind: 'circle'
        });
        if (ev.chorus) {
          this.pulse = Math.max(this.pulse, 0.85);
          this.flash = Math.min(1, this.flash + 0.25);
          // Chorus = confetti rain + an expanding ring of light. The ring is
          // restarted only once the previous one is half-way out.
          this.state.spawns.push({
            band: Band.High,
            strength: 1,
            seed: (i + 1) * 668265263,
            kind: 'confetti'
          });
          if (this.shock <= 0 || this.shock > 0.5) {
            this.shock = 0.0001;
          }
        }
      }
    }
    this.lyricCursor = i;
  }

  /** Section palette at time t, crossfading near boundaries, plus hue drift. */
  private computeColors(t: number): void {
    const sections: SectionInfo[] = this.analysis.sections;
    // Current section: last one whose start is <= t (clamped).
    let idx = 0;
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].start <= t) {idx = i;}
      else {break;}
    }
    const current = this.paletteColors[sections[idx].paletteIndex] ?? this.paletteColors[0];

    let colors: PaletteColors = current;
    if (idx > 0) {
      const since = t - sections[idx].start;
      if (since < this.crossfade) {
        const prev = this.paletteColors[sections[idx - 1].paletteIndex] ?? current;
        const k = smoothstep(since / this.crossfade);
        colors = mixPalette(prev, current, k);
      }
    }

    const shift = this.drift.enabled
      ? this.drift.amplitudeDeg * Math.sin((2 * Math.PI * t) / this.drift.periodSeconds)
      : 0;

    for (let c = 0; c < 5; c++) {
      const rgb = hueShift(colors[c], shift);
      this.state.colors[c * 3] = rgb[0];
      this.state.colors[c * 3 + 1] = rgb[1];
      this.state.colors[c * 3 + 2] = rgb[2];
    }
  }
}

/* ── helpers ─────────────────────────────────────────────────────────────────── */

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

function mixPalette(a: PaletteColors, b: PaletteColors, t: number): PaletteColors {
  return [
    mixRgb(a[0], b[0], t),
    mixRgb(a[1], b[1], t),
    mixRgb(a[2], b[2], t),
    mixRgb(a[3], b[3], t),
    mixRgb(a[4], b[4], t)
  ];
}

/** First event at or after `t` (event lists are sorted by time). */
function firstIndexAtOrAfter(events: readonly { time: number }[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].time < t) {lo = mid + 1;}
    else {hi = mid;}
  }
  return lo;
}
