/**
 * LYRICS — parsing LRC, détection des refrains, fetch via le backend.
 *
 * Les paroles ne sont pas un calque passif : chaque ligne porte l'énergie
 * musicale de son instant (lue dans l'analyse offline) et un flag « refrain »
 * (ligne répétée ≥ N fois). La timeline s'en sert pour réagir visuellement au
 * début de chaque ligne ; l'overlay karaoké s'en sert pour la taille et le
 * glow. Le remplissage au sein d'une ligne est interpolé entre ses timestamps
 * (LRC ne synchronise que par ligne).
 */

import { apiFetch } from './api';
import type { LyricsConfig } from './config';

export interface LyricLine {
  /** Début de la ligne, secondes dans la piste. */
  time: number;
  /** Fin (début de la suivante, ou time + marge). */
  end: number;
  text: string;
  /** Ligne répétée ≥ N fois → refrain : plus grande, glow renforcé. */
  chorus: boolean;
}

export interface Lyrics {
  lines: LyricLine[];
}

export interface LyricsFetchResult {
  found: boolean;
  /** Phrase calme quand found = false. */
  reason?: string;
  lyrics?: Lyrics;
}

/** Une ligne LRC : [mm:ss.xx] (plusieurs tags possibles) puis le texte. */
const LRC_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** Parse un LRC en lignes triées, avec fins calculées. */
export function parseLrc(synced: string, duration: number): LyricLine[] {
  const marks: Array<{ time: number; text: string }> = [];
  for (const raw of synced.split(/\r?\n/)) {
    LRC_TAG.lastIndex = 0;
    const times: number[] = [];
    let match: RegExpExecArray | null;
    let lastEnd = 0;
    while ((match = LRC_TAG.exec(raw)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fractionRaw = match[3] ?? '0';
      // ".5" → 500 ms, ".50" → 500 ms, ".05" → 50 ms : fraction à 2-3 chiffres.
      const fraction = Number(fractionRaw) / Math.pow(10, fractionRaw.length);
      times.push(minutes * 60 + seconds + fraction);
      lastEnd = LRC_TAG.lastIndex;
    }
    if (times.length === 0) continue;
    const text = raw.slice(lastEnd).trim();
    for (const time of times) marks.push({ time, text });
  }
  marks.sort((a, b) => a.time - b.time);

  // Les marqueurs vides servent de « fin de ligne » (silence entre couplets).
  const lines: LyricLine[] = [];
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    if (mark.text === '') continue;
    // Fin = premier marqueur STRICTEMENT plus tard (des timestamps dupliqués
    // dans un LRC produisaient end == time : la ligne ne s'affichait jamais).
    let end = duration;
    for (let j = i + 1; j < marks.length; j++) {
      if (marks[j].time > mark.time) {
        end = marks[j].time;
        break;
      }
    }
    end = Math.max(Math.min(duration, mark.time + 0.4), end); // durée mini
    // Dédoublonne les marqueurs identiques (même instant, même texte).
    const prev = lines[lines.length - 1];
    if (prev && Math.abs(prev.time - mark.time) < 1e-3 && prev.text === mark.text) continue;
    lines.push({ time: mark.time, end, text: mark.text, chorus: false });
  }
  return lines;
}

/** Marque comme refrains les lignes assez longues répétées ≥ minRepeats fois. */
export function detectChorus(lines: LyricLine[], cfg: LyricsConfig): void {
  const normalize = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[’']/g, '')
      .replace(/[^a-zà-ÿ0-9]/g, '');
  const counts = new Map<string, number>();
  for (const line of lines) {
    const key = normalize(line.text);
    if (key.length < cfg.chorusMinLength) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const line of lines) {
    const key = normalize(line.text);
    if (key.length < cfg.chorusMinLength) continue;
    line.chorus = (counts.get(key) ?? 0) >= cfg.chorusMinRepeats;
  }
}

/** POST au backend → paroles parsées + refrains détectés. */
export async function fetchLyrics(
  title: string,
  duration: number,
  cfg: LyricsConfig
): Promise<LyricsFetchResult> {
  let res: Response;
  try {
    res = await apiFetch('/api/lyrics.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, duration: Math.round(duration) })
    });
  } catch {
    return { found: false, reason: 'the lyrics service could not be reached' };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { found: false, reason: 'the lyrics service answered unexpectedly' };
  }
  const data = body as { found?: unknown; synced?: unknown; reason?: unknown; error?: unknown };
  if (!res.ok || data.found !== true) {
    const reason =
      typeof data.reason === 'string'
        ? data.reason
        : typeof data.error === 'string'
          ? data.error
          : 'no lyrics found for this track';
    return { found: false, reason };
  }
  if (typeof data.synced !== 'string') {
    return { found: false, reason: 'the lyrics found are not synchronized' };
  }
  const lines = parseLrc(data.synced, duration);
  if (lines.length === 0) {
    return { found: false, reason: 'the lyrics found are not synchronized' };
  }
  detectChorus(lines, cfg);
  return { found: true, lyrics: { lines } };
}
