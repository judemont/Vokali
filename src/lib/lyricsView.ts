/**
 * LYRICS VIEW — the karaoke state at instant t, DOM-free.
 *
 * Single source of truth for the word math. The Svelte overlay applies it to
 * CSS variables; the video exporter paints the very same numbers on a canvas.
 * The exported video therefore shows exactly what the screen shows: same
 * cues, same pops, same flash offsets.
 *
 * This module owns the cursor logic that used to live in Lyrics.svelte:
 * which line is displayed, which word is revealed, the deterministic flash
 * positions, the entrance clock. It performs no DOM access at all and never
 * allocates per frame (one persistent frame object is filled in place).
 *
 * The DOM side keeps what is genuinely layout: text measurement (fit) and
 * the CSS entrance animation. The canvas side re-implements only the paint.
 */

import type { LyricsMotionConfig } from './config';
import type { LyricLine } from './lyrics';
import type { LineMotion, LyricMode, WordCue } from './motion';

/** The state of one displayed word (vis = opacity, hit = pop, fl = flash). */
export interface WordState {
  /** 0..1 — readable shadow when unsung, rising once sung. */
  vis: number;
  /** 0..1 — impulse of the drop (renderer sizes the pop with it). */
  hit: number;
  /** 0..1 — flash intensity (white halo + offset burst). */
  fl: number;
  /** Horizontal offset, in vh. */
  tx: number;
  /** Vertical offset, in vh. */
  ty: number;
}

/** Everything the renderer needs to paint one karaoke frame. */
export interface LyricFrame {
  /** Index of the displayed line, -1 during an instrumental silence. */
  lineIndex: number;
  mode: LyricMode;
  chorus: boolean;
  /** Words of the line (the layout input, used to size slam lines). */
  words: string[];
  /** What is displayed at t: the whole line, or one word in slam mode. */
  slots: string[];
  /** Small context line under the main text. */
  subText: string;
  /** Size factor of the line (energy at its start + chorus bonus). */
  boost: number;
  /** Current word in slam mode. */
  slamWord: number;
  /** Bumped whenever `slots` or `subText` change (the DOM must re-render). */
  version: number;
  /** Seconds since the line appeared (drives the entrance animation). */
  lineAge: number;
  /**
   * One state per displayed slot, in order. Sparse by construction: a slot
   * with no cue (grid shorter than the sentence) stays `undefined`.
   */
  states: (WordState | undefined)[];
}

/** Deterministic hash 0..1: same word = same flash position, every play. */
export function hash2(a: number, b: number): number {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Fallback staging: the words spread evenly over the line (classic karaoke).
 * Used when the staging is missing — the lyrics stay readable and
 * synchronized, never frozen.
 */
export function evenMotion(line: LyricLine, count: number): LineMotion {
  const span = Math.max(0.3, line.end - line.time);
  const n = Math.max(1, count);
  const cues: WordCue[] = [];
  for (let k = 0; k < n; k++) {
    cues.push({ time: line.time + (span * k) / n, strength: 0.5 });
  }
  return { mode: 'flow', cues };
}

/**
 * Longest a line with word timings may stay on screen. Sung phrases last 1.7 s
 * on average and never exceed 9.3 s across a full library, so anything longer
 * is a bad timestamp in the lyrics file.
 */
const WORD_LINE_CAP_S = 10;

export class LyricsView {
  private readonly lines: readonly LyricLine[];
  private readonly motion: readonly (LineMotion | undefined)[];
  private readonly cfg: LyricsMotionConfig;
  private readonly getEnergy: (t: number) => number;
  private readonly getBass: (t: number) => number;

  // ── cursors (same seek semantics as the old component code) ──────────────
  private cursor = 0;
  private slamWord = 0;
  private wordCursor = 0;

  // ── state of the displayed line ─────────────────────────────────────────
  private idx = -1;
  private mode: LyricMode = 'flow';
  private chorus = false;
  private boost = 1;
  private words: string[] = [];
  private slots: string[] = [];
  private subText = '';
  private lineMotion: LineMotion = { mode: 'flow', cues: [] };
  private version = 0;

  /** Words that go into flash, and their own offset (deterministic). */
  private readonly wordFlash = new Uint8Array(64);
  private readonly wordJX = new Float32Array(64);
  private readonly wordJY = new Float32Array(64);

  /** The frame object handed out — reused, never reallocated. */
  private readonly frame: LyricFrame & { states: (WordState | undefined)[] } = {
    lineIndex: -1,
    mode: 'flow',
    chorus: false,
    words: [],
    slots: [],
    subText: '',
    boost: 1,
    slamWord: 0,
    version: 0,
    lineAge: 0,
    states: []
  };
  private readonly statePool: WordState[] = [];

  constructor(
    lines: readonly LyricLine[],
    motion: readonly (LineMotion | undefined)[],
    cfg: LyricsMotionConfig,
    getEnergy: (t: number) => number,
    getBass: (t: number) => number
  ) {
    this.lines = lines;
    this.motion = motion;
    this.cfg = cfg;
    this.getEnergy = getEnergy;
    this.getBass = getBass;
    for (let k = 0; k < 64; k++) {
      this.statePool.push({ vis: 0.3, hit: 0, fl: 0, tx: 0, ty: 0 });
    }
  }

  /**
   * Until when a line stays on screen. The raw `end` is the next line's
   * start, so without this a 20 s instrumental bridge would keep the last
   * sung line frozen until the next one. With word-sync the line leaves
   * shortly after its last word; without it, after `maxLineSeconds`.
   *
   * The word-by-word cap guards against sloppy files: a line is sung in 1.7 s
   * on average and 5.2 s at the 99th percentile (3174 lines measured, the
   * worst at 9.3 s), so a line claiming to still be sung 10 s in is a bad
   * timestamp, not a long phrase — and leaving it on screen through the
   * instrumental is exactly what this method exists to prevent.
   */
  private visibleEnd(line: LyricLine): number {
    const wordTimes = line.wordTimes;
    if (wordTimes && wordTimes.length > 0) {
      const lastWord = wordTimes[wordTimes.length - 1] ?? line.time;
      const hold = Math.max(line.time + 1.0, lastWord + this.cfg.lineHoldSeconds);
      return Math.min(line.end, Math.min(hold, line.time + WORD_LINE_CAP_S));
    }
    return Math.min(line.end, line.time + this.cfg.maxLineSeconds);
  }

  /** Index of the line displayed at time t (-1 during an instrumental silence). */
  private findLine(t: number): number {
    if (this.cursor > 0 && t < this.lines[this.cursor - 1].time) {this.cursor = 0;} // backward seek
    while (this.cursor < this.lines.length && this.lines[this.cursor].time <= t) {this.cursor++;}
    const i = this.cursor - 1;
    if (i < 0) {return -1;}
    return t <= this.visibleEnd(this.lines[i]) ? i : -1;
  }

  /**
   * Decides which words of the line go into flash: the strong hits and one
   * word out of N (to keep a rhythm even in the calm passages).
   */
  private prepareWords(): void {
    const m = this.lineMotion;
    const n = Math.min(this.words.length, 64);
    for (let k = 0; k < n; k++) {
      const cue = m.cues.at(k);
      const strong = cue !== undefined && cue.strength >= this.cfg.flash.minStrength;
      const everyN = this.cfg.flash.everyN > 0 && k > 0 && k % this.cfg.flash.everyN === 0;
      this.wordFlash[k] = strong || everyN ? 1 : 0;
      this.wordJX[k] = hash2(this.idx * 31 + 7, k * 17 + 3) * 2 - 1;
      this.wordJY[k] = hash2(this.idx * 13 + 11, k * 29 + 5) * 2 - 1;
    }
  }

  /**
   * Flash intensity of a word: full during `holdSeconds` (the word drops and
   * stays at its maximum for a moment), then decays over `decay` seconds.
   */
  private flashAmount(k: number, age: number): number {
    if (this.wordFlash[k] === 0) {return 0;}
    const hold = Math.max(0, this.cfg.flash.holdSeconds);
    if (age < hold) {return 1;}
    return Math.exp(-(age - hold) / Math.max(0.04, this.cfg.flash.decay));
  }

  /**
   * Offset of a flash word, in vh: burst that decays, plus the rest position
   * `rest` (0 = center, 1 = stays at the full offset).
   */
  private wordOffset(k: number, fl: number, rest: number): [number, number] {
    const gain = (rest + (1 - rest) * fl) * this.cfg.flash.offset;
    return [gain * this.wordJX[k] * this.cfg.flash.offsetX, gain * this.wordJY[k]];
  }

  /** Recomputes what is displayed (whole line, or one word in slam mode). */
  private applySlots(): void {
    if (this.mode !== 'slam') {
      this.slots = this.words;
      this.subText = this.lines[this.idx + 1]?.text ?? '';
      return;
    }
    const word = this.words.at(this.slamWord);
    this.slots = word === undefined ? [] : [word];
    // In slam, the small line announces the rest of the sentence (then the next).
    const rest = this.words.slice(this.slamWord + 1).join(' ');
    this.subText = rest !== '' ? rest : (this.lines[this.idx + 1]?.text ?? '');
  }

  private showLine(i: number): void {
    this.idx = i;
    if (i < 0) {
      this.words = [];
      this.slots = [];
      this.subText = '';
      this.chorus = false;
      this.slamWord = 0;
      this.wordCursor = 0;
      // Clearing the screen IS a change of what is displayed: consumers refresh
      // their copy of `slots` from this counter, so it has to move here too,
      // or the last line stays painted through the whole instrumental.
      this.version++;
      return;
    }
    const line = this.lines[i];
    this.words = line.text.split(/\s+/).filter((w) => w !== '');
    this.lineMotion = this.motion[i] ?? evenMotion(line, this.words.length);
    this.mode = this.lineMotion.mode;
    this.chorus = line.chorus;
    // Line size: musical energy at its instant + chorus bonus.
    this.boost = 1 + 0.22 * this.getEnergy(line.time) + (line.chorus ? 0.12 : 0);
    this.slamWord = 0;
    this.wordCursor = 0;
    this.applySlots();
    this.prepareWords();
    this.version++;
  }

  /** flow / punch: the whole line lights up word by word. */
  private fillStates(t: number, lineEnd: number, m: LineMotion, bass: number): void {
    const cfg = this.cfg;
    const ghost = this.mode === 'punch' ? cfg.punch.ghost : cfg.flow.ghost;
    const decay = this.mode === 'punch' ? cfg.punch.decay : cfg.flow.decay;
    const n = Math.min(this.slots.length, m.cues.length);
    for (let k = 0; k < n; k++) {
      const cue = m.cues[k];
      const nextT = m.cues[k + 1]?.time ?? lineEnd;
      const span = Math.max(0.12, nextT - cue.time);
      const painted = clamp01((t - cue.time) / span);
      const lit = t >= cue.time;
      const s = this.statePool[k];
      // An unsung word stays a readable shadow; sung, it rises fast.
      s.vis = lit ? ghost + (1 - ghost) * (0.45 + 0.55 * painted) : ghost;
      // The pop: impulse that decays, sized by the hit + the bass.
      s.hit = lit
        ? Math.exp(-(t - cue.time) / Math.max(0.05, decay)) *
          (0.45 + 0.55 * cue.strength) *
          (0.6 + 0.4 * bass)
        : 0;
      // Flash: size burst + halo, and an offset that decays back to center.
      const fl = lit ? this.flashAmount(k, t - cue.time) : 0;
      s.fl = fl;
      if (cfg.flash.offsetInPunch) {
        const [tx, ty] = this.wordOffset(k, fl, 0);
        s.tx = tx;
        s.ty = ty;
      } else {
        s.tx = 0;
        s.ty = 0;
      }
    }
    this.frame.states.length = n;
    for (let k = 0; k < n; k++) {this.frame.states[k] = this.statePool[k];}
  }

  /** slam: a single word on screen, it drops on the bass then decays. */
  private slamStates(t: number, m: LineMotion, bass: number): void {
    const cues = m.cues;
    if (cues.length === 0) {return;}
    if (this.wordCursor > 0 && t < cues[this.wordCursor - 1].time) {this.wordCursor = 0;} // backward seek
    while (this.wordCursor < cues.length && cues[this.wordCursor].time <= t) {this.wordCursor++;}
    const k = Math.max(0, this.wordCursor - 1);
    if (k !== this.slamWord) {
      this.slamWord = k;
      this.applySlots();
      this.version++;
    }
    const cue = cues[k];
    const age = Math.max(0, t - cue.time);
    const s = this.statePool[0];
    s.vis = 1;
    s.hit =
      Math.exp(-age / Math.max(0.05, this.cfg.slam.decay)) *
      (0.45 + 0.55 * cue.strength) *
      (0.6 + 0.4 * bass);
    s.fl = this.flashAmount(k, age);
    // In slam the word keeps its rest position: each word drops at a
    // slightly different spot on screen (intended, it "dances").
    const [tx, ty] = this.wordOffset(k, s.fl, this.cfg.flash.restOffset);
    s.tx = tx;
    s.ty = ty;
    this.frame.states.length = 1;
    this.frame.states[0] = this.statePool[0];
  }

  /**
   * Produces the frame at karaoke time `t` (seconds, sync offset already
   * applied by the caller). Idempotent per t: safe to call from a rAF loop
   * and from a fallback interval, and re-callable at the same t by the
   * exporter (the math is pure in t, only cursors advance).
   */
  at(t: number): LyricFrame {
    const i = this.findLine(t);
    if (i !== this.idx) {this.showLine(i);}
    if (i < 0) {
      const f = this.frame;
      f.lineIndex = -1;
      f.chorus = false;
      f.words = this.words;
      f.slots = [];
      f.subText = '';
      f.slamWord = 0;
      f.lineAge = 0;
      f.states.length = 0;
      return f;
    }
    // The states first: a slam rotation updates `slots`/`version`, and the
    // frame must reflect the values of THIS instant.
    const bass = clamp01(this.getBass(t));
    if (this.mode === 'slam') {this.slamStates(t, this.lineMotion, bass);}
    else {this.fillStates(t, this.lines[i].end, this.lineMotion, bass);}
    const f = this.frame;
    f.lineIndex = i;
    f.mode = this.mode;
    f.chorus = this.chorus;
    f.words = this.words;
    f.slots = this.slots;
    f.subText = this.subText;
    f.boost = this.boost;
    f.slamWord = this.slamWord;
    f.version = this.version;
    f.lineAge = t - this.lines[i].time;
    return f;
  }
}
