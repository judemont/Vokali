/**
 * MOTION — la mise en scène des paroles.
 *
 * LRC ne donne qu'un horodatage PAR LIGNE. Pour qu'une soirée « réagisse », il
 * faut savoir QUAND chaque mot doit tomber. On ne le devine pas : on le place
 * sur la musique, en utilisant la grille de kicks extraite par l'analyse
 * offline (`analysis.beats`, détection sur la bande basse).
 *
 * Le résultat est calculé une seule fois par piste, avant la lecture : une
 * liste de « cues » par ligne (un instant par mot), plus le style de ligne.
 *
 * Trois styles, choisis automatiquement :
 *
 *   • `flow`  — le classique : toute la ligne tient sur une rangée, les mots
 *               s'éclairent dans l'ordre. Pour les couplets.
 *   • `punch` — même mise en page, mais chaque mot tombe sur un coup et
 *               « claque » (les mots pas encore chantés sont presque éteints).
 *               Pour les morceaux rapides / énergiques.
 *   • `slam`  — un mot à la fois, énorme, au centre, révélé sur les basses.
 *               Pour les refrains connus qui prennent leur temps.
 *
 * Rien ici ne dépend du rendu : ce module ne fait que du calcul, testable seul.
 */

import type { BeatEvent, TrackAnalysis } from './analysis';
import { sampleCurve } from './analysis';
import type { LyricsMotionConfig } from './config';
import type { LyricLine, Lyrics } from './lyrics';

export type LyricMode = 'flow' | 'punch' | 'slam';

/** L'instant où un mot existe à l'écran, et la force de l'appui musical dessous. */
export interface WordCue {
  /** Secondes dans la piste. */
  time: number;
  /** 0..1 : taille du pop / du glow (kick marqué = gros appui). */
  strength: number;
}

export interface LineMotion {
  mode: LyricMode;
  /** Un cue par mot de la ligne, dans l'ordre. */
  cues: WordCue[];
}

const EMPTY: LineMotion = { mode: 'flow', cues: [] };

/** Choisit le style d'une ligne d'après le refrain, le tempo et l'énergie. */
function pickMode(
  line: LyricLine,
  analysis: TrackAnalysis,
  cfg: LyricsMotionConfig
): LyricMode {
  if (!cfg.enabled) return 'flow';
  const span = Math.max(0.2, line.end - line.time);
  // Refrain qui prend son temps → un mot après l'autre, en très grand.
  if (line.chorus && span >= cfg.slam.chorusMinSpan) return 'slam';
  // Morceau rapide et dense → les mots claquent sur la grille.
  const energy = sampleCurve(analysis.loudness, analysis.hopTime, line.time);
  if (analysis.bpm >= cfg.punch.minBpm && energy >= cfg.punch.minEnergy) return 'punch';
  return 'flow';
}

/**
 * Points de la grille musicale entre deux kicks : 1 = piles de temps,
 * 2 = croches, 4 = doubles-croches. Les écarts sont interpolés entre kicks
 * consécutifs, donc un morceau joué « à la main » (tempo qui flotte) reste
 * suivi au lieu de dériver.
 */
function gridTimes(
  beats: readonly BeatEvent[],
  from: number,
  to: number,
  sub: number
): number[] {
  const out: number[] = [];
  if (beats.length < 2 || sub < 1) return out;
  for (let i = 0; i < beats.length - 1; i++) {
    const a = beats[i].time;
    const b = beats[i + 1].time;
    if (b < from - 0.5 || a > to + 0.5) continue;
    const step = (b - a) / sub;
    for (let k = 0; k < sub; k++) {
      const t = a + k * step;
      if (t >= from && t <= to) out.push(t);
    }
  }
  const last = beats[beats.length - 1].time;
  if (last >= from && last <= to) out.push(last);
  return out;
}

/**
 * Place chaque mot de la ligne sur la musique quand c'est possible.
 *
 * Les ancres sont les kicks (détectés sur la basse) et les points de la
 * subdivision de la grille entre deux kicks (croches par défaut). Un kick pèse
 * plus qu'une croche : à choix égal, un mot tombe sur un vrai coup de batterie.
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

  // Chaque point de grille hérite de la force du kick s'il tombe dessus.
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
    // Assez d'ancres : chaque mot est apparié à l'ancre la plus proche de sa
    // position « cible » (répartition régulière de la phrase). Les mots restent
    // donc dans l'ordre, bien répartis, ET posés sur la grille du morceau.
    let cursor = 0;
    for (let w = 0; w < count; w++) {
      const target = start + (span * w) / count;
      // Ancres épuisées (toutes groupées en début de phrase, trou
      // instrumental…) : les mots restants suivent la répartition régulière.
      // Sans ce garde-fou on lisait anchors[anchors.length] → crash.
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
          break; // on s'éloigne : les ancres suivantes sont encore plus loin
        }
      }
      cursor = bestJ + 1;
      cues.push({ time: anchors[bestJ].time, strength: anchors[bestJ].strength });
    }
  } else {
    // Pas assez d'ancres (intro, nappe, voix seule) : répartition régulière,
    // puis aimantation au point le plus proche quand il est assez proche.
    for (let w = 0; w < count; w++) {
      let time = start + (span * w) / count;
      let nearest: WordCue | null = null;
      let bestDist = cfg.snapTolerance;
      for (const a of anchors) {
        if (a.time < time - bestDist) continue;
        if (a.time > time + bestDist) break;
        const d = Math.abs(a.time - time);
        if (d <= bestDist) {
          bestDist = d;
          nearest = a;
        }
      }
      if (nearest !== null) time = nearest.time;
      cues.push({ time, strength: nearest ? nearest.strength : 0.4 });
    }
  }

  // Deux mots ne doivent jamais clignoter en même temps : on garde un écart
  // minimum audible (jamais plus grand que l'écart naturel de la phrase).
  for (let w = 1; w < cues.length; w++) {
    const prev = cues[w - 1].time;
    if (cues[w].time < prev + minGap) cues[w] = { ...cues[w], time: Math.min(end, prev + minGap) };
  }

  // La force ressentie = le coup, relevé par la présence des basses.
  for (const cue of cues) {
    const bass = sampleCurve(analysis.low, analysis.hopTime, cue.time);
    cue.strength = Math.min(1, Math.max(0.25, 0.55 * cue.strength + 0.45 * bass));
  }

  return cues;
}

/**
 * Construit la mise en scène de toute la piste. Coût négligeable (quelques
 * centaines de mots), appelé une fois juste avant la lecture.
 */
export function buildMotion(
  lyrics: Lyrics | null,
  analysis: TrackAnalysis,
  cfg: LyricsMotionConfig
): LineMotion[] {
  if (!lyrics) return [];
  const beats = analysis.beats.filter((b) => b.strength >= cfg.beatStrengthFloor);
  return lyrics.lines.map((line): LineMotion => {
    const words = line.text.split(/\s+/).filter((w) => w !== '');
    if (words.length === 0) return EMPTY;
    // Timestamps mot par mot du word-sync LRCLIB quand ils existent :
    // prioritaires sur la grille estimée, ils collent à la voix même sur un
    // morceau live. Sans word-sync, grille de beats.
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
 * Cues depuis les vrais timestamps de mots (line.wordTimes, remplis par le
 * word-sync LRCLIB). La force d'appui reste musicale : énergie des basses à
 * l'instant du mot + bonus si un kick tombe dessus.
 */
function cuesFromWordTimes(
  line: LyricLine,
  count: number,
  analysis: TrackAnalysis,
  beats: readonly BeatEvent[],
  cfg: LyricsMotionConfig
): WordCue[] | null {
  const wt = line.wordTimes;
  if (!wt || wt.length === 0) return null;
  const lo = line.time - 0.5;
  const hi = line.end + 0.5;
  const minGap = Math.min(cfg.minCueGap, Math.max(0.05, (line.end - line.time) / Math.max(1, count)));
  const cues: WordCue[] = [];
  let last = lo;
  for (let w = 0; w < count; w++) {
    let t = wt[w];
    if (t === undefined || !Number.isFinite(t)) {
      t = line.time + ((line.end - line.time) * w) / Math.max(1, count);
    }
    t = Math.min(Math.max(t, last + minGap), hi);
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
