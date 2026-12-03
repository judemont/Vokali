/**
 * MOTION — the staging of the lyrics.
 *
 * LRC only gives one timestamp PER LINE. For an evening to "react", you have
 * to know WHEN each word must land. We do not guess it: we place it
 * on the music, using the kick grid extracted by the offline
 * analysis (`analysis.beats`, detection on the low band).
 *
 * The result is computed once per track, before playback: a
 * list of "cues" per line (one instant per word), plus the line style.
 *
 * Three styles, chosen automatically:
 *
 *   • `flow`  — the classic: the whole line fits on one row, the words
 *               light up in order. For the verses.
 *   • `punch` — same layout, but each word lands on a hit and
 *               "slaps" (the words not sung yet are almost dark).
 *               For fast / energetic tracks.
 *   • `slam`  — one word at a time, huge, in the center, revealed on the bass.
 *               For the well-known choruses that take their time.
 *
 * Nothing here depends on rendering: this module only does computation, testable alone.
 */

import type { BeatEvent, TrackAnalysis } from './analysis';
import { sampleCurve } from './analysis';
import type { LyricsMotionConfig } from './config';
import type { LyricLine, Lyrics } from './lyrics';

export type LyricMode = 'flow' | 'punch' | 'slam';

/** The instant when a word exists on screen, and the strength of the musical accent under it. */
export interface WordCue {
  /** Seconds into the track. */
  time: number;
  /** 0..1: size of the pop / of the glow (marked kick = big accent). */
  strength: number;
}

export interface LineMotion {
  mode: LyricMode;
  /** One cue per word of the line, in order. */
  cues: WordCue[];
}

const EMPTY: LineMotion = { mode: 'flow', cues: [] };

/** Picks a line's style from the chorus flag, the tempo and the energy. */
function pickMode(
  line: LyricLine,
  analysis: TrackAnalysis,
  cfg: LyricsMotionConfig
): LyricMode {
  if (!cfg.enabled) {return 'flow';}
  const span = Math.max(0.2, line.end - line.time);
  // A chorus that takes its time → one word after another, very large.
  if (line.chorus && span >= cfg.slam.chorusMinSpan) {return 'slam';}
  // Fast and dense track → the words slap on the grid.
  const energy = sampleCurve(analysis.loudness, analysis.hopTime, line.time);
  if (analysis.bpm >= cfg.punch.minBpm && energy >= cfg.punch.minEnergy) {return 'punch';}
  return 'flow';
}

/**
 * Points of the musical grid between two kicks: 1 = straight on the beat,
 * 2 = eighths, 4 = sixteenths. The gaps are interpolated between consecutive
 * kicks, so a track played "by hand" (floating tempo) stays
 * tracked instead of drifting.
 */
function gridTimes(
  beats: readonly BeatEvent[],
  from: number,
  to: number,
  sub: number
): number[] {
  const out: number[] = [];
  if (beats.length < 2 || sub < 1) {return out;}
  for (let i = 0; i < beats.length - 1; i++) {
    const a = beats[i].time;
    const b = beats[i + 1].time;
    if (b < from - 0.5 || a > to + 0.5) {continue;}
    const step = (b - a) / sub;
    for (let k = 0; k < sub; k++) {
      const t = a + k * step;
      if (t >= from && t <= to) {out.push(t);}
    }
  }
  const last = beats[beats.length - 1].time;
  if (last >= from && last <= to) {out.push(last);}
  return out;
}

/**
 * Places each word of the line on the music when possible.
 *
 * The anchors are the kicks (detected on the bass) and the points of the
 * grid subdivision between two kicks (eighths by default). A kick weighs
 * more than an eighth note: on a tie, a word lands on a real drum hit.
 */
function cuesFor(
  line: LyricLine,
  count: number,
  beats: readonly BeatEvent[],
  analysis: TrackAnalysis,
  cfg: LyricsMotionConfig
): WordCue[] {
  const start = line.time;
  const end = Math.max(start + 0.3, line.end);
  const span = end - start;
  const inWindow = beats.filter((b) => b.time >= start - 0.05 && b.time <= end);
  const grid = gridTimes(inWindow, start, end, cfg.subdivision);

  // Each grid point inherits the kick's strength if it lands on one.
  const anchors: WordCue[] = grid.map((t) => {
    let strength = 0.4;
    for (const b of inWindow) {
      if (Math.abs(b.time - t) < 0.03) {
        strength = b.strength;
        break;
      }
    }
    return { time: t, strength };
  });

  const cues: WordCue[] = [];
  const minGap = Math.min(cfg.minCueGap, span / Math.max(1, count));

  if (anchors.length >= count) {
    // Enough anchors: each word is matched to the anchor closest to its
    // "target" position (even split of the sentence). The words therefore stay
    // in order, well distributed, AND placed on the track's grid.
    let cursor = 0;
    for (let w = 0; w < count; w++) {
      const target = start + (span * w) / count;
      // Anchors exhausted (all bunched at the start of the sentence, instrumental
      // gap…): the remaining words follow the even split.
      // Without this guard we read anchors[anchors.length] → crash.
      if (cursor >= anchors.length) {
        cues.push({ time: target, strength: 0.4 });
        continue;
      }
      let bestJ = cursor;
      let bestD = Math.abs(anchors[cursor].time - target);
      for (let j = cursor + 1; j < anchors.length; j++) {
        const d = Math.abs(anchors[j].time - target);
        if (d < bestD) {
          bestD = d;
          bestJ = j;
        } else if (anchors[j].time >= target) {
          break; // moving away: the following anchors are even further
        }
      }
      cursor = bestJ + 1;
      cues.push({ time: anchors[bestJ].time, strength: anchors[bestJ].strength });
    }
  } else {
    // Not enough anchors (intro, pad, solo voice): even split,
    // then snapping to the nearest point when it is close enough.
    for (let w = 0; w < count; w++) {
      let time = start + (span * w) / count;
      let nearest: WordCue | null = null;
      let bestDist = cfg.snapTolerance;
      for (const a of anchors) {
        if (a.time < time - bestDist) {continue;}
        if (a.time > time + bestDist) {break;}
        const d = Math.abs(a.time - time);
        if (d <= bestDist) {
          bestDist = d;
          nearest = a;
        }
      }
      if (nearest !== null) {time = nearest.time;}
      cues.push({ time, strength: nearest ? nearest.strength : 0.4 });
    }
  }

  // Two words must never blink at the same time: we keep a minimum audible
  // gap (never larger than the sentence's natural gap).
  for (let w = 1; w < cues.length; w++) {
    const prev = cues[w - 1].time;
    if (cues[w].time < prev + minGap) {cues[w] = { ...cues[w], time: Math.min(end, prev + minGap) };}
  }

  // The felt strength = the hit, lifted by the presence of the bass.
  for (const cue of cues) {
    const bass = sampleCurve(analysis.low, analysis.hopTime, cue.time);
    cue.strength = Math.min(1, Math.max(0.25, 0.55 * cue.strength + 0.45 * bass));
  }

  return cues;
}

/**
 * Builds the staging of the whole track. Negligible cost (a few
 * hundred words), called once just before playback.
 */
export function buildMotion(
  lyrics: Lyrics | null,
  analysis: TrackAnalysis,
  cfg: LyricsMotionConfig
): LineMotion[] {
  if (!lyrics) {return [];}
  const beats = analysis.beats.filter((b) => b.strength >= cfg.beatStrengthFloor);
  return lyrics.lines.map((line): LineMotion => {
    const words = line.text.split(/\s+/).filter((w) => w !== '');
    if (words.length === 0) {return EMPTY;}
    // Word-by-word timestamps from the LRCLIB word-sync when they exist:
    // they take priority over the estimated grid, they stick to the voice even on a
    // live track. Without word-sync, the beat grid.
    const cues =
      cuesFromWordTimes(line, words.length, analysis, beats, cfg) ??
      cuesFor(line, words.length, beats, analysis, cfg);
    return {
      mode: pickMode(line, analysis, cfg),
      cues
    };
  });
}

/**
 * Cues from the real word timestamps (line.wordTimes, filled by the
 * LRCLIB word-sync). The accent strength stays musical: bass energy at
 * the word's instant + bonus if a kick lands on it.
 */
function cuesFromWordTimes(
  line: LyricLine,
  count: number,
  analysis: TrackAnalysis,
  beats: readonly BeatEvent[],
  cfg: LyricsMotionConfig
): WordCue[] | null {
  const wt = line.wordTimes;
  if (!wt || wt.length === 0) {return null;}
  const lo = line.time - 0.5;
  const hi = line.end + 0.5;
  const minGap = Math.min(cfg.minCueGap, Math.max(0.05, (line.end - line.time) / Math.max(1, count)));
  const cues: WordCue[] = [];
  let last = lo;
  for (let w = 0; w < count; w++) {
    // Word times come from the LRCLIB word grid: a missing or corrupt entry
    // falls back to an even spread across the line.
    const aligned = wt.at(w);
    const even = line.time + ((line.end - line.time) * w) / Math.max(1, count);
    const t = Math.min(
      Math.max(aligned !== undefined && Number.isFinite(aligned) ? aligned : even, last + minGap),
      hi
    );
    last = t;
    const bass = sampleCurve(analysis.low, analysis.hopTime, t);
    let strength = Math.min(1, 0.35 + bass * 0.9);
    for (const b of beats) {
      if (Math.abs(b.time - t) < 0.06) {
        strength = Math.max(strength, b.strength);
        break;
      }
    }
    cues.push({ time: t, strength });
  }
  return cues;
}
