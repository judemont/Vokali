/**
 * OFFLINE FULL-TRACK ANALYSIS
 *
 * The whole point of the "YouTube" redesign: unlike a live microphone, we have
 * the ENTIRE track before a single pixel is drawn. So instead of guessing in
 * real time, we precompute an exact, deterministic picture of the music:
 *
 *   • per-frame band energies (low / mid / high) and loudness,
 *     normalized per track and pre-smoothed (attack/release) once and for all;
 *   • onset events per band with strengths (spectral flux vs local mean);
 *   • a beat grid: tempo + phase found by a comb filter over the onset
 *     envelope, then snapped to actual kick energy — every beat lands exactly
 *     on the music, for the whole track;
 *   • sections (intro / drop / break / …) via a spectral-novelty curve, each
 *     section assigned a color palette by its energy — this is where the
 *     multiple palettes come from, decided by the structure of the track.
 *
 * Everything is deterministic: the same track always produces the same visual.
 * Cost is bounded: one FFT (1024) per ~23 ms of audio, chunked with progress
 * callbacks so the UI can show a progress bar while never freezing.
 */

import type { AnalysisConfig } from './config';

/* ── result types ─────────────────────────────────────────────────────────── */

export interface OnsetEvent {
  /** Seconds into the track. */
  time: number;
  /** 0..1, used to size the visual reaction. */
  strength: number;
}

export interface BeatEvent {
  time: number;
  strength: number;
}

export interface SectionInfo {
  start: number;
  end: number;
  /** 0..1 mean loudness inside the section (relative to the track's peak). */
  energy: number;
  /** Index into the configured palettes. */
  paletteIndex: number;
}

export interface TrackAnalysis {
  duration: number;
  sampleRate: number;
  /** Seconds between analysis frames. */
  hopTime: number;
  /** Per-frame band energies, 0..1, already attack/release smoothed. */
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
  /** Per-frame loudness envelope, 0..1. */
  loudness: Float32Array;
  onsets: { low: OnsetEvent[]; mid: OnsetEvent[]; high: OnsetEvent[] };
  beats: BeatEvent[];
  /** Estimated tempo, beats per minute (0 if no stable tempo was found). */
  bpm: number;
  sections: SectionInfo[];
}

/* ── FFT: iterative radix-2, allocation-free after construction ────────────── */

class FFT {
  private readonly size: number;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;
  private readonly rev: Uint32Array;
  /** Working buffers, reused across frames. */
  readonly re: Float32Array;
  readonly im: Float32Array;
  readonly mag: Float32Array;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0) {throw new Error('FFT size must be a power of two');}
    this.size = size;
    this.cos = new Float32Array(size / 2);
    this.sin = new Float32Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / size);
      this.sin[i] = Math.sin((-2 * Math.PI * i) / size);
    }
    this.rev = new Uint32Array(size);
    const bits = Math.log2(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) {r |= ((i >>> b) & 1) << (bits - 1 - b);}
      this.rev[i] = r;
    }
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
    this.mag = new Float32Array(size / 2);
  }

  /** Compute the magnitude spectrum of a windowed real signal (in `re`). */
  forward(): void {
    const { re, im, rev, cos, sin, size } = this;
    for (let i = 0; i < size; i++) {
      im[i] = 0;
    }
    // Bit-reversal permutation.
    for (let i = 0; i < size; i++) {
      const j = rev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
      }
    }
    // Butterflies.
    for (let len = 2; len <= size; len <<= 1) {
      const half = len >> 1;
      const step = size / len;
      for (let i = 0; i < size; i += len) {
        for (let j = 0; j < half; j++) {
          const wr = cos[j * step];
          const wi = sin[j * step];
          const a = i + j;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
    const half = size >> 1;
    for (let i = 0; i < half; i++) {
      this.mag[i] = Math.hypot(re[i], im[i]);
    }
  }
}

/* ── small numeric helpers ─────────────────────────────────────────────────── */

/** Percentile (0..1) of a Float32Array without mutating it. */
function percentile(values: Float32Array, p: number): number {
  const copy = Float32Array.from(values);
  copy.sort();
  const idx = Math.min(copy.length - 1, Math.max(0, Math.round(p * (copy.length - 1))));
  return copy[idx] ?? 0;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * Offline asymmetric smoothing: fast attack, slow release, applied once over a
 * whole curve. `attack`/`release` are in seconds.
 */
function smoothAsymmetric(
  curve: Float32Array,
  hopTime: number,
  attack: number,
  release: number
): void {
  const a = 1 - Math.exp(-hopTime / Math.max(attack, 1e-4));
  const r = 1 - Math.exp(-hopTime / Math.max(release, 1e-4));
  let prev = curve.at(0) ?? 0;
  for (let i = 1; i < curve.length; i++) {
    const target = curve[i];
    const alpha = target > prev ? a : r;
    prev += (target - prev) * alpha;
    curve[i] = prev;
  }
}

/* ── main entry ────────────────────────────────────────────────────────────── */

type ProgressFn = (fraction: number) => void;

export async function analyzeTrack(
  pcm: Float32Array,
  sampleRate: number,
  cfg: AnalysisConfig,
  onProgress?: ProgressFn
): Promise<TrackAnalysis> {
  const N = cfg.frameSize;
  const HOP = N >> 1;
  const hopTime = HOP / sampleRate;
  const frameCount = Math.max(1, Math.floor((pcm.length - N) / HOP) + 1);
  const duration = pcm.length / sampleRate;

  // ── 1. One pass: spectra → band energies, flux, loudness ──────────────────
  const fft = new FFT(N);
  const window = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)); // Hann
  }
  const bins = N >> 1;
  const binHz = sampleRate / N;
  const bandRange = (hz: readonly [number, number]): [number, number] => [
    Math.max(1, Math.floor(hz[0] / binHz)),
    Math.min(bins, Math.ceil(hz[1] / binHz))
  ];
  const [lowA, lowB] = bandRange(cfg.bands.low.rangeHz);
  const [midA, midB] = bandRange(cfg.bands.mid.rangeHz);
  const [highA, highB] = bandRange(cfg.bands.high.rangeHz);

  const lowRaw = new Float32Array(frameCount);
  const midRaw = new Float32Array(frameCount);
  const highRaw = new Float32Array(frameCount);
  const loudRaw = new Float32Array(frameCount);
  // Spectral flux per band (sum of positive magnitude deltas inside the band).
  const lowFlux = new Float32Array(frameCount);
  const midFlux = new Float32Array(frameCount);
  const highFlux = new Float32Array(frameCount);
  const prevMag = new Float32Array(bins);

  for (let f = 0; f < frameCount; f++) {
    const start = f * HOP;
    let rms = 0;
    for (let i = 0; i < N; i++) {
      const s = pcm[start + i] ?? 0;
      rms += s * s;
      fft.re[i] = s * window[i];
    }
    loudRaw[f] = Math.sqrt(rms / N);
    fft.forward();

    const { mag } = fft;
    let lowSum = 0;
    let midSum = 0;
    let highSum = 0;
    let lowD = 0;
    let midD = 0;
    let highD = 0;
    for (let k = lowA; k < lowB; k++) {
      const m = mag[k];
      lowSum += m * m;
      const d = m - prevMag[k];
      if (d > 0) {lowD += d;}
    }
    for (let k = midA; k < midB; k++) {
      const m = mag[k];
      midSum += m * m;
      const d = m - prevMag[k];
      if (d > 0) {midD += d;}
    }
    for (let k = highA; k < highB; k++) {
      const m = mag[k];
      highSum += m * m;
      const d = m - prevMag[k];
      if (d > 0) {highD += d;}
    }
    lowRaw[f] = Math.sqrt(lowSum / Math.max(1, lowB - lowA));
    midRaw[f] = Math.sqrt(midSum / Math.max(1, midB - midA));
    highRaw[f] = Math.sqrt(highSum / Math.max(1, highB - highA));
    lowFlux[f] = lowD;
    midFlux[f] = midD;
    highFlux[f] = highD;
    prevMag.set(mag);

    // Keep the UI alive & report progress on the expensive pass.
    if ((f & 511) === 0) {
      onProgress?.(clamp01(f / frameCount) * 0.6);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  // ── 2. Normalize per track, then pre-smooth (attack/release) ─────────────
  const normalize = (curve: Float32Array, gain: number): void => {
    const p95 = percentile(curve, 0.95) * gain;
    const scale = p95 > 1e-9 ? 1 / p95 : 0;
    for (let i = 0; i < curve.length; i++) {curve[i] = clamp01(curve[i] * scale);}
  };
  normalize(lowRaw, cfg.bands.low.gain);
  normalize(midRaw, cfg.bands.mid.gain);
  normalize(highRaw, cfg.bands.high.gain);
  normalize(loudRaw, cfg.loudnessGain);
  smoothAsymmetric(lowRaw, hopTime, cfg.bands.low.attack, cfg.bands.low.release);
  smoothAsymmetric(midRaw, hopTime, cfg.bands.mid.attack, cfg.bands.mid.release);
  smoothAsymmetric(highRaw, hopTime, cfg.bands.high.attack, cfg.bands.high.release);
  smoothAsymmetric(loudRaw, hopTime, cfg.loudnessTau, cfg.loudnessTau);

  onProgress?.(0.7);

  // ── 3. Onsets per band: flux vs rolling local mean + refractory ───────────
  const fluxP95 = (flux: Float32Array): number => percentile(flux, 0.95);
  const localMean = (flux: Float32Array, i: number, radius: number): number => {
    const a = Math.max(0, i - radius);
    const b = Math.min(flux.length - 1, i + radius);
    let sum = 0;
    for (let k = a; k <= b; k++) {sum += flux[k];}
    return sum / Math.max(1, b - a + 1);
  };
  const detectOnsets = (
    flux: Float32Array,
    band: 'low' | 'mid' | 'high'
  ): OnsetEvent[] => {
    const bcfg = cfg.bands[band];
    const radius = Math.max(1, Math.round(cfg.onsetLocalWindow / hopTime));
    const refractory = Math.max(1, Math.round(bcfg.onsetRefractory / hopTime));
    const p95 = fluxP95(flux);
    const median = percentile(flux, 0.5);
    const floor = Math.max(p95 * 0.15, median * 1.4); // silence guard
    const events: OnsetEvent[] = [];
    let last = -Infinity;
    for (let i = 2; i < flux.length - 2; i++) {
      const v = flux[i];
      if (v < floor) {continue;}
      if (v < localMean(flux, i, radius) * bcfg.onsetThreshold) {continue;}
      // Must be the local peak: sharp, not a plateau.
      if (v < flux[i - 1] || v < flux[i - 2] || v < flux[i + 1] || v < flux[i + 2]) {continue;}
      if (i - last < refractory) {continue;}
      last = i;
      events.push({ time: i * hopTime, strength: clamp01(v / (p95 || 1)) });
    }
    return events;
  };
  const onsets = {
    low: detectOnsets(lowFlux, 'low'),
    mid: detectOnsets(midFlux, 'mid'),
    high: detectOnsets(highFlux, 'high')
  };

  onProgress?.(0.8);

  // ── 4. Beat grid from the detected kick onsets ──────────────────────────
  // Tempo: normalized autocorrelation of the onset envelope (fine time grid,
  // no integer-lag drift). Among the ACF peaks we prefer the one whose BPM
  // falls inside the "fold" range — that resolves the classic octave errors
  // (90 BPM heard as 180) while leaving 174 BPM drum & bass alone.
  const env = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    env[i] = lowFlux[i] + 0.5 * midFlux[i];
  }
  let envMean = 0;
  for (let i = 0; i < frameCount; i++) {envMean += env[i];}
  envMean /= Math.max(1, frameCount);
  for (let i = 0; i < frameCount; i++) {env[i] -= envMean;}

  const tempo = estimateTempo(env, hopTime, cfg.beat.bpmRange, cfg.beat.octaveFoldRange);
  const beats: BeatEvent[] = [];
  let bpm = 0;
  if (tempo) {
    // Snap the grid to real kick onsets, then least-squares refine the
    // period/phase against the matched onsets: a 0.5% tempo error would
    // otherwise drift the grid off the kicks by >1 s over a track.
    let period = tempo.period;
    let phase = tempo.phase;
    for (let iter = 0; iter < 3; iter++) {
      const matched = matchGrid(onsets.low, period, phase, duration);
      if (matched.length < 4) {break;}
      const fit = fitLine(matched);
      if (!fit) {break;}
      period = fit.slope;
      phase = fit.intercept;
    }
    bpm = 60 / period;

    const strengthFloor = percentile(
      Float32Array.from(onsets.low.map((o) => o.strength)),
      0.4
    );
    for (const m of matchGrid(onsets.low, period, phase, duration)) {
      // Only real hits pulse the picture — weak grid artifacts are dropped.
      if (m.onset.strength >= strengthFloor) {
        beats.push({ time: m.onset.time, strength: m.onset.strength });
      }
    }
  }
  // No tempo found (drone / ambient): the kick onsets themselves are the beat.
  if (bpm === 0) {
    for (const o of onsets.low) {beats.push({ time: o.time, strength: o.strength });}
  }

  onProgress?.(0.9);

  // ── 5. Sections: spectral novelty over 1-second feature windows ───────────
  const sections = detectSections(cfg, loudRaw, lowRaw, midRaw, highRaw, hopTime, duration);

  onProgress?.(1);

  return {
    duration,
    sampleRate,
    hopTime,
    low: lowRaw,
    mid: midRaw,
    high: highRaw,
    loudness: loudRaw,
    onsets,
    beats,
    bpm,
    sections
  };
}

/* ── beat grid helpers ──────────────────────────────────────────────────────── */

const GRID_SNAP = 0.08; // ±80 ms window around a grid tick

/** Match each grid tick (phase + k·period) to the strongest onset within ±GRID_SNAP. */
function matchGrid(
  onsets: OnsetEvent[],
  period: number,
  phase: number,
  duration: number
): { k: number; onset: OnsetEvent }[] {
  const matched: { k: number; onset: OnsetEvent }[] = [];
  let k = Math.max(0, Math.floor((onsets[0]?.time ?? 0 - GRID_SNAP - phase) / period) - 1);
  for (; ; k++) {
    const t = phase + k * period;
    if (t > duration + GRID_SNAP) {break;}
    let best: OnsetEvent | null = null;
    for (const o of onsets) {
      if (o.time < t - GRID_SNAP) {continue;}
      if (o.time > t + GRID_SNAP) {break;}
      if (!best || o.strength > best.strength) {best = o;}
    }
    if (best) {matched.push({ k, onset: best });}
  }
  return matched;
}

/** Least-squares fit onsetTime ≈ intercept + slope·k over matched pairs. */
function fitLine(
  matched: readonly { k: number; onset: OnsetEvent }[]
): { intercept: number; slope: number } | null {
  const n = matched.length;
  if (n < 4) {return null;}
  let sk = 0;
  let st = 0;
  let skt = 0;
  let skk = 0;
  for (const m of matched) {
    sk += m.k;
    st += m.onset.time;
    skt += m.k * m.onset.time;
    skk += m.k * m.k;
  }
  const denom = n * skk - sk * sk;
  if (Math.abs(denom) < 1e-9) {return null;}
  const slope = (n * skt - sk * st) / denom;
  const intercept = (st - slope * sk) / n;
  if (!(slope > 0.1 && slope < 5)) {return null;} // sanity: period in 0.1..5 s
  return { intercept, slope };
}

/* ── tempo estimation from the onset envelope (autocorrelation) ────────────── */

/**
 * Estimate beat period + phase from the onset envelope.
 *
 * Normalized autocorrelation over lag = 60/BPM in frames gives a tempogram;
 * among its local maxima we prefer the lag whose BPM lies inside `foldRange`
 * (resolves octave errors: 90 BPM is not 180), then take the strongest peak.
 * Phase comes from a comb at the chosen period (only an offset — each grid
 * tick is later snapped to a real detected kick, so slow drift is harmless).
 *
 * Returns null when the envelope is too flat (ambient / drone).
 */
function estimateTempo(
  env: Float32Array,
  hopTime: number,
  bpmRange: readonly [number, number],
  foldRange: readonly [number, number]
): { period: number; phase: number } | null {
  const n = env.length;
  if (n < 200) {return null;}

  let energy = 0;
  for (let i = 0; i < n; i++) {energy += env[i] * env[i];}
  if (energy < 1e-9) {return null;}

  const minLag = Math.max(2, Math.round(60 / bpmRange[1] / hopTime));
  const maxLag = Math.min(n - 1, Math.round(60 / bpmRange[0] / hopTime));
  if (maxLag <= minLag + 2) {return null;}

  // Normalized autocorrelation per lag.
  const acf = new Float32Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i + lag < n; i++) {
      dot += env[i] * env[i + lag];
      e1 += env[i] * env[i];
      e2 += env[i + lag] * env[i + lag];
    }
    acf[lag] = dot / Math.sqrt(e1 * e2 + 1e-12);
  }

  // Local maxima of the ACF are tempo candidates.
  const peaks: { lag: number; score: number }[] = [];
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (acf[lag] >= acf[lag - 1] && acf[lag] >= acf[lag + 1] && acf[lag] > 0.05) {
      peaks.push({ lag, score: acf[lag] });
    }
  }
  if (peaks.length === 0) {return null;}
  const bpmOf = (lag: number): number => 60 / (lag * hopTime);
  const inFold = peaks.filter((p) => {
    const b = bpmOf(p.lag);
    return b >= foldRange[0] && b <= foldRange[1];
  });
  const pool = inFold.length > 0 ? inFold : peaks;
  pool.sort((a, b) => b.score - a.score);
  const lag = pool[0].lag;
  const period = lag * hopTime;

  // Phase: best comb offset at this lag.
  let phase = 0;
  let bestSum = -Infinity;
  for (let ph = 0; ph < lag; ph++) {
    let sum = 0;
    for (let i = ph; i < n; i += lag) {sum += env[i];}
    if (sum > bestSum) {
      bestSum = sum;
      phase = ph;
    }
  }
  return { period, phase: phase * hopTime };
}

/** Sample a per-frame curve (linear interpolation) at time t. */
export function sampleCurve(curve: Float32Array, hopTime: number, t: number): number {
  const fi = Math.min(curve.length - 1, Math.max(0, t / hopTime));
  const i0 = Math.floor(fi);
  const i1 = Math.min(i0 + 1, curve.length - 1);
  const frac = fi - i0;
  return (curve[i0] ?? 0) + ((curve[i1] ?? 0) - (curve[i0] ?? 0)) * frac;
}

/* ── section segmentation + palette assignment ────────────────────────────── */

function detectSections(
  cfg: AnalysisConfig,
  loud: Float32Array,
  low: Float32Array,
  mid: Float32Array,
  high: Float32Array,
  hopTime: number,
  duration: number
): SectionInfo[] {
  const perSec = Math.max(1, Math.round(1 / hopTime)); // frames per 1-second step
  const count = Math.max(1, Math.floor(loud.length / perSec));

  // Feature vector per second: loudness + band shares.
  const feat: Float32Array[] = [];
  for (let s = 0; s < count; s++) {
    const a = s * perSec;
    const b = Math.min(loud.length, a + perSec);
    let l = 0;
    let lo = 0;
    let mi = 0;
    let hi = 0;
    for (let i = a; i < b; i++) {
      l += loud[i];
      lo += low[i];
      mi += mid[i];
      hi += high[i];
    }
    const n = Math.max(1, b - a);
    l /= n;
    lo /= n;
    mi /= n;
    hi /= n;
    const total = lo + mi + hi + 1e-9;
    feat.push(new Float32Array([l, lo / total, mi / total, hi / total]));
  }

  // Novelty: 1 - cosine similarity between consecutive seconds, smoothed.
  const novelty = new Float32Array(count);
  for (let s = 1; s < count; s++) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let k = 0; k < 4; k++) {
      dot += feat[s][k] * feat[s - 1][k];
      na += feat[s][k] * feat[s][k];
      nb += feat[s - 1][k] * feat[s - 1][k];
    }
    novelty[s] = 1 - dot / Math.sqrt(na * nb + 1e-12);
  }
  const smooth = new Float32Array(count);
  for (let s = 0; s < count; s++) {
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, s - 1); k <= Math.min(count - 1, s + 1); k++) {
      sum += novelty[k];
      n++;
    }
    smooth[s] = sum / Math.max(1, n);
  }

  // Boundaries: novelty peaks above mean + k·σ, at least minSectionSeconds apart.
  let mean = 0;
  for (let s = 0; s < count; s++) {mean += smooth[s];}
  mean /= Math.max(1, count);
  let variance = 0;
  for (let s = 0; s < count; s++) {variance += (smooth[s] - mean) ** 2;}
  const std = Math.sqrt(variance / Math.max(1, count));

  const minGap = cfg.sections.minSectionSeconds;
  const candidates: { t: number; score: number }[] = [];
  for (let s = 1; s < count - 1; s++) {
    if (smooth[s] > mean + cfg.sections.noveltySigma * std && smooth[s] >= smooth[s - 1] && smooth[s] >= smooth[s + 1]) {
      candidates.push({ t: s, score: smooth[s] });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const chosen: number[] = [];
  for (const c of candidates) {
    if (chosen.every((t) => Math.abs(t - c.t) >= minGap) && c.t >= minGap && c.t <= count - 1 - minGap) {
      chosen.push(c.t);
    }
    if (chosen.length >= cfg.sections.maxSections - 1) {break;}
  }
  chosen.sort((a, b) => a - b);

  // Convert section-second index to seconds directly.
  const secToTime = (s: number): number => Math.min(duration, s * (duration / Math.max(1, count)));
  const times = [0, ...chosen.map(secToTime), duration];

  const sections: SectionInfo[] = [];
  for (let i = 0; i + 1 < times.length; i++) {
    const start = times[i];
    const end = times[i + 1];
    if (end - start < 1) {continue;}
    // Mean loudness of this section, relative to the track's 95th percentile.
    const p95 = percentile(loud, 0.95) || 1;
    const a = Math.floor(start / hopTime);
    const b = Math.min(loud.length - 1, Math.floor(end / hopTime));
    let sum = 0;
    for (let j = a; j <= b; j++) {sum += loud[j];}
    const energy = clamp01(sum / Math.max(1, b - a + 1) / p95);
    sections.push({ start, end, energy, paletteIndex: 0 });
  }
  if (sections.length === 0) {
    sections.push({ start: 0, end: duration, energy: 1, paletteIndex: 0 });
  }
  return sections;
}

/**
 * Assign a palette index to each section by its energy. Sections of similar
 * energy share a palette — but adjacent sections never repeat one if an
 * alternative exists, so the picture keeps moving.
 */
export function assignPalettes(
  sections: SectionInfo[],
  paletteEnergyRanges: readonly (readonly [number, number])[]
): void {
  let prevIdx = -1;
  for (const section of sections) {
    const matches: number[] = [];
    for (let p = 0; p < paletteEnergyRanges.length; p++) {
      const [lo, hi] = paletteEnergyRanges[p];
      if (section.energy >= lo && section.energy <= hi) {matches.push(p);}
    }
    if (matches.length === 0) {
      // No configured range fits: pick the closest by distance to its center.
      let best = 0;
      let bestDist = Infinity;
      for (let p = 0; p < paletteEnergyRanges.length; p++) {
        const [lo, hi] = paletteEnergyRanges[p];
        const dist = section.energy < lo ? lo - section.energy : section.energy > hi ? section.energy - hi : 0;
        if (dist < bestDist) {
          bestDist = dist;
          best = p;
        }
      }
      matches.push(best);
    }
    // Prefer a palette different from the previous section's.
    const pick = matches.find((m) => m !== prevIdx) ?? matches[0];
    section.paletteIndex = pick;
    prevIdx = pick;
  }
}
