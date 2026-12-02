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

/* ── LRCLIB (API publique, CORS ouvert) ─────────────────────────────────────── */

/** Base de l'API LRCLIB — publique, sans clé, CORS `*` (fetch direct OK). */
const LRCLIB_API = 'https://lrclib.net/api';

interface LrcTrack {
  trackName: string;
  artistName: string;
  duration: number | null;
  syncedLyrics: string | null;
}

/** Bruit classique des titres YouTube, à retirer avant de chercher. */
const TITLE_NOISE = /\s*[([]\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyrics?|visualizer|mv|hq|hd|4k)\b[^)[]*?[)\]]/gi;

/**
 * Nettoie un titre YouTube et le sépare en { artist, track } :
 *   « Alan Walker - Faded (Official Video) » → artist « Alan Walker », track « Faded »
 * Un titre sans « - » est traité comme un nom de piste seul.
 */
export function splitTitle(raw: string): { artist: string; track: string } {
  let title = raw.replace(TITLE_NOISE, ' ').replace(/\s+/g, ' ').trim();
  const dash = title.indexOf(' - ');
  if (dash > 0) {
    const artist = title.slice(0, dash).trim();
    const track = title.slice(dash + 3).trim();
    if (track !== '') return { artist, track };
  }
  return { artist: '', track: title };
}

/** Écart de durée toléré entre la piste et l'entrée LRCLIB (secondes). */
const DURATION_TOLERANCE_S = 12;

/** GET JSON sur LRCLIB avec un User-Agent propre, ou null si indisponible. */
async function lrclibFetch(path: string): Promise<unknown | null> {
  try {
    const res = await fetch(LRCLIB_API + path, {
      headers: {
        // LRCLIB demande un User-Agent descriptif (état de l'API public).
        'User-Agent': 'Vokali/3.0 (desktop music visualizer; https://github.com/jdm/vokali)'
      }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** /get : une entrée, ou null. */
async function lrclibGet(path: string): Promise<LrcTrack | null> {
  const data = await lrclibFetch(path);
  return isLrcTrack(data) ? data : null;
}

/** /search : une liste, éventuellement vide. */
async function lrclibSearch(path: string): Promise<LrcTrack[]> {
  const data = await lrclibFetch(path);
  return Array.isArray(data) ? data.filter(isLrcTrack) : [];
}

function isLrcTrack(value: unknown): value is LrcTrack {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.trackName === 'string' && typeof v.artistName === 'string';
}

/** Meilleure entrée synchronisée d'une liste, la plus proche en durée. */
function pickByDuration(list: LrcTrack[], duration: number): LrcTrack | null {
  let best: LrcTrack | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const entry of list) {
    if (typeof entry.syncedLyrics !== 'string' || entry.syncedLyrics.trim() === '') continue;
    if (entry.duration === null) continue;
    const delta = Math.abs(entry.duration - duration);
    if (delta <= DURATION_TOLERANCE_S && delta < bestDelta) {
      best = entry;
      bestDelta = delta;
    }
  }
  return best;
}

/** Champs de requête encodés, en ignorant les valeurs vides. */
function query(params: Record<string, string>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}

/**
 * Cherche les paroles synchronisées sur LRCLIB :
 *   1. correspondance exacte (/get) assistée par la durée — le plus fiable ;
 *   2. sinon recherche libre (/search) et entrée synchronisée la plus proche
 *      en durée, pour absorber les écarts de version (radio edit, live…).
 */
export async function fetchLyrics(
  title: string,
  duration: number,
  cfg: LyricsConfig
): Promise<LyricsFetchResult> {
  const { artist, track } = splitTitle(title);
  if (track === '') {
    return { found: false, reason: 'no lyrics found for this track' };
  }

  // 1. Correspondance exacte.
  const exact = await lrclibGet(
    `/get?${query({
      track_name: track,
      artist_name: artist,
      duration: Math.round(duration).toString()
    })}`
  );
  // 2. Recherche libre, filtrée par durée (une correspondance exacte sans
  //    paroles synchronisées ne bloque pas la recherche : une autre entrée
  //    de la même piste peut exister en version synchronisée).
  const found =
    (exact !== null && typeof exact.syncedLyrics === 'string' ? exact : null)
      ?? (await searchBest(track, artist, duration));
  if (found === null || typeof found.syncedLyrics !== 'string') {
    return { found: false, reason: 'no synchronized lyrics found for this track' };
  }
  const lines = parseLrc(found.syncedLyrics, duration);
  if (lines.length === 0) {
    return { found: false, reason: 'the lyrics found are not synchronized' };
  }
  detectChorus(lines, cfg);
  return { found: true, lyrics: { lines } };
}

/** Recherche LRCLIB large, garde la meilleure entrée synchronisée. */
async function searchBest(track: string, artist: string, duration: number): Promise<LrcTrack | null> {
  const res = await lrclibSearch(`/search?${query({ q: artist !== '' ? `${artist} ${track}` : track })}`);
  if (res === null || !Array.isArray(res)) return null;
  return pickByDuration(res, duration);
}

