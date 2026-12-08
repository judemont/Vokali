/**
 * LYRICS — LRC parsing + LRCLIB word-sync, chorus detection, LRCLIB fetch.
 *
 * The lyrics are not a passive overlay: each line carries the musical
 * energy of its instant (read from the offline analysis) and a "chorus" flag
 * (line repeated ≥ N times). The timeline uses it to react visually at the
 * start of each line; the karaoke overlay uses it for size and
 * glow.
 *
 * WORD-BY-WORD timing comes straight from LRCLIB: for most
 * popular tracks, the `lyricsfile` field contains a YAML with a
 * `start_ms` per word (`hasWordSync` field). No local model, no
 * transcription: instantaneous and often more faithful than Whisper on
 * music. When a track has no word-sync, the line falls back on the
 * beat grid (motion.ts) or an even split (evenMotion).
 */

import type { LyricsConfig } from './config';
import { lyricsRequest } from './ipc';

export interface LyricLine {
  /** Start of the line, seconds into the track. */
  time: number;
  /** End (start of the next one, or time + margin). */
  end: number;
  text: string;
  /** Line repeated ≥ N times → chorus: larger, reinforced glow. */
  chorus: boolean;
  /**
   * Word-by-word timestamps (seconds), provided by LRCLIB's word-sync
   * (`lyricsfile` field). Undefined otherwise: motion.ts then falls back on its
   * beat grid.
   */
  wordTimes?: number[];
}

export interface Lyrics {
  lines: LyricLine[];
}

/** Which LRCLIB entry was picked, and how good the match is (debug panel, F8). */
export interface LyricsMatchInfo {
  entryId?: number;
  trackName: string;
  artistName: string;
  albumName?: string | null;
  entryDuration: number | null;
  /** The entry carries a word-by-word timing (lyricsfile YAML). */
  wordSync: boolean;
  /** Seconds the word timings were moved to land on this montage (0 = as is). */
  wordShift?: number;
  /** Entry the word timings came from, when not the one that set the timeline. */
  wordEntryId?: number;
  /** Last LRC timestamp over the track duration, 0..1. */
  coverage: number;
}

/** Everything the debug panel needs to judge a lyrics lookup. */
export interface LyricsDebug {
  /** What we searched for. */
  wanted: { track: string; artist: string; album: string; duration: number };
  /** How many LRCLIB entries were judged. */
  candidates: number;
  /** The entry that won, when one did. */
  match?: LyricsMatchInfo;
}

export interface LyricsFetchResult {
  found: boolean;
  /** Calm sentence when found = false. */
  reason?: string;
  lyrics?: Lyrics;
  /** Debug details about the lookup (shown with F8). */
  debug?: LyricsDebug;
}

/** An LRC line: [mm:ss.xx] (several tags possible) then the text. */
const LRC_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/**
 * A lyric line without its parenthetical asides.
 *
 * LRCLIB writes backing vocals and ad-libs that way — "(Don't let me go)",
 * "(oh yeah)" — and they are not what the singer in front of the screen
 * sings. An aside inside a line leaves the words around it; a line that is
 * nothing but an aside comes out empty, which the view already paints as a
 * silence (same as the empty markers of long instrumental breaks).
 *
 * `keep` answers, token by token, "is this word still sung", so per-word
 * timings can be filtered with the very indexes they were built from.
 */
function stripParenthetical(tokens: string[]): { text: string; keep: boolean[] } {
  const keep: boolean[] = [];
  const kept: string[] = [];
  let depth = 0;
  for (const token of tokens) {
    const inside = depth > 0;
    // A token that opens an aside starts the aside; one glued to text on the
    // left ("go(love)") keeps what comes before its bracket.
    const open = token.indexOf('(');
    const clean = inside ? '' : (open === -1 ? token : token.slice(0, open));
    keep.push(clean !== '');
    if (clean !== '') {kept.push(clean);}
    for (const char of token) {
      if (char === '(') {depth++;}
      else if (char === ')') {depth = Math.max(0, depth - 1);}
    }
  }
  return { text: kept.join(' '), keep };
}

/** Parse an LRC into sorted lines, with computed ends. */
export function parseLrc(synced: string, duration: number): LyricLine[] {
  const marks: { time: number; text: string }[] = [];
  for (const raw of synced.split(/\r?\n/)) {
    LRC_TAG.lastIndex = 0;
    const times: number[] = [];
    let match: RegExpExecArray | null;
    let lastEnd = 0;
    while ((match = LRC_TAG.exec(raw)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      // The fraction group is optional: ".5" → 500 ms, ".50" → 500 ms,
      // ".05" → 50 ms. Slicing the groups keeps a missing one simply empty.
      const fractionRaw = match.slice(3).join('');
      const fraction =
        fractionRaw === '' ? 0 : Number(fractionRaw) / Math.pow(10, fractionRaw.length);
      times.push(minutes * 60 + seconds + fraction);
      lastEnd = LRC_TAG.lastIndex;
    }
    if (times.length === 0) {continue;}
    const rawText = raw.slice(lastEnd).trim();
    const { text } = stripParenthetical(rawText.split(/\s+/).filter((word) => word !== ''));
    for (const time of times) {marks.push({ time, text });}
  }
  marks.sort((a, b) => a.time - b.time);

  // Empty markers act as an "end of line" (silence between verses).
  const lines: LyricLine[] = [];
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    if (mark.text === '') {continue;}
    // End = first marker STRICTLY later (duplicate timestamps
    // in an LRC produced end == time: the line never displayed).
    let end = duration;
    for (let j = i + 1; j < marks.length; j++) {
      if (marks[j].time > mark.time) {
        end = marks[j].time;
        break;
      }
    }
    end = Math.max(Math.min(duration, mark.time + 0.4), end); // minimum duration
    // Deduplicates identical markers (same instant, same text).
    const prev = lines.at(-1);
    if (prev && Math.abs(prev.time - mark.time) < 1e-3 && prev.text === mark.text) {continue;}
    lines.push({ time: mark.time, end, text: mark.text, chorus: false });
  }
  return lines;
}

/** Marks as choruses the lines long enough to be repeated ≥ minRepeats times. */
export function detectChorus(lines: LyricLine[], cfg: LyricsConfig): void {
  const normalize = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[’']/g, '')
      .replace(/[^a-zà-ÿ0-9]/g, '');
  const counts = new Map<string, number>();
  for (const line of lines) {
    const key = normalize(line.text);
    if (key.length < cfg.chorusMinLength) {continue;}
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const line of lines) {
    const key = normalize(line.text);
    if (key.length < cfg.chorusMinLength) {continue;}
    line.chorus = (counts.get(key) ?? 0) >= cfg.chorusMinRepeats;
  }
}

/* ── LRCLIB word-sync (`lyricsfile` field, YAML with a start_ms per word) ───── */

/**
 * LRCLIB attaches to some entries a `lyricsfile` YAML:
 *   lines:
 *   - text: You were the shadow to my light, did you feel us?
 *     start_ms: 11080
 *     end_ms: 15601
 *     words:
 *     - text: 'You '
 *       start_ms: 11080
 *     ...
 * We only parse this strict subset (no YAML lib): the lines
 * start with "- text: " in column 0, the words with an indented "- text: ".
 */
export function parseLyricsFile(yaml: string, duration: number): LyricLine[] | null {
  if (!yaml.includes('start_ms:')) {return null;}
  interface RawWord { text: string; t: number | null }
  interface RawLine { text: string; start: number | null; end: number | null; words: RawWord[] }
  const raw: RawLine[] = [];
  // Two shapes are in the wild: line items at column 0 (`- text:` right after
  // `lines:`) and line items indented by two spaces. Words are always deeper
  // than their line, so the indentation of the first item tells the two apart.
  let lineIndent: number | null = null;
  let cur: RawLine | null = null;
  let word: RawWord | null = null;
  for (const line of yaml.split('\n')) {
    const item = /^(\s*)-\s+text:\s*(.*)$/.exec(line);
    if (item !== null) {
      const indent = item[1].length;
      lineIndent ??= indent;
      if (indent <= lineIndent) {
        cur = { text: yamlScalar(item[2]), start: null, end: null, words: [] };
        raw.push(cur);
        word = null;
      } else if (cur !== null) {
        word = { text: yamlScalar(item[2]), t: null };
        cur.words.push(word);
      }
      continue;
    }
    const stamp = /^(\s*)(start_ms|end_ms):\s*(\d+)/.exec(line);
    if (stamp === null || cur === null) {continue;}
    const value = Number(stamp[3]) / 1000;
    // A timestamp written deeper than the line belongs to the word above it;
    // `words: []` leaves the per-word timing empty, and then they are the
    // line's own.
    if (word !== null && lineIndent !== null && stamp[1].length > lineIndent) {
      if (stamp[2] === 'start_ms') {word.t = value;}
    } else if (stamp[2] === 'start_ms') {
      cur.start = value;
    } else {
      cur.end = value;
    }
  }
  if (raw.length === 0) {return null;}

  const lines: LyricLine[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const nextStart = i + 1 < raw.length ? raw[i + 1].start : null;
    const prevEnd = i > 0 ? raw[i - 1].end : null;
    const time: number = r.start ?? prevEnd ?? 0;
    // Words of this line stay before the next line begins.
    const wordLimit = nextStart ?? duration;
    let end: number = r.end ?? nextStart ?? duration;
    // Parenthetical asides are backing vocals: they leave the line, and the
    // per-word timings below are filtered with the same indexes.
    const tokens = r.text.split(/\s+/).filter((w) => w !== '');
    const { text, keep } = stripParenthetical(tokens);
    const line: LyricLine = { time, end: 0, text, chorus: false };

    // wordTimes: only if enough words have a start_ms.
    const timed = r.words.filter((w) => w.t !== null);
    if (text !== '' && tokens.length > 0 && timed.length / tokens.length >= 0.5 && r.words.length > 0) {
      const n = Math.min(tokens.length, r.words.length);
      const times: number[] = [];
      let lastT = time;
      for (let k = 0; k < n; k++) {
        const t = r.words[k].t;
        // Interpolates words without a timestamp between their neighbors.
        const next = r.words.findIndex((w, j) => j > k && w.t !== null);
        let v: number;
        if (t !== null) {
          v = t;
        } else if (next > k && r.words[next].t !== null && times.length > 0) {
          v = (times[times.length - 1] + r.words[next].t) / 2;
        } else {
          v = times.length > 0 ? times[times.length - 1] + 0.12 : time;
        }
        v = Math.min(Math.max(v, lastT + 0.02), wordLimit + 0.3);
        lastT = v;
        times.push(v);
      }
      // Only the words still on screen keep a timing; an empty result must not
      // leave a `wordTimes` array behind, which would announce word-by-word
      // highlighting for a line that has none.
      const sung = times.filter((_, k) => keep[k]);
      if (sung.length > 0) {
        line.wordTimes = sung;

        // Some LRCLIB word-sync files carry an end_ms equal to the START of the
        // last word, which truncates the line to a fraction of a second. When we
        // have word timings, the line lasts until its last word is sung, and at
        // most until the next line starts (capped 2 s after the last word).
        const lastWordStart = sung[sung.length - 1];
        end = Math.max(end, lastWordStart + 0.35);
        if (nextStart !== null && nextStart > time) {
          end = Math.max(end, Math.min(nextStart, lastWordStart + 2.0));
        }
      }
    }
    line.end = Math.max(end, time + 0.4);
    lines.push(line);
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** Unquotes a simple YAML scalar ('…' with '' escaped, "…", or bare). */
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
  // Bare scalar: " # " introduces a comment.
  const hash = v.indexOf(' #');
  return (hash >= 0 ? v.slice(0, hash) : v).trim();
}

/* ── LRCLIB (public API, no key — queried by the backend) ──────────────────── */

interface LrcTrack {
  id?: number;
  trackName: string;
  artistName: string;
  albumName?: string | null;
  duration: number | null;
  syncedLyrics: string | null;
  /** true if LRCLIB provides the word-by-word timing (lyricsfile field). */
  hasWordSync?: boolean;
  /** YAML with a start_ms per line and per word, when hasWordSync. */
  lyricsfile?: string | null;
}

/** What we know about the downloaded track, to match it against LRCLIB. */
export interface LyricsQuery {
  /** Raw download title: "Artist - Track (Official Video)", or just "Track". */
  title: string;
  /** Duration in seconds, read from the audio itself. */
  duration: number;
  /** Artist, when the source provides it — YouTube Music does, a plain
   *  video usually does not. */
  artist?: string;
  /** Album, same conditions. */
  album?: string;
  /** Channel name, last-resort artist hint ("ImagineDragons"). */
  uploader?: string;
}

/** Usual noise in YouTube titles, to strip before searching. */
const TITLE_NOISE = /\s*[([]\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyrics?|visualizer|mv|hq|hd|4k)\b[^)[]*?[)\]]/gi;

/**
 * Cleans a YouTube title and splits it into { artist, track }:
 *   "Alan Walker - Faded (Official Video)" → artist "Alan Walker", track "Faded"
 * A title without " - " is treated as a track name alone.
 */
export function splitTitle(raw: string): { artist: string; track: string } {
  const title = raw
    .replace(TITLE_NOISE, ' ')
    .replace(/\s*\(from\b[^)[]*\)/gi, ' ') // "(from DreamWorks Animation's TROLLS)"
    .replace(/\s+/g, ' ')
    .trim();
  const dash = title.indexOf(' - ');
  if (dash > 0) {
    const artist = title.slice(0, dash).trim();
    const track = title.slice(dash + 3).trim();
    if (track !== '') {return { artist, track };}
  }
  return { artist: '', track: title };
}

/** Duration gap tolerated between the track and the LRCLIB entry (seconds). */
const DURATION_TOLERANCE_S = 12;

/**
 * JSON GET on LRCLIB — through the Rust backend (`lyrics_request`).
 *
 * The WebView makes no cross-origin call: under WebKitGTK a request
 * from the `tauri://` protocol fails silently (CORS, forbidden
 * `User-Agent` header), which made it look like no track had
 * lyrics. `reachable` separates a network failure from a track missing from
 * the service (404).
 */
interface LrcReply {
  reachable: boolean;
  body: unknown;
}

async function lrclibFetch(path: string): Promise<LrcReply> {
  try {
    const reply = await lyricsRequest(path);
    if (reply.status < 200 || reply.status >= 300) {return { reachable: true, body: null };}
    return { reachable: true, body: JSON.parse(reply.body) as unknown };
  } catch {
    return { reachable: false, body: null };
  }
}

/** /api/get: one entry, or null. */
async function lrclibGet(path: string): Promise<{ track: LrcTrack | null; reachable: boolean }> {
  const reply = await lrclibFetch(path);
  return { track: isLrcTrack(reply.body) ? reply.body : null, reachable: reply.reachable };
}

/** /api/search: a list, possibly empty. */
async function lrclibSearch(path: string): Promise<{ list: LrcTrack[]; reachable: boolean }> {
  const reply = await lrclibFetch(path);
  return {
    list: Array.isArray(reply.body) ? reply.body.filter(isLrcTrack) : [],
    reachable: reply.reachable
  };
}

function isLrcTrack(value: unknown): value is LrcTrack {
  if (typeof value !== 'object' || value === null) {return false;}
  const v = value as Record<string, unknown>;
  return typeof v.trackName === 'string' && typeof v.artistName === 'string';
}

/**
 * Word-by-word timing, as the player will actually show it.
 *
 * Neither the `hasWordSync` flag nor a `words:` look-up can be trusted alone:
 * LRCLIB ships line-level files whose every line carries an empty `words: []`,
 * so the key is there and the timings are not. Such an entry used to collect
 * the word-sync bonus and win the pick over a genuinely word-synced sibling by
 * a fraction of coverage. The parser that will run decides instead, so this
 * answer cannot differ from what the screen shows.
 */
function hasWordSync(entry: LrcTrack): boolean {
  if (typeof entry.lyricsfile !== 'string') {
    // Nothing to read: the flag is all we have.
    return entry.hasWordSync === true;
  }
  // The duration only shapes the timings, never their presence: any value
  // answers this question, so the entry's own is used as is.
  const lines = parseLyricsFile(entry.lyricsfile, entry.duration ?? 0);
  return lines?.some((line) => line.wordTimes !== undefined) ?? false;
}

/** Lowercase alphanumerics only: "Imagine Dragons" and "ImagineDragons" match. */
function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Artist name without its decorations: "Imagine Dragons - Topic" → "imaginedragons". */
function normalizeArtist(value: string): string {
  return normalizeText(value.replace(/[\s\-–—(]+(?:topic|vevo|official)\)?\s*$/i, ''));
}

/**
 * Title without its video decorations: "Song (Official Video)" and "Song" are
 * the same song, and so are "Song [Explicit]" and "Song". Left in, the parent
 * bracket drags the similarity score down exactly when the version matters.
 */
function baseTitle(value: string): string {
  return normalizeText(value.replace(/[([]\s*(?:official|video|lyrics?|audio|visuali[sz]er|explicit|hd|4k)[^)\]]*[)\]]/gi, ' '));
}

/**
 * 0..1 similarity between two names: equal, one containing the other, or
 * falling back to shared words. "Believer" vs "Believer (Radio Edit)" is a
 * containment, not a mismatch.
 */
function similarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (na === '' || nb === '') {return 0;}
  if (na === nb) {return 1;}
  if (na.includes(nb) || nb.includes(na)) {return 0.85;}
  const ta = new Set(a.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== ''));
  const tb = new Set(b.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== ''));
  if (ta.size === 0 || tb.size === 0) {return 0;}
  let shared = 0;
  for (const w of ta) {
    if (tb.has(w)) {shared++;}
  }
  return shared / (ta.size + tb.size - shared);
}

/** Seconds encoded by one `[mm:ss.xx]` match. */
function tagSeconds(match: RegExpExecArray | RegExpMatchArray): number {
  // The fraction group is optional: ".5" → 500 ms, ".50" → 500 ms, ".05" →
  // 50 ms. Slicing the groups keeps a missing one simply empty.
  const fractionRaw = match.slice(3).join('');
  return (
    Number(match[1]) * 60 +
    Number(match[2]) +
    (fractionRaw === '' ? 0 : Number(fractionRaw) / Math.pow(10, fractionRaw.length))
  );
}

/** Last timestamp of an LRC, in seconds (0 when there is none). */
function lrcEnd(synced: string): number {
  let last = 0;
  for (const m of synced.matchAll(LRC_TAG)) {
    const t = tagSeconds(m);
    if (t > last) {last = t;}
  }
  return last;
}

/** One start per line of an LRC: enough to compare two montages of a song. */
function lineMarks(synced: string): { time: number; text: string }[] {
  const marks: { time: number; text: string }[] = [];
  for (const raw of synced.split(/\r?\n/)) {
    LRC_TAG.lastIndex = 0;
    const first = LRC_TAG.exec(raw);
    if (first === null) {continue;}
    const text = raw.slice(first.index + first[0].length).trim();
    if (text !== '') {marks.push({ time: tagSeconds(first), text });}
  }
  return marks;
}

/** What the pick is judged against. */
interface LyricsWant {
  track: string;
  artist: string;
  album: string;
}

/**
 * Best entry of a list. An entry only competes when it is plausibly the same
 * song: close enough in duration, same track name, and — when we know the
 * artist — the same artist.
 *
 * Without this, a search for a bare title ("Believer") returns twenty songs by
 * twenty artists, and the closest duration wins — which is how a cover ended up
 * as the lyrics of the real track.
 *
 * Duration is the master signal, and it is worth more than the other bonuses
 * put together: LRCLIB carries the same song timed on several edits (the single
 * and the official video differ by an intro of a few dozen seconds), and a
 * lyrics file that starts 20 s too early ruins the whole track. Coverage breaks
 * the tie between two entries of the same length: the one timed on this edit
 * uses the whole track, while a montage mismatch leaks that intro at one end.
 * Word-sync comes after, because per-word highlighting on a misaligned file is
 * worse than plain lines on a correct one.
 */
function pickBest(list: LrcTrack[], duration: number, want: LyricsWant): LrcTrack | null {
  const wantArtist = normalizeArtist(want.artist);
  const wantAlbum = baseTitle(want.album);
  const wantTrack = baseTitle(want.track);
  let best: LrcTrack | null = null;
  let bestScore = -Infinity;
  for (const entry of list) {
    if (typeof entry.syncedLyrics !== 'string' || entry.syncedLyrics.trim() === '') {continue;}
    if (entry.duration === null) {continue;}
    const delta = Math.abs(entry.duration - duration);
    // A word-synced entry is worth a version gap: the single is often shorter
    // than the official video (extra intro/outro). Line-only entries stay on
    // the strict tolerance.
    const tolerance = hasWordSync(entry)
      ? Math.max(DURATION_TOLERANCE_S, duration * 0.25)
      : DURATION_TOLERANCE_S;
    if (delta > tolerance) {continue;}
    // Lyrics that stop at 3 s into a 3-minute track are a joke entry
    // ("*Rickrolling*"), not a synchronization: require real coverage.
    const coverage = Math.min(1, lrcEnd(entry.syncedLyrics) / Math.max(1, duration));
    if (coverage < 0.5) {continue;}
    const titleSim = similarity(baseTitle(entry.trackName), wantTrack);
    if (titleSim < 0.5) {continue;} // a different song
    let artistSim = 1; // artist unknown on our side: no opinion
    if (wantArtist !== '') {
      artistSim = similarity(normalizeArtist(entry.artistName), wantArtist);
      if (artistSim < 0.6) {continue;} // a different artist
    }
    const albumBonus =
      wantAlbum !== '' && baseTitle(entry.albumName ?? '') === wantAlbum ? 25 : 0;
    const score =
      (hasWordSync(entry) ? 40 : 0) +
      500 * artistSim +
      120 * titleSim +
      50 * coverage +
      albumBonus -
      2 * delta;
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Seconds between two entries that tell the same song on two edits, or null
 * when they are not telling the same story. LRCLIB's word-by-word files are
 * often timed on the single while the app holds the official video, whose
 * intro is tens of seconds longer; knowing the gap lets the word timings be
 * moved onto the audio actually being played.
 *
 * The first sung line anchors the comparison, the last one confirms it: an
 * intro added at the start moves every line, an extra verse does not.
 */
function montageShift(base: LrcTrack, other: LrcTrack): number | null {
  if (typeof base.syncedLyrics !== 'string' || typeof other.syncedLyrics !== 'string') {return null;}
  const from = lineMarks(base.syncedLyrics);
  const to = lineMarks(other.syncedLyrics);
  if (from.length < 3 || to.length < 3) {return null;}
  // Two entries rarely cut the text the same way (a karaoke file splits long
  // lines), so they are paired by their text, in order, skipping whatever only
  // one of them has: a missing line must not hide a constant offset.
  const same = (a: { text: string }, b: { text: string }): boolean =>
    normalizeText(a.text) === normalizeText(b.text);
  const offsets: number[] = [];
  let i = 0;
  let j = 0;
  while (i < from.length && j < to.length) {
    if (same(from[i], to[j])) {
      offsets.push(from[i].time - to[j].time);
      i++;
      j++;
      continue;
    }
    const skipFrom = from.findIndex((mark, k) => k > i && same(mark, to[j]));
    const skipTo = to.findIndex((mark, k) => k > j && same(mark, from[i]));
    if (skipTo >= 0 && (skipFrom < 0 || skipTo - j <= skipFrom - i)) {
      j = skipTo;
    } else if (skipFrom >= 0) {
      i = skipFrom;
    } else {
      break;
    }
  }
  if (offsets.length < Math.max(8, 0.3 * Math.min(from.length, to.length))) {return null;}
  offsets.sort((a, b) => a - b);
  const shift = offsets[Math.floor(offsets.length / 2)];
  // A montage difference is one constant offset. Lines drifting apart mean the
  // two files were timed independently, and moving one would only trade one
  // error for another — word highlighting a second off is worse than none.
  const spread = offsets[offsets.length - 1] - offsets[0];
  if (spread > Math.max(6, Math.abs(shift) * 0.25)) {return null;}
  // Zero is a valid answer: two entries can share the timing of a song while
  // only one of them carries per-word data.
  if (Math.abs(shift) > 60) {return null;}
  return shift;
}

/**
 * A word-synced entry of the same song, with the shift that lands its timings
 * on the audio being played. Used when the best-aligned entry has no per-word
 * data: karaoke quality without the alignment cost.
 */
function wordSibling(
  candidates: LrcTrack[],
  found: LrcTrack,
  duration: number,
  want: LyricsWant
): { entry: LrcTrack; shift: number } | null {
  const wantArtist = normalizeArtist(want.artist);
  const wantTrack = baseTitle(want.track);
  const reach = Math.max(60, duration * 0.35); // single vs music video
  let best: { entry: LrcTrack; shift: number } | null = null;
  let bestScore = -Infinity;
  for (const entry of candidates) {
    if (entry === found || !hasWordSync(entry)) {continue;}
    if (typeof entry.lyricsfile !== 'string') {continue;}
    if (entry.duration === null || Math.abs(entry.duration - duration) > reach) {continue;}
    const titleSim = similarity(baseTitle(entry.trackName), wantTrack);
    if (titleSim < 0.6) {continue;}
    if (
      wantArtist !== '' &&
      similarity(normalizeArtist(entry.artistName), wantArtist) < 0.6
    ) {
      continue;
    }
    const shift = montageShift(found, entry);
    if (shift === null) {continue;}
    const score = 100 * titleSim - Math.abs(entry.duration - duration) * 0.2;
    if (score > bestScore) {
      bestScore = score;
      best = { entry, shift };
    }
  }
  return best;
}

/** Lines of one entry: its word-by-word file when it has one, else its LRC. */
function entryLines(entry: LrcTrack, duration: number, cfg: LyricsConfig): LyricLine[] {
  if (cfg.wordSync.enabled && typeof entry.lyricsfile === 'string') {
    const words = parseLyricsFile(entry.lyricsfile, duration);
    if (words !== null && words.length > 0) {return words;}
  }
  return typeof entry.syncedLyrics === 'string' ? parseLrc(entry.syncedLyrics, duration) : [];
}

/** Moves a parsed timeline onto the track, dropping what falls outside. */
function shiftLines(lines: LyricLine[], shift: number, duration: number): LyricLine[] {
  const moved: LyricLine[] = [];
  for (const line of lines) {
    const time = line.time + shift;
    if (time < 0 || time > duration) {continue;}
    moved.push({
      ...line,
      time,
      end: Math.min(duration, Math.max(time + 0.4, line.end + shift)),
      wordTimes: line.wordTimes?.map((t) => t + shift)
    });
  }
  return moved;
}

/** Values that mean "absent" — yt-dlp writes "NA" when it has no artist. */const PLACEHOLDER = new Set(['', 'na', 'n/a', 'none', 'null', 'unknown', '-']);

/** First value that is neither undefined nor a placeholder. */
function firstNonEmpty(...values: (string | undefined)[]): string {
  for (const v of values) {
    if (v === undefined) {continue;}
    const trimmed = v.trim();
    if (!PLACEHOLDER.has(trimmed.toLowerCase())) {return trimmed;}
  }
  return '';
}

/** Encoded query fields, ignoring empty values. */
function query(params: Record<string, string>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}

/**
 * Looks for synchronized lyrics on LRCLIB.
 *
 * The artist is the key: without it, /api/get refuses the request (400,
 * artist_name is mandatory) and a free search for a bare title returns
 * every song with that name — covers included. So the artist comes from
 * the download metadata when there is one (YouTube Music), else from an
 * "Artist - Track" title, else from the channel name.
 *
 * Three requests go out together and their results are merged:
 *   1. /api/get with track + artist + duration (exact entry);
 *   2. /api/search filtered by track_name + artist_name;
 *   3. /api/search with a free "artist track" query, for the entries the
 *      filtered search misses.
 * pickBest then judges the candidates on title AND artist, not just duration.
 */
export async function fetchLyrics(q: LyricsQuery, cfg: LyricsConfig): Promise<LyricsFetchResult> {
  const { artist: titleArtist, track } = splitTitle(q.title);
  if (track === '') {
    return { found: false, reason: 'no lyrics found for this track' };
  }
  const artist = firstNonEmpty(q.artist, titleArtist, q.uploader);
  const album = firstNonEmpty(q.album);
  const duration = q.duration;
  // Everything the debug panel (F8) shows about this lookup.
  const debug: LyricsDebug = {
    wanted: { track, artist, album, duration },
    candidates: 0
  };

  const requests: Promise<{ track: LrcTrack | null; list: LrcTrack[]; reachable: boolean }>[] = [];
  if (artist !== '') {
    // /api/get requires artist_name: only called when we have one.
    requests.push(
      lrclibGet(
        `/api/get?${query({
          track_name: track,
          artist_name: artist,
          duration: Math.round(duration).toString()
        })}`
      ).then((r) => ({ ...r, list: [] as LrcTrack[] }))
    );
    requests.push(
      lrclibSearch(
        `/api/search?${query({ track_name: track, artist_name: artist })}`
      ).then((r) => ({ track: null, ...r }))
    );
  }
  requests.push(
    lrclibSearch(
      `/api/search?${query({ q: artist !== '' ? `${artist} ${track}` : track })}`
    ).then((r) => ({ track: null, ...r }))
  );

  const replies = await Promise.all(requests);
  if (replies.every((r) => !r.reachable)) {
    return {
      found: false,
      reason: 'could not reach the lyrics service — check your connection',
      debug
    };
  }

  // Merge, deduplicated by LRCLIB id: the same song uploaded several times
  // must not be judged twice. Entries without an id are kept aside.
  const byId = new Map<number, LrcTrack>();
  const withoutId: LrcTrack[] = [];
  for (const reply of replies) {
    const entries = reply.track !== null ? [reply.track, ...reply.list] : reply.list;
    for (const entry of entries) {
      if (entry.id !== undefined) {
        byId.set(entry.id, entry);
      } else {
        withoutId.push(entry);
      }
    }
  }
  const candidates = [...byId.values(), ...withoutId];
  debug.candidates = candidates.length;
  const found = pickBest(candidates, duration, { track, artist, album });
  if (found === null || typeof found.syncedLyrics !== 'string') {
    return { found: false, reason: 'no synchronized lyrics found for this track', debug };
  }
  debug.match = {
    entryId: found.id,
    trackName: found.trackName,
    artistName: found.artistName,
    albumName: found.albumName ?? null,
    entryDuration: found.duration,
    wordSync: hasWordSync(found),
    coverage: lrcEnd(found.syncedLyrics) / Math.max(1, duration)
  };

  // The picked entry sets the timeline. When it carries no per-word timings,
  // borrow those of another entry of the same song and move them onto this
  // montage: the audio being played wins over the entry's own edit.
  let lines = entryLines(found, duration, cfg);
  // The entry that sets the timeline may carry line timings only, while another
  // entry of the same song is word-by-word: borrow those and move them onto
  // this montage (the audio being played wins over the entry's own edit).
  if (cfg.wordSync.enabled && !lines.some((line) => line.wordTimes !== undefined)) {
    const sibling = wordSibling(candidates, found, duration, { track, artist, album });
    if (sibling !== null) {
      const moved = shiftLines(entryLines(sibling.entry, duration, cfg), sibling.shift, duration);
      if (moved.some((line) => line.wordTimes !== undefined)) {
        lines = moved;
        debug.match.wordSync = true;
        debug.match.wordShift = sibling.shift;
        debug.match.wordEntryId = sibling.entry.id;
      }
    }
  }
  if (lines.length === 0) {
    return { found: false, reason: 'the lyrics found are not synchronized', debug };
  }
  detectChorus(lines, cfg);
  return { found: true, lyrics: { lines }, debug };
}
