/**
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 *  VOKALI — CONFIGURATION
 *
 *  The only file you should ever need to edit. Every number that shapes what
 *  you see or hear lives here, commented in plain language so a non-coder can
 *  safely tune the experience.
 *
 *  How it works now: you paste a YouTube link → the server downloads the audio
 *  (yt-dlp + ffmpeg) → the browser decodes it and analyzes the ENTIRE
 *  track offline (energy curves, onsets, a beat grid, and musical sections) →
 *  playback starts and the visual runs in perfect sync with the music.
 *
 *  Units:
 *    • Times in SECONDS, sizes in fractions of HALF THE SCREEN HEIGHT.
 *    • Energies/brightness 0..1 unless stated otherwise.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 */

/* ─────────────────────────────────────────────────────────────────────────────
 * PALETTES — the colors of the piece.
 *
 * Each palette permanently binds one color to each frequency band (bass,
 * mids, highs), so what you see is meaningfully tied to what you hear.
 * Keep the hues of a palette close together (2–3 neighbors); that restraint
 * is what makes it feel designed rather than a rainbow mess.
 *
 * `energyRange` says which music energy (0 calm … 1 intense) the palette
 * suits. During the offline analysis the track is split into sections, each
 * section's energy is measured, and the palette whose range fits is used for
 * that section — this is how the piece moves through several colors across
 * one track. Neighboring sections never repeat a palette if an alternative
 * fits. Ranges may overlap; order palettes from calm to intense.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface PaletteDef {
  /** Human-readable name (documentation only). */
  name: string;
  /** Deep end of the background gradient. Keep it near-black. */
  bgA: string;
  /** Other end of the background gradient. A little brighter, still deep. */
  bgB: string;
  /** Color permanently bound to the low band (bass / kicks). */
  low: string;
  /** Color permanently bound to the mid band (chords, vocals, stabs). */
  mid: string;
  /** Color permanently bound to the high band (hats, air, sparkle). */
  high: string;
  /** Music energy (0..1) this palette suits. */
  energyRange: [number, number];
}

export const PALETTES: PaletteDef[] = [
  {
    name: 'midnight', // deep blues → violet → fuchsia. The calm default.
    bgA: '#0a0e20',
    bgB: '#181034',
    low: '#4338ca',
    mid: '#7c3aed',
    high: '#c026d3',
    energyRange: [0.0, 0.3]
  },
  {
    name: 'aurora', // teal → cyan → ice. Floating, textured moods.
    bgA: '#04131a',
    bgB: '#0a1f2e',
    low: '#0f766e',
    mid: '#0891b2',
    high: '#38bdf8',
    energyRange: [0.25, 0.55]
  },
  {
    name: 'orchid', // magenta family. Warm, melodic peaks.
    bgA: '#170a14',
    bgB: '#220b2e',
    low: '#86198f',
    mid: '#c026d3',
    high: '#f0abfc',
    energyRange: [0.45, 0.75]
  },
  {
    name: 'ember', // wine → orange → amber. Dense, energetic passages.
    bgA: '#160a0a',
    bgB: '#1f0e05',
    low: '#9f1239',
    mid: '#ea580c',
    high: '#f59e0b',
    energyRange: [0.6, 0.9]
  },
  {
    name: 'voltage', // electric blue → cyan → lime. Peak-time bangers.
    bgA: '#050f16',
    bgB: '#071c2a',
    low: '#1d4ed8',
    mid: '#06b6d4',
    high: '#a3e635',
    energyRange: [0.8, 1.0]
  }
];

/* ─────────────────────────────────────────────────────────────────────────────
 * ANALYSIS — how the whole track is understood BEFORE playback.
 * These run once per track on the decoded audio; they decide everything the
 * picture will do. Bigger frame sizes = finer frequency detail, more CPU.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface AnalysisBandConfig {
  /** Frequency range this band covers, in Hz. */
  rangeHz: [number, number];
  /** Normalization trim: raise if a band feels mute, lower if it saturates. */
  gain: number;
  /** Attack (seconds): how fast the smoothed curve rises when sound hits. */
  attack: number;
  /** Release (seconds): how slowly it decays — much slower, which makes the
   *  picture "flow" instead of flickering. */
  release: number;
  /**
   * Onset sensitivity: an onset is where the spectral flux exceeds this many
   * times its local average. 1.0 = trigger constantly (chaos), 2+ = only hard
   * hits. The most important knob for how "musical" the piece feels.
   */
  onsetThreshold: number;
  /** After an onset, this band is deaf for this long (kills double hits). */
  onsetRefractory: number;
}

export interface AnalysisConfig {
  /** FFT window in samples. 1024 at 22050 Hz ≈ 46 ms — plenty for band energy. */
  frameSize: number;
  /** Analysis sample rate: the audio is resampled to this. 22050 keeps it fast. */
  targetSampleRate: number;
  bands: {
    low: AnalysisBandConfig; // ~20–250 Hz : kicks, bass
    mid: AnalysisBandConfig; // ~250–2 kHz : chords, vocals, stabs
    high: AnalysisBandConfig; // ~2 kHz+     : hats, shakers, air
  };
  /** Seconds of local context the onset threshold adapts to (~0.3–0.5). */
  onsetLocalWindow: number;
  /** Trim for the global loudness envelope (it's already peak-normalized). */
  loudnessGain: number;
  /** Time constant of the slow "breathing" loudness envelope. */
  loudnessTau: number;
  beat: {
    /** Tempos the beat grid may lock to, in BPM. */
    bpmRange: [number, number];
    /**
     * Preferred tempo band after octave folding. If the raw estimate lands
     * above/below this band and doubling/halving the period still explains
     * the kick intervals, the folded tempo is used. [70, 175] keeps half-time
     * house (~65) and drum & bass (~174) intact while fixing doubled 90→180.
     */
    octaveFoldRange: [number, number];
  };
  sections: {
    /** Sections shorter than this (seconds) are not worth their own palette. */
    minSectionSeconds: number;
    /** Never more than this many sections in a track. */
    maxSections: number;
    /**
     * Sensitivity of section boundaries: a boundary needs a spectral-novelty
     * peak this many standard deviations above the track's average. Lower =
     * more, smaller sections; higher = fewer, bigger ones.
     */
    noveltySigma: number;
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * VISUAL — how the precomputed music becomes picture at playback time.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface BandCircleConfig {
  /** Smallest circle this band spawns (fraction of half screen height). */
  radiusMin: number;
  /** Largest circle (strongest onsets). Mid circles are big and soft by design. */
  radiusMax: number;
  /** Growth: how long the circle takes to reach full size (ease-out pop). */
  growthTime: number;
  /** Fade: time constant of the decay after growth. Bigger = longer trails. */
  fadeTime: number;
  /** Peak opacity (0..1). Additive blending, so keep modest to avoid white-out. */
  opacity: number;
  /** Falloff tightness: low = wide soft cloud, high = tighter glow. */
  falloff: number;
  /** Position spread (0..1): how far from center circles may drift. */
  spread: number;
  /** Minimum distance (screen units) circles keep from the screen edges. */
  edgeMargin: number;
}

export interface VisualConfig {
  /** Total circle pool = max circles ever on screen. When full, the oldest
   *  circle is recycled. 12 is plenty: more becomes noise. */
  poolSize: number;
  /** Render resolution cap as a multiple of CSS pixels (2 = retina-sharp;
   *  lower to 1.5/1 on weak devices; a 4K TV uses its panel 1:1). */
  maxPixelRatio: number;
  /** Mirror mode — a cheap "style" toggle. x mirrors left/right, y top/bottom. */
  mirror: { x: boolean; y: boolean };
  /** Global exposure. Tone-mapped, so it glows but never clips to pure white. */
  exposure: number;
  /** Final saturation (1 = untouched; slightly above 1 keeps bright overlaps
   *  colorful where they would otherwise wash toward white). */
  saturation: number;
  /** Dithering strength against banding in dark gradients (~1.5/255 ≈ 0.006). */
  dither: number;
  /** Circle brightness floor when its band is quiet (they "breathe" with it). */
  energyFloor: number;
  background: {
    /** Speed of the background gradient's wander. Tiny: drifts over minutes. */
    driftSpeed: number;
    /** Spatial scale of the background gradient (bigger = broader washes). */
    scale: number;
    /** How strongly the bass lifts the background glow. Never zero: the
     *  background is what keeps the screen alive between beats. */
    breathIntensity: number;
  };
  beatPulse: {
    /** Brightness bump on each beat, applied to all living circles
     *  (0.10–0.15 reads as "locked to the kick"). */
    strength: number;
    /** Decay time constant, seconds. Short = tight snap, long = washier. */
    tau: number;
  };
  /** Low-band onsets give the background a soft bloom (distinct from the kick pulse). */
  lowFlash: {
    strength: number;
    tau: number;
  };
  /** Seconds of crossfade between the palettes of consecutive sections. */
  sectionCrossfade: number;
  /** Slow hue wander of whatever palette is active. Subtle (5–12°) is best. */
  paletteDrift: {
    enabled: boolean;
    amplitudeDeg: number;
    periodSeconds: number;
  };
  circles: {
    /** Big soft clouds on mid-band onsets — the main events. */
    mid: BandCircleConfig;
    /** Small brief sparkles on high-band onsets — the glitter. */
    high: BandCircleConfig;
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * THE CONFIG — assembled with default values.
 *
 * Analysis defaults were tuned by ear (against the extracted onsets, beat
 * grid and sections of full YouTube tracks) on: melodic techno / deep house
 * (~120–126 BPM), lo-fi hip-hop (70–90 BPM), ambient classical, and melodic
 * drum & bass (~174 BPM). See README for how to re-tune for your music.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface Config {
  palettes: PaletteDef[];
  analysis: AnalysisConfig;
  visual: VisualConfig;
}

export const CONFIG: Config = {
  palettes: PALETTES,

  analysis: {
    frameSize: 1024,
    targetSampleRate: 22050,
    bands: {
      low: {
        rangeHz: [20, 250],
        gain: 1.0,
        attack: 0.08,
        release: 0.55,
        onsetThreshold: 1.5,
        onsetRefractory: 0.12
      },
      mid: {
        rangeHz: [250, 2000],
        gain: 1.0,
        attack: 0.06,
        release: 0.45,
        onsetThreshold: 1.45,
        onsetRefractory: 0.11
      },
      high: {
        rangeHz: [2000, 8000],
        gain: 1.2,
        attack: 0.05,
        release: 0.35,
        onsetThreshold: 1.4,
        onsetRefractory: 0.09
      }
    },
    onsetLocalWindow: 0.35,
    loudnessGain: 1.0,
    loudnessTau: 1.5,
    beat: {
      bpmRange: [60, 190],
      octaveFoldRange: [70, 175]
    },
    sections: {
      minSectionSeconds: 15,
      maxSections: 6,
      noveltySigma: 0.7
    }
  },

  visual: {
    poolSize: 12,
    maxPixelRatio: 2,
    mirror: { x: false, y: false },
    exposure: 1.15,
    saturation: 1.05,
    dither: 0.006,
    energyFloor: 0.65,
    background: {
      driftSpeed: 0.05,
      scale: 0.85,
      breathIntensity: 0.75
    },
    beatPulse: {
      strength: 0.12,
      tau: 0.16
    },
    lowFlash: {
      strength: 0.35,
      tau: 0.7
    },
    sectionCrossfade: 3.5,
    paletteDrift: {
      enabled: true,
      amplitudeDeg: 9,
      periodSeconds: 240
    },
    circles: {
      mid: {
        radiusMin: 0.15,
        radiusMax: 0.45,
        growthTime: 0.16,
        fadeTime: 2.6,
        opacity: 0.34,
        falloff: 1.7,
        spread: 0.62,
        edgeMargin: 0.12
      },
      high: {
        radiusMin: 0.035,
        radiusMax: 0.1,
        growthTime: 0.07,
        fadeTime: 0.55,
        opacity: 0.3,
        falloff: 3.5,
        spread: 0.85,
        edgeMargin: 0.06
      }
    }
  }
};
