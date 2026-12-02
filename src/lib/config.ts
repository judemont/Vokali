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
}

/* ─────────────────────────────────────────────────────────────────────────────
 * LYRICS
 * ───────────────────────────────────────────────────────────────────────────── */

export interface LyricsConfig {
  chorusMinRepeats: number;
  chorusMinLength: number;
  /**
   * Timing mot par mot fourni par LRCLIB (champ `lyricsfile` : un YAML avec
   * un start_ms par mot). Instantané, zéro calcul, et souvent plus fidèle
   * qu'une transcription sur de la musique. Les titres sans word-sync
   * retombent sur la grille de beats (motion.ts).
   */
  wordSync: {
    /** false = on ignore le word-sync et on synchronise seulement par ligne. */
    enabled: boolean;
  };
  motion: LyricsMotionConfig;
}

export interface LyricsMotionConfig {
  enabled: boolean;
  /**
   * Décalage global des paroles, en secondes.
   * Négatif = les paroles arrivent EN AVANCE sur la musique
   * (utile si tu les sens arriver trop tard) ; positif = en retard.
   * Les LRC de LRCLIB sont souvent calées ~0,1–0,2 s tard.
   */
  syncOffset: number;
  beatStrengthFloor: number;
  snapTolerance: number;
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
    /** Durée pendant laquelle le flash reste à son maximum (s). */
    holdSeconds: number;
    decay: number;
    /** Amplitude maximale du décalage d'un mot flash, en vh. */
    offset: number;
    /** Part de `offset` utilisée horizontalement (0 = vertical pur). */
    offsetX: number;
    /** Position de repos d'un mot flash, en part de `offset` (0 = centré). */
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

export interface Config {
  palettes: PaletteDef[];
  analysis: AnalysisConfig;
  visual: VisualConfig;
  lyrics: LyricsConfig;
  playback: PlaybackConfig;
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
    }
  },

  lyrics: {
    chorusMinRepeats: 2,
    chorusMinLength: 12,
    wordSync: {
      /* Timing mot par mot servi par LRCLIB quand le titre l'a (instantané). */
      enabled: true
    },
    motion: {
      enabled: true,
      syncOffset: -0.3,
      beatStrengthFloor: 0.18,
      snapTolerance: 0.09,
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
         * Un mot sur `everyN` (et tout mot dont l'appui dépasse `minStrength`)
         * part en flash : il grossit, s'entoure d'un halo blanc et se décale.
         *
         * Le décalage ne retombe pas à zéro pendant que le mot est affiché :
         * `restOffset` (0..1) le laisse à une position propre au mot, donc
         * chaque flash occupe une place légèrement différente de l'écran.
         * 0 = le mot revient pile au centre, 1 = il reste à fond de `offset`.
         * En mode refrain lent (slam, un mot à la fois) c'est ce qui fait
         * « tomber » les mots à des endroits différents. En mode ligne
         * entière (punch) seul le burst est décalé, la ligne reste alignée.
         */
        minStrength: 0.5,
        everyN: 3,
        scale: 0.45,
        /* Temps pendant lequel le mot reste au maximum avant de retomber. */
        holdSeconds: 0.12,
        decay: 0.45,
        /* Amplitude du décalage en vh (1 vh = 1 % de la hauteur d'écran). */
        offset: 6.2,
        /* Les mots sont larges : on décale moins fort sur l'horizontale. */
        offsetX: 0.55,
        /* Position de repos du mot flash (voir le commentaire ci-dessus). */
        restOffset: 0.45,
        glow: 0.65,
        offsetInPunch: true
      }
    }
  },

  playback: {
    loop: false,
    endFadeSeconds: 1.2
  }
};
