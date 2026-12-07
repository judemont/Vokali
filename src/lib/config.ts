/**
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 *  VOKALI — CONFIGURATION (v2)
 *
 *  Value-only retune of v1: same keys, same comments, new numbers.
 *  A drop-in replacement for the original file.
 *
 *  Units:
 *    • Times in SECONDS, sizes in fractions of HALF THE SCREEN HEIGHT.
 *    • Energies/brightness 0..1 unless stated otherwise.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 */

/* ─────────────────────────────────────────────────────────────────────────────
 * PALETTES — unchanged. The energy ranges tile 0..1 with overlaps, so every
 * section finds a home. Retune colors by taste, not by algorithm.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface PaletteDef {
  name: string;
  bgA: string;
  bgB: string;
  low: string;
  mid: string;
  high: string;
  energyRange: [number, number];
}

export const PALETTES: PaletteDef[] = [
  {
    name: 'midnight',
    bgA: '#0a0e20',
    bgB: '#181034',
    low: '#4338ca',
    mid: '#7c3aed',
    high: '#c026d3',
    energyRange: [0.0, 0.3]
  },
  {
    name: 'aurora',
    bgA: '#04131a',
    bgB: '#0a1f2e',
    low: '#0f766e',
    mid: '#0891b2',
    high: '#38bdf8',
    energyRange: [0.25, 0.55]
  },
  {
    name: 'orchid',
    bgA: '#170a14',
    bgB: '#220b2e',
    low: '#86198f',
    mid: '#c026d3',
    high: '#f0abfc',
    energyRange: [0.45, 0.75]
  },
  {
    name: 'ember',
    bgA: '#160a0a',
    bgB: '#1f0e05',
    low: '#9f1239',
    mid: '#ea580c',
    high: '#f59e0b',
    energyRange: [0.6, 0.9]
  },
  {
    name: 'voltage',
    bgA: '#050f16',
    bgB: '#071c2a',
    low: '#1d4ed8',
    mid: '#06b6d4',
    high: '#a3e635',
    energyRange: [0.8, 1.0]
  }
];

/* ─────────────────────────────────────────────────────────────────────────────
 * ANALYSIS
 * ───────────────────────────────────────────────────────────────────────────── */

export interface AnalysisBandConfig {
  rangeHz: [number, number];
  gain: number;
  attack: number;
  release: number;
  onsetThreshold: number;
  onsetRefractory: number;
}

export interface AnalysisConfig {
  frameSize: number;
  targetSampleRate: number;
  bands: {
    low: AnalysisBandConfig;
    mid: AnalysisBandConfig;
    high: AnalysisBandConfig;
  };
  onsetLocalWindow: number;
  loudnessGain: number;
  loudnessTau: number;
  beat: {
    bpmRange: [number, number];
    octaveFoldRange: [number, number];
  };
  sections: {
    minSectionSeconds: number;
    maxSections: number;
    noveltySigma: number;
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * VISUAL
 * ───────────────────────────────────────────────────────────────────────────── */

export interface BandCircleConfig {
  radiusMin: number;
  radiusMax: number;
  growthTime: number;
  fadeTime: number;
  opacity: number;
  falloff: number;
  spread: number;
  edgeMargin: number;
}

export interface VisualConfig {
  poolSize: number;
  maxPixelRatio: number;
  mirror: { x: boolean; y: boolean };
  exposure: number;
  saturation: number;
  dither: number;
  energyFloor: number;
  background: {
    driftSpeed: number;
    scale: number;
    breathIntensity: number;
  };
  beatPulse: {
    strength: number;
    tau: number;
  };
  lowFlash: {
    strength: number;
    tau: number;
  };
  sectionCrossfade: number;
  paletteDrift: {
    enabled: boolean;
    amplitudeDeg: number;
    periodSeconds: number;
  };
  circles: {
    mid: BandCircleConfig;
    high: BandCircleConfig;
  };
  /**
   * Extra visual effects, all driven by the same audio curves. Each one is a
   * number/amplitude (0 = off) or a small block — nothing here needs a new
   * analysis pass, they all read the bands the renderer already receives.
   */
  effects: EffectsConfig;
}

export interface EffectsConfig {
  /** Comet tail behind each circle, 0 = round circles. */
  trail: number;
  /** Bass-driven warp of the whole frame (UV distortion), 0 = off. */
  wobble: number;
  /** Fold the scene into N sectors while the music is energetic enough. */
  kaleidoscope: { enabled: boolean; folds: number; minEnergy: number };
  /** Beat-synced zoom of the entire frame around the center. */
  camera: { strength: number; tau: number };
  /** Expanding ring of light on every chorus line. */
  shockwave: { durationSeconds: number; width: number; strength: number };
  /** Extra background waves whose phase follows the bass, 0 = off. */
  bassWaves: number;
  /** Radial particle burst on strong low onsets (the kick). */
  burst: {
    /** Only onsets at least that strong burst (0..1). */
    minStrength: number;
    /** Outward speed of the particles, in half-screen heights per second. */
    speed: number;
    /** Dots per burst (compile-time: change it, then rebuild). */
    particles: number;
    lifeSeconds: number;
    opacity: number;
  };
  /** Confetti rain on every chorus line. */
  confetti: {
    /** Fall speed, in half-screen heights per second. */
    fallSpeed: number;
    /** Dots per chorus line (compile-time: change it, then rebuild). */
    count: number;
    lifeSeconds: number;
    opacity: number;
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * LYRICS
 * ───────────────────────────────────────────────────────────────────────────── */

export interface LyricsConfig {
  chorusMinRepeats: number;
  chorusMinLength: number;
  /**
   * Word-by-word timing provided by LRCLIB (field `lyricsfile`: a YAML with
   * one start_ms per word). Instantaneous, zero computation, and often more
   * accurate than transcribing over music. Tracks without word-sync
   * fall back to the beat grid (motion.ts).
   */
  wordSync: {
    /** false = word-sync is ignored and we sync by line only. */
    enabled: boolean;
  };
  motion: LyricsMotionConfig;
}

export interface LyricsMotionConfig {
  enabled: boolean;
  /**
   * Global lyrics offset, in seconds.
   * Negative = the lyrics arrive EARLY against the music
   * (useful if you feel they arrive too late); positive = late.
   * LRCLIB's LRC files are often timed ~0.1–0.2 s late.
   */
  syncOffset: number;
  beatStrengthFloor: number;
  snapTolerance: number;
  /**
   * How long a line stays on screen after its LAST SUNG WORD when the
   * word-by-word timing is known (word-sync). This is what makes a long
   * instrumental break clear the screen instead of freezing the text.
   */
  lineHoldSeconds: number;
  /**
   * Without word-by-word timing, a line never stays longer than this many
   * seconds — a verse sung slowly is rare, a 20 s instrumental bridge is not.
   */
  maxLineSeconds: number;
  /** 1 = quarter notes, 2 = eighth notes, 4 = sixteenths. */
  subdivision: number;
  minCueGap: number;
  flow: {
    pop: number;
    decay: number;
    ghost: number;
  };
  punch: {
    minBpm: number;
    minEnergy: number;
    pop: number;
    decay: number;
    ghost: number;
  };
  slam: {
    chorusMinSpan: number;
    maxScale: number;
    pop: number;
    decay: number;
  };
  wordBloom: number;
  flash: {
    minStrength: number;
    everyN: number;
    scale: number;
    /** Duration for which the flash stays at its maximum (s). */
    holdSeconds: number;
    decay: number;
    /** Maximum amplitude of a flash word's offset, in vh. */
    offset: number;
    /** Share of `offset` used horizontally (0 = purely vertical). */
    offsetX: number;
    /** Rest position of a flash word, as a share of `offset` (0 = centered). */
    restOffset: number;
    glow: number;
    offsetInPunch: boolean;
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * PLAYBACK — what happens when the track reaches its end.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface PlaybackConfig {
  loop: boolean;
  endFadeSeconds: number;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * QUEUE — a playlist played one track after another.
 * ───────────────────────────────────────────────────────────────────────────── */

export interface QueueConfig {
  /**
   * Prepare the next track while the current one plays (download, decode,
   * analysis, lyrics): that is what leaves no silence between two tracks.
   * Turn it off on a very slow machine, at the cost of a pause between tracks.
   */
  prefetchNext: boolean;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * EXPORT — the "download" button: the karaoke rendered off-screen into an
 * MP4 (frames painted by the app, audio muxed from the local file).
 * ───────────────────────────────────────────────────────────────────────────── */

export interface ExportConfig {
  /** Frame size of the exported video. */
  width: number;
  height: number;
  /** Frames per second. 30 is plenty for slow-moving generative art. */
  fps: number;
  /** JPEG quality of the frames sent to the encoder (0..1). */
  quality: number;
}

export interface Config {
  palettes: PaletteDef[];
  analysis: AnalysisConfig;
  visual: VisualConfig;
  lyrics: LyricsConfig;
  playback: PlaybackConfig;
  queue: QueueConfig;
  export: ExportConfig;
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
        onsetRefractory: 0.10
      },
      mid: {
        rangeHz: [250, 2000],
        gain: 1.0,
        attack: 0.06,
        release: 0.45,
        onsetThreshold: 1.55,
        onsetRefractory: 0.11
      },
      high: {
        rangeHz: [2000, 8000],
        gain: 1.2,
        attack: 0.05,
        release: 0.35,
        onsetThreshold: 1.6,
        onsetRefractory: 0.09
      }
    },
    onsetLocalWindow: 0.4,
    loudnessGain: 1.0,
    loudnessTau: 1.5,
    beat: {
      bpmRange: [60, 190],
      octaveFoldRange: [65, 178]
    },
    sections: {
      minSectionSeconds: 15,
      maxSections: 7,
      noveltySigma: 0.7
    }
  },

  visual: {
    poolSize: 18,
    maxPixelRatio: 2,
    mirror: { x: false, y: false },
    exposure: 1.15,
    saturation: 1.1,
    dither: 0.006,
    energyFloor: 0.55,
    background: {
      driftSpeed: 0.05,
      scale: 0.85,
      breathIntensity: 0.8
    },
    beatPulse: {
      strength: 0.13,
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
        fadeTime: 3.1,
        opacity: 0.3,
        falloff: 1.7,
        spread: 0.62,
        edgeMargin: 0.12
      },
      high: {
        radiusMin: 0.04,
        radiusMax: 0.1,
        growthTime: 0.07,
        fadeTime: 0.7,
        opacity: 0.3,
        falloff: 3.5,
        spread: 0.85,
        edgeMargin: 0.06
      }
    },
    effects: {
      trail: 0.35,
      wobble: 0.008,
      kaleidoscope: { enabled: true, folds: 8, minEnergy: 0.72 },
      camera: { strength: 0.035, tau: 0.22 },
      shockwave: { durationSeconds: 1.4, width: 22, strength: 0.42 },
      bassWaves: 0.35,
      burst: {
        minStrength: 0.55,
        speed: 2.4,
        particles: 12,
        lifeSeconds: 1.1,
        opacity: 0.45
      },
      confetti: {
        fallSpeed: 0.45,
        count: 26,
        lifeSeconds: 2.4,
        opacity: 0.5
      }
    }
  },
  lyrics: {
    chorusMinRepeats: 2,
    chorusMinLength: 12,
    wordSync: {
      /* Word-by-word timing served by LRCLIB when the track has it (instantaneous). */
      enabled: true
    },
    motion: {
      enabled: true,
      syncOffset: 0,
      beatStrengthFloor: 0.18,
      snapTolerance: 0.09,
      lineHoldSeconds: 1.6,
      maxLineSeconds: 7,
      subdivision: 2,
      minCueGap: 0.14,
      flow: {
        pop: 0.09,
        decay: 0.2,
        ghost: 0.3
      },
      punch: {
        minBpm: 100,
        minEnergy: 0.5,
        pop: 0.26,
        decay: 0.17,
        ghost: 0.12
      },
      slam: {
        chorusMinSpan: 2.2,
        maxScale: 2.4,
        pop: 0.5,
        decay: 0.22
      },
      wordBloom: 0.45,
      flash: {
        /*
         * One word in `everyN` (and any word whose accent exceeds `minStrength`)
         * goes into flash: it grows, wraps itself in a white halo and shifts.
         *
         * The offset does not fall back to zero while the word is displayed:
         * `restOffset` (0..1) leaves it at a position specific to the word, so
         * each flash occupies a slightly different spot on screen.
         * 0 = the word returns exactly to the center, 1 = it stays at full `offset`.
         * In slow-chorus mode (slam, one word at a time) this is what makes
         * the words "drop" in different places. In full-line
         * mode (punch) only the burst is offset, the line stays aligned.
         */
        minStrength: 0.5,
        everyN: 3,
        scale: 0.45,
        /* Time during which the word stays at maximum before falling back. */
        holdSeconds: 0.12,
        decay: 0.45,
        /* Amplitude of the offset in vh (1 vh = 1 % of the screen height). */
        offset: 6.2,
        /* Words are wide: we shift less strongly on the horizontal. */
        offsetX: 0.55,
        /* Rest position of the flash word (see the comment above). */
        restOffset: 0.45,
        glow: 0.65,
        offsetInPunch: true
      }
    }
  },

  playback: {
    loop: false,
    endFadeSeconds: 1.2
  },

  queue: {
    prefetchNext: true
  },

  export: {
    /*
     * 720p is the default on purpose: the JPEG encode of each frame
     * dominates the export time, and it scales with the pixel count
     * (1080p is 2.25x slower for a gain you only see on a big TV).
     * Raise it to 1920x1080 here for maximum quality.
     */
    width: 1280,
    height: 720,
    /* 24 fps: the art moves slowly, the flashes still land, 20% less work. */
    fps: 24,
    quality: 0.85
  }
};
