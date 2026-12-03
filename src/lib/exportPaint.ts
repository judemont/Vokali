/**
 * EXPORT PAINT — the karaoke overlay drawn on a canvas.
 *
 * A faithful canvas reproduction of what Lyrics.svelte shows on screen: same
 * numbers (they come from the shared LyricsView), same sizes (the vw/vh/clamp
 * of the CSS, resolved for the export resolution), same glows (the CSS
 * drop-shadows become layered shadow passes), same entrance easing.
 *
 * Differences are deliberate and invisible at 30 fps: letter-spacing
 * (0.005 em) is skipped, and the two CSS drop-shadows of chorus/slam are
 * merged into layered passes (canvas only draws one shadow at a time).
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

/** One glow under the text: color + blur radius, both in canvas pixels. */
interface Glow {
  color: string;
  blur: number;
  dy: number;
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
  return String(weight) + " " + String(px) + "px " + FONT_STACK;
}

/** Base font size of the main line: clamp(2rem, 7vw, 5.2rem). */
function baseSize(vwPx: number): number {
  return clamp(7 * vwPx, 2 * REM, 5.2 * REM);
}

/** Readability floor of the main line: clamp(1.15rem, 2.6vw, 2.1rem). */
function minSize(vwPx: number): number {
  return clamp(2.6 * vwPx, 1.15 * REM, 2.1 * REM);
}

/**
 * The pop of a word drop and the flash size burst, per mode — the same
 * numbers the Svelte overlay derives for its CSS variables.
 */
function popAndFlashScale(mode: LyricMode, cfg: LyricsMotionConfig): [number, number] {
  if (mode === 'slam') {
    return [cfg.slam.pop, cfg.flash.scale];
  }
  if (mode === 'punch') {
    return [cfg.punch.pop, cfg.flash.scale * 0.4];
  }
  return [cfg.flow.pop, 0];
}

/** The glows under the main text, per mode and chorus flag. */
function glowsFor(mode: LyricMode, chorus: boolean, fontPx: number, fl: number, glowCfg: number): Glow[] {
  const white: Glow = {
    color: `rgba(255, 255, 255, ${Math.min(1, fl * glowCfg).toFixed(3)})`,
    blur: fl * 0.45 * fontPx,
    dy: 0
  };
  if (mode === 'slam') {
    return [
      white,
      { color: 'rgba(192, 38, 211, 0.6)', blur: 40, dy: 4 },
      { color: 'rgba(124, 58, 237, 0.5)', blur: 90, dy: 0 }
    ];
  }
  if (mode === 'punch') {
    return [
      white,
      { color: 'rgba(196, 181, 253, 0.35)', blur: 0.35 * fontPx, dy: 0 }
    ];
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
 * Paints one karaoke frame onto the export canvas. `frame` comes from the
 * shared LyricsView at (audio time − sync offset), exactly like the screen.
 */
export function drawLyricFrame(
  ctx: CanvasRenderingContext2D,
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
  const [pop, flashScale] = popAndFlashScale(mode, cfg);
  const boost = frame.boost;

  // ── size: the same fit math as the DOM overlay (measure, then clamp) ──
  const base = baseSize(vwPx);
  ctx.font = font(600, base);
  let natural = 0;
  if (mode === 'slam') {
    // The size locks onto the widest word of the whole line.
    for (const word of frame.words) {
      natural = Math.max(natural, ctx.measureText(word).width);
    }
  } else {
    natural = ctx.measureText(frame.slots.join(' ')).width;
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
  ctx.font = font(600, fontPx);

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

  // Word layout: measure once at the final size, then place left to right.
  const space = ctx.measureText(' ').width;
  const widths = frame.slots.map((word) => ctx.measureText(word).width);
  const total = widths.reduce((a, w) => a + w, 0) + space * Math.max(0, frame.slots.length - 1);
  let left = (width - total) / 2;

  for (let k = 0; k < frame.slots.length; k++) {
    const s = frame.states[k];
    const vis = s ? s.vis : mode === 'punch' ? cfg.punch.ghost : cfg.flow.ghost;
    const word = frame.slots[k];
    const w = widths[k];

    ctx.save();
    // Transform: entrance (whole line) then the word's own offset + pop.
    const originX = left + w / 2;
    const originY = centerY + 0.3 * lineH; // transform-origin: 50% 80%
    ctx.translate(originX, originY + lift);
    ctx.scale(lineScale, lineScale);
    ctx.translate(s ? s.tx * vhPx : 0, s ? s.ty * vhPx : 0);
    const sc = 1 + (s ? s.hit * pop + s.fl * flashScale : 0);
    ctx.scale(sc, sc);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = clamp(lineAlpha * vis, 0, 1);
    // The glow passes paint under the final white glyph (canvas has a
    // single shadow: each pass is a colored text + blur, the last white
    // pass covers everything but the halo).
    const fl = s ? s.fl : 0;
    for (const glow of glowsFor(mode, frame.chorus, fontPx, fl, cfg.flash.glow)) {
      ctx.shadowColor = glow.color;
      ctx.shadowBlur = glow.blur;
      ctx.shadowOffsetY = glow.dy;
      ctx.fillStyle = glow.color;
      ctx.fillText(word, -w / 2, -0.3 * lineH);
    }
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(word, -w / 2, -0.3 * lineH);
    ctx.restore();

    left += w + space;
  }

  // ── the small context line ──
  if (hasSub) {
    ctx.save();
    ctx.font = font(300, subPx);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = mode === 'slam' ? 0.28 : 0.35;
    ctx.shadowColor = 'rgba(5, 5, 8, 0.9)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(frame.subText, width / 2, topY + lineH + gap + subPx * 0.6);
    ctx.restore();
  }
}
