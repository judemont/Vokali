/**
 * LYRICS — parsing LRC + word-sync LRCLIB, détection des refrains, fetch LRCLIB.
 *
 * Les paroles ne sont pas un calque passif : chaque ligne porte l'énergie
 * musicale de son instant (lue dans l'analyse offline) et un flag « refrain »
 * (ligne répétée ≥ N fois). La timeline s'en sert pour réagir visuellement au
 * début de chaque ligne ; l'overlay karaoké s'en sert pour la taille et le
 * glow.
 *
 * Le timing MOT PAR MOT vient directement de LRCLIB : pour la plupart des
 * titres populaires, le champ `lyricsfile` contient un YAML avec un
 * `start_ms` par mot (champ `hasWordSync`). Aucun modèle local, aucune
 * transcription : instantané et souvent plus fidèle que Whisper sur de la
 * musique. Quand un titre n'a pas de word-sync, la ligne retombe sur la
 * grille de beats (motion.ts) ou une répartition régulière (evenMotion).
 */

import type { LyricsConfig } from './config';
import { lyricsRequest } from './ipc';

export interface LyricLine {
  /** Début de la ligne, secondes dans la piste. */
  time: number;
  /** Fin (début de la suivante, ou time + marge). */
  end: number;
  text: string;
  /** Ligne répétée ≥ N fois → refrain : plus grande, glow renforcé. */
  chorus: boolean;
  /**
   * Timestamps mot par mot (secondes), fournis par le word-sync de LRCLIB
   * (champ `lyricsfile`). Undefined sinon : motion.ts retombe alors sur sa
   * grille de beats.
   */
  wordTimes?: number[];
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

/* ── word-sync LRCLIB (champ `lyricsfile`, YAML avec start_ms par mot) ──────── */

/**
 * LRCLIB joint à certaines entrées un `lyricsfile` YAML :
 *   lines:
 *   - text: You were the shadow to my light, did you feel us?
 *     start_ms: 11080
 *     end_ms: 15601
 *     words:
 *     - text: 'You '
 *       start_ms: 11080
 *     ...
 * On ne parse que ce sous-ensemble strict (pas de lib YAML) : les lignes
 * commencent par « - text: » en colonne 0, les mots par « - text: » indenté.
 */
export function parseLyricsFile(yaml: string, duration: number): LyricLine[] | null {
  if (!yaml.includes('start_ms:')) return null;
  interface RawWord { text: string; t: number | null }
  interface RawLine { text: string; start: number | null; end: number | null; words: RawWord[] }
  const raw: RawLine[] = [];
  let cur: RawLine | null = null;
  let inWords = false;
  let lastWord: RawWord | null = null;
  for (const line of yaml.split('\n')) {
    let m: RegExpExecArray | null;
    if ((m = /^- text: (.*)$/.exec(line)) !== null) {
      cur = { text: yamlScalar(m[1]), start: null, end: null, words: [] };
      raw.push(cur);
      inWords = false;
      lastWord = null;
    } else if ((m = /^\s+- text: (.*)$/.exec(line)) !== null && cur !== null) {
      lastWord = { text: yamlScalar(m[1]), t: null };
      cur.words.push(lastWord);
      inWords = true;
    } else if ((m = /^\s+words:\s*$/.exec(line)) !== null) {
      inWords = true;
      lastWord = null;
    } else if ((m = /^\s+start_ms: (\d+)/.exec(line)) !== null) {
      if (inWords && lastWord !== null) lastWord.t = Number(m[1]) / 1000;
      else if (cur !== null) cur.start = Number(m[1]) / 1000;
    } else if ((m = /^\s+end_ms: (\d+)/.exec(line)) !== null && cur !== null && !inWords) {
      cur.end = Number(m[1]) / 1000;
    }
  }
  if (raw.length === 0) return null;

  const lines: LyricLine[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const nextStart = i + 1 < raw.length ? raw[i + 1].start : null;
    const prevEnd = i > 0 ? raw[i - 1].end : null;
    const time: number = r.start ?? prevEnd ?? 0;
    const end: number = r.end ?? nextStart ?? duration;
    const line: LyricLine = {
      time,
      end: Math.max(end, time + 0.4),
      text: r.text,
      chorus: false
    };
    // wordTimes : seulement si assez de mots ont un start_ms.
    const tokens = r.text.split(/\s+/).filter((w) => w !== '');
    const timed = r.words.filter((w) => w.t !== null);
    if (tokens.length > 0 && timed.length / tokens.length >= 0.5 && r.words.length > 0) {
      const n = Math.min(tokens.length, r.words.length);
      const times: number[] = [];
      let lastT = line.time;
      for (let k = 0; k < n; k++) {
        const t = r.words[k].t;
        // Interpole les mots sans timestamp entre leurs voisins.
        const next = r.words.findIndex((w, j) => j > k && w.t !== null);
        let v: number;
        if (t !== null) v = t;
        else if (next > k && r.words[next].t !== null && times.length > 0)
          v = (times[times.length - 1] + (r.words[next].t as number)) / 2;
        else v = times.length > 0 ? times[times.length - 1] + 0.12 : line.time;
        v = Math.min(Math.max(v, lastT + 0.02), line.end + 0.3);
        lastT = v;
        times.push(v);
      }
      line.wordTimes = times;
    }
    lines.push(line);
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** Déquote un scalaire YAML simple ('…' avec '' échappé, "…", ou nu). */
function yamlScalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  // Scalaire nu : « # » introduit un commentaire.
  const hash = v.indexOf(' #');
  return (hash >= 0 ? v.slice(0, hash) : v).trim();
}

/* ── LRCLIB (API publique, sans clé — requêtée par le backend) ─────────────── */

interface LrcTrack {
  trackName: string;
  artistName: string;
  duration: number | null;
  syncedLyrics: string | null;
  /** true si LRCLIB fournit le timing mot par mot (champ lyricsfile). */
  hasWordSync?: boolean;
  /** YAML avec start_ms par ligne et par mot, quand hasWordSync. */
  lyricsfile?: string | null;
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

/**
 * GET JSON sur LRCLIB — via le backend Rust (`lyrics_request`).
 *
 * Le WebView ne fait aucun appel cross-origin : sous WebKitGTK une requête
 * depuis le protocole `tauri://` échoue silencieusement (CORS, en-tête
 * `User-Agent` interdit), ce qui faisait croire qu'aucun titre n'avait de
 * paroles. `reachable` distingue une panne réseau d'une piste absente du
 * service (404).
 */
interface LrcReply {
  reachable: boolean;
  body: unknown | null;
}

async function lrclibFetch(path: string): Promise<LrcReply> {
  try {
    const reply = await lyricsRequest(path);
    if (reply.status < 200 || reply.status >= 300) return { reachable: true, body: null };
    return { reachable: true, body: JSON.parse(reply.body) as unknown };
  } catch {
    return { reachable: false, body: null };
  }
}

/** /api/get : une entrée, ou null. */
async function lrclibGet(path: string): Promise<{ track: LrcTrack | null; reachable: boolean }> {
  const reply = await lrclibFetch(path);
  return { track: isLrcTrack(reply.body) ? reply.body : null, reachable: reply.reachable };
}

/** /api/search : une liste, éventuellement vide. */
async function lrclibSearch(path: string): Promise<{ list: LrcTrack[]; reachable: boolean }> {
  const reply = await lrclibFetch(path);
  return {
    list: Array.isArray(reply.body) ? reply.body.filter(isLrcTrack) : [],
    reachable: reply.reachable
  };
}

function isLrcTrack(value: unknown): value is LrcTrack {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.trackName === 'string' && typeof v.artistName === 'string';
}

/** A-t-on un word-sync exploitable (YAML avec start_ms par mot) ? */
function hasWordSync(entry: LrcTrack): boolean {
  return typeof entry.lyricsfile === 'string' && entry.lyricsfile.includes('start_ms:');
}

/**
 * Meilleure entrée d'une liste : word-sync d'abord (c'est ce qui fait la
 * qualité karaoké), puis proximité de durée dans la tolérance.
 */
function pickBest(list: LrcTrack[], duration: number): LrcTrack | null {
  let best: LrcTrack | null = null;
  let bestScore = -Infinity;
  for (const entry of list) {
    if (typeof entry.syncedLyrics !== 'string' || entry.syncedLyrics.trim() === '') continue;
    if (entry.duration === null) continue;
    const delta = Math.abs(entry.duration - duration);
    if (delta > DURATION_TOLERANCE_S) continue;
    const score = (hasWordSync(entry) ? 1000 : 0) - delta;
    if (score > bestScore) {
      best = entry;
      bestScore = score;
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

  // Les deux requêtes partent ensemble : l'entrée exacte (assistée par la
  // durée) et la recherche libre. Une correspondance exacte sans word-sync
  // ne doit pas bloquer une autre entrée de la même piste qui en a un.
  const [exactReply, searchReply] = await Promise.all([
    lrclibGet(
      `/api/get?${query({
        track_name: track,
        artist_name: artist,
        duration: Math.round(duration).toString()
      })}`
    ),
    lrclibSearch(`/api/search?${query({ q: artist !== '' ? `${artist} ${track}` : track })}`)
  ]);
  if (!exactReply.reachable && !searchReply.reachable) {
    return {
      found: false,
      reason: 'could not reach the lyrics service — check your connection'
    };
  }
  const candidates = [
    ...(exactReply.track !== null ? [exactReply.track] : []),
    ...searchReply.list
  ];
  const found = pickBest(candidates, duration);
  if (found === null || typeof found.syncedLyrics !== 'string') {
    return { found: false, reason: 'no synchronized lyrics found for this track' };
  }

  // Word-sync LRCLIB quand il existe (YAML lyricsfile), sinon LRC par ligne.
  const lines =
    (cfg.wordSync.enabled && typeof found.lyricsfile === 'string'
      ? parseLyricsFile(found.lyricsfile, duration)
      : null) ?? parseLrc(found.syncedLyrics, duration);
  if (lines.length === 0) {
    return { found: false, reason: 'the lyrics found are not synchronized' };
  }
  detectChorus(lines, cfg);
  return { found: true, lyrics: { lines } };
}
