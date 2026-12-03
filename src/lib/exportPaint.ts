/**
 * EXPORT PAINT — the karaoke overlay drawn on a canvas.
 *
 * A faithful canvas reproduction of what Lyrics.svelte shows on screen: same
 * numbers (they come from the shared LyricsView), same sizes (the vw/vh/clamp
 * of the CSS, resolved for the export resolution), same glows, same entrance
 * easing.
 *
 * The one deliberate difference is HOW it paints: a blurred text shadow
 * costs the same as several plain glyph passes, and a 24 fps export cannot
 * afford that per frame. So each word is baked ONCE per line into a sprite
 * (its glows included), and every frame is nothing but transformed
 * drawImage calls. Visually identical, an order of magnitude cheaper.
 *
 * Also invisible at export resolution: letter-spacing (0.005 em) is skipped,
 * and the flash halo keeps its maximum blur radius while only its alpha
 * follows the flash (the CSS grows the radius with the flash).
 */

import type { LyricsMotionConfig } from './config';
import type { LyricFrame } from './lyricsView';
import type { LyricMode } from './motion';

/** The app's font stack (app.css) — the canvas must paint the same glyphs. */
const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
/** CSS pixel size of one rem, as in the live overlay. */
const REM = 16;
/** Duration of the line entrance, in seconds (CSS `line-enter`). */
const ENTER_SECONDS = 0.42;
/** Baked sprites per line before the cache is dropped (a line has ~20). */
const CACHE_LIMIT = 96;

interface Glow {
  color: string;
  blur: number;
  dy: number;
}

/** A word baked with its glows, plus the white flash halo on the side. */
interface WordSprite {
  /** The word + its purple glows + the white text, ready to draw. */
  body: HTMLCanvasElement;
  /** The white flash halo alone (no text core), drawn under `body`. */
  halo: HTMLCanvasElement | null;
  /** Unscaled text width — the layout uses it. */
  width: number;
  /** Padding baked around the glyphs (room for the blurs). */
  pad: number;
  /** Y of the glyph center inside the sprite (drawImage aligns on it). */
  midY: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** cubic-bezier(0.22, 1, 0.36, 1) — the entrance easing of the CSS. */
function easeOutQuintish(t: number): number {
  // A near-identical, closed form of the bezier (error < 0.01 on 0..1).
  return 1 - Math.pow(1 - t, 3.2);
}

function font(weight: number, px: number): string {
  return String(weight) + ' ' + String(px) + 'px ' + FONT_STACK;
}

/** Base font size of the main line: clamp(2rem, 7vw, 5.2rem). */
function baseSize(vwPx: number): number {
  return clamp(7 * vwPx, 2 * REM, 5.2 * REM);
}

/** Readability floor of the main line: clamp(1.15rem, 2.6vw, 2.1rem). */
function minSize(vwPx: number): number {
  return clamp(2.6 * vwPx, 1.15 * REM, 2.1 * REM);
}

/** The glows under the main text, per mode and chorus flag (same as the CSS). */
function glowsFor(mode: LyricMode, chorus: boolean, fontPx: number): Glow[] {
  if (mode === 'slam') {
    return [
      { color: 'rgba(192, 38, 211, 0.6)', blur: 40, dy: 4 },
      { color: 'rgba(124, 58, 237, 0.5)', blur: 90, dy: 0 }
    ];
  }
  if (mode === 'punch') {
    return [{ color: 'rgba(196, 181, 253, 0.35)', blur: 0.35 * fontPx, dy: 0 }];
  }
  if (chorus) {
    return [
      { color: 'rgba(192, 38, 211, 0.85)', blur: 22, dy: 2 },
      { color: 'rgba(124, 58, 237, 0.45)', blur: 64, dy: 0 }
    ];
  }
  return [{ color: 'rgba(124, 58, 237, 0.55)', blur: 24, dy: 2 }];
}

/**
 * The sprite cache: one entry per word of the current line. A blur costs the
 * same as several glyph passes, so we pay it once per line instead of once
 * per frame. The cache dies with the line (memory stays bounded).
 */
let cacheLine = -2;
let cacheFontPx = 0;
let cacheMode: LyricMode = 'flow';
let cacheChorus = false;
const cache = new Map<string, WordSprite>();

/** Either 2D context: the export paints on an OffscreenCanvas, the sprites on
 * a detached element — both expose the same drawing API. */
type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Measures text without a live canvas: one shared scratch context. */
let scratch: CanvasRenderingContext2D | null = null;
function scratchCtx(): CanvasRenderingContext2D | null {
  if (!scratch) {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    scratch = canvas.getContext('2d');
  }
  return scratch;
}

/** Bakes one word (glows + text) and its flash halo. */
function bakeWord(word: string, fontPx: number, glows: readonly Glow[], flash: boolean): WordSprite {
  const measure = scratchCtx();
  const midY0 = 0;
  if (!measure) {
    return { body: document.createElement('canvas'), halo: null, width: 0, pad: 0, midY: midY0 };
  }
  const f = font(600, fontPx);
  measure.font = f;
  const width = Math.max(1, measure.measureText(word).width);
  const maxBlur = glows.reduce((m, g) => Math.max(m, g.blur), 0);
  const maxDy = glows.reduce((m, g) => Math.max(m, Math.abs(g.dy)), 0);
  const pad = Math.ceil(maxBlur * 1.6 + maxDy + 4);
  const midY = pad + fontPx * 0.7;

  // Body: the glow passes paint under the final white glyphs (canvas draws
  // one shadow at a time, so each glow is a colored pass the last white
  // pass covers — only the blur survives).
  const body = document.createElement('canvas');
  body.width = Math.ceil(width) + pad * 2;
  body.height = Math.ceil(fontPx * 1.4) + pad * 2;
  const b = body.getContext('2d');
  if (!b) {
    return { body, halo: null, width, pad, midY };
  }
  b.font = f;
  b.textAlign = 'left';
  b.textBaseline = 'middle';
  for (const g of glows) {
    b.shadowColor = g.color;
    b.shadowBlur = g.blur;
    b.shadowOffsetY = g.dy;
    b.fillStyle = g.color;
    b.fillText(word, pad, midY);
  }
  b.shadowColor = 'transparent';
  b.shadowBlur = 0;
  b.shadowOffsetY = 0;
  b.fillStyle = '#ffffff';
  b.fillText(word, pad, midY);

  // Halo: the white flash ring, WITHOUT the text core. Baked at the flash's
  // maximum radius; per frame only its alpha follows the flash.
  let halo: HTMLCanvasElement | null = null;
  if (flash) {
    halo = document.createElement('canvas');
    halo.width = body.width;
    halo.height = body.height;
    const h = halo.getContext('2d');
    if (h) {
      h.font = f;
      h.textAlign = 'left';
      h.textBaseline = 'middle';
      h.shadowColor = '#ffffff';
      h.shadowBlur = 0.45 * fontPx;
      h.fillStyle = '#ffffff';
      h.fillText(word, pad, midY);
      // Punch the core out: only the blurred ring remains.
      h.globalCompositeOperation = 'destination-out';
      h.shadowBlur = 0;
      h.fillText(word, pad, midY);
    }
  }
  return { body, halo, width, pad, midY };
}

/** The sprite of a word of the current line (baked on first use). */
function wordSprite(
  word: string,
  fontPx: number,
  mode: LyricMode,
  chorus: boolean,
  flash: boolean
): WordSprite {
  const baked = cache.get(word);
  if (baked) {return baked;}
  const sprite = bakeWord(word, fontPx, glowsFor(mode, chorus, fontPx), flash);
  if (cache.size >= CACHE_LIMIT) {cache.clear();}
  cache.set(word, sprite);
  return sprite;
}

/**
 * Paints one karaoke frame onto the export canvas. `frame` comes from the
 * shared LyricsView at (audio time − sync offset), exactly like the screen.
 */
export function drawLyricFrame(
  ctx: Context2D,
  frame: LyricFrame,
  width: number,
  height: number,
  cfg: LyricsMotionConfig
): void {
  if (frame.lineIndex < 0 || frame.slots.length === 0) {
    return; // instrumental silence: the art alone fills the frame
  }
  const vwPx = width / 100;
  const vhPx = height / 100;
  const mode = frame.mode;
  const chorus = frame.chorus;

  // New line: the sprites of the previous one are useless (and heavy).
  if (frame.lineIndex !== cacheLine) {
    cache.clear();
    cacheLine = frame.lineIndex;
    cacheFontPx = 0;
  }

  // ── size: the same fit math as the DOM overlay (measure, then clamp) ──
  const base = baseSize(vwPx);
  const boost = frame.boost;
  const measure = scratchCtx();
  if (!measure) {return;}
  measure.font = font(600, base);
  let natural = 0;
  if (mode === 'slam') {
    // The size locks onto the widest word of the whole line.
    for (const word of frame.words) {
      natural = Math.max(natural, measure.measureText(word).width);
    }
  } else {
    natural = measure.measureText(frame.slots.join(' ')).width;
  }
  const headroom = mode === 'slam' ? 1 + Math.max(0, cfg.flash.scale) : 1;
  const offsetPx = cfg.flash.offset * cfg.flash.offsetX * vhPx;
  const maxW = (width * 0.9 * 0.96 - offsetPx * 2) / headroom;
  const fit =
    natural > 0
      ? Math.min(mode === 'slam' ? cfg.slam.maxScale : 1, Math.max(0.08, maxW / (natural * boost)))
      : 1;
  const fontPx = Math.max(minSize(vwPx), base * boost * fit);
  const lineH = fontPx * 1.14;
  // A size or mood change invalidates the baked sprites (slam sizing moves
  // between lines, boost changes with the energy — never mid-line).
  if (fontPx !== cacheFontPx || mode !== cacheMode || chorus !== cacheChorus) {
    cache.clear();
    cacheFontPx = fontPx;
    cacheMode = mode;
    cacheChorus = chorus;
  }

  // ── layout: main line + the small context line under it, both centered ──
  const subPx =
    mode === 'slam'
      ? clamp(2.3 * vwPx, 0.95 * REM, 1.6 * REM)
      : clamp(2.1 * vwPx, 0.9 * REM, 1.35 * REM);
  const gap = 1.4 * REM;
  const hasSub = frame.subText !== '';
  const blockH = lineH + (hasSub ? gap + subPx * 1.2 : 0);
  const topY = (height - blockH) / 2;
  const centerY = topY + lineH / 2;

  // Entrance: same clock as the CSS animation (420 ms from the line start).
  const enter = easeOutQuintish(clamp(frame.lineAge / ENTER_SECONDS, 0, 1));
  const lineAlpha = enter;
  const lift = 18 * (1 - enter); // translateY(18px → 0)
  const lineScale = 0.985 + 0.015 * enter;

  // Word layout: the sprites carry their own baked widths.
  const sprites = frame.slots.map((word) =>
    wordSprite(word, fontPx, mode, chorus, mode !== 'flow')
  );
  const [pop, flashScale] =
    mode === 'slam'
      ? [cfg.slam.pop, cfg.flash.scale]
      : mode === 'punch'
        ? [cfg.punch.pop, cfg.flash.scale * 0.4]
        : [cfg.flow.pop, 0];
  // The space between words, measured at the final size.
  ctx.font = font(600, fontPx);
  const space = ctx.measureText(' ').width;
  const total =
    sprites.reduce((a, s) => a + s.width, 0) + space * Math.max(0, sprites.length - 1);
  let left = (width - total) / 2;

  for (let k = 0; k < sprites.length; k++) {
    const s = sprites[k];
    const state = frame.states[k];
    const vis = state ? state.vis : mode === 'punch' ? cfg.punch.ghost : cfg.flow.ghost;
    const fl = state ? state.fl : 0;

    ctx.save();
    // Transform: entrance (whole line) then the word's own offset + pop.
    // transform-origin: 50% 80% of the word box.
    const originX = left + s.width / 2;
    const originY = centerY + 0.3 * lineH;
    ctx.translate(originX, originY + lift);
    ctx.scale(lineScale, lineScale);
    ctx.translate(state ? state.tx * vhPx : 0, state ? state.ty * vhPx : 0);
    const sc = 1 + (state ? state.hit * pop + fl * flashScale : 0);
    ctx.scale(sc, sc);
    ctx.globalAlpha = clamp(lineAlpha * vis, 0, 1);
    // Flash halo first (under the text), its alpha following the flash.
    if (s.halo) {
      ctx.globalAlpha = clamp(lineAlpha * vis * fl * cfg.flash.glow, 0, 1);
      ctx.drawImage(s.halo, -s.width / 2 - s.pad, -0.3 * lineH - s.midY);
      ctx.globalAlpha = clamp(lineAlpha * vis, 0, 1);
    }
    ctx.drawImage(s.body, -s.width / 2 - s.pad, -0.3 * lineH - s.midY);
    ctx.restore();

    left += s.width + space;
  }

  // ── the small context line (baked too: it carries a shadow) ──
  if (hasSub) {
    const sub = bakeSub(frame.subText, subPx);
    if (sub) {
      ctx.save();
      ctx.globalAlpha = mode === 'slam' ? 0.28 : 0.35;
      ctx.drawImage(
        sub.body,
        width / 2 - sub.width / 2 - sub.pad,
        topY + lineH + gap + subPx * 0.6 - sub.midY
      );
      ctx.restore();
    }
  }
}

/** The context line baked once per line (keyed by text in the same cache). */
interface SubSprite {
  body: HTMLCanvasElement;
  width: number;
  pad: number;
  midY: number;
}

function bakeSub(text: string, subPx: number): SubSprite | null {
  const key = '\u0000sub\u0000' + text;
  const baked = cache.get(key);
  if (baked) {
    return { body: baked.body, width: baked.width, pad: baked.pad, midY: baked.midY };
  }
  const measure = scratchCtx();
  if (!measure) {return null;}
  const f = font(300, subPx);
  measure.font = f;
  const width = Math.max(1, measure.measureText(text).width);
  const pad = Math.ceil(12 * 1.6 + 2 + 4);
  const midY = pad + subPx * 0.7;
  const body = document.createElement('canvas');
  body.width = Math.ceil(width) + pad * 2;
  body.height = Math.ceil(subPx * 1.4) + pad * 2;
  const b = body.getContext('2d');
  if (!b) {return null;}
  b.font = f;
  b.textAlign = 'left';
  b.textBaseline = 'middle';
  b.shadowColor = 'rgba(5, 5, 8, 0.9)';
  b.shadowBlur = 12;
  b.shadowOffsetY = 2;
  b.fillStyle = '#ffffff';
  b.fillText(text, pad, midY);
  if (cache.size >= CACHE_LIMIT) {cache.clear();}
  cache.set(key, { body, halo: null, width, pad, midY });
  return { body, width, pad, midY };
}
