/**
 * Tiny color helpers (no dependencies). Colors are treated as plain
 * 0..1 linear-ish RGB triplets; the shader does the artistic tone-mapping.
 */

export type Rgb = readonly [number, number, number];

/** Parse '#rrggbb' into 0..1 RGB. */
export function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.replace('#', ''), 16);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

/** Linear interpolation between two colors (t is NOT clamped). */
export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) {return [0, 0, l];}
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) {
    h = (g - b) / d + (g < b ? 6 : 0);
  } else if (max === g) {
    h = (b - r) / d + 2;
  } else {
    h = (r - g) / d + 4;
  }
  return [h / 6, s, l];
}

function hueToRgb(p: number, q: number, t: number): number {
  let tt = t;
  if (tt < 0) {tt += 1;}
  if (tt > 1) {tt -= 1;}
  if (tt < 1 / 6) {return p + (q - p) * 6 * tt;}
  if (tt < 1 / 2) {return q;}
  if (tt < 2 / 3) {return p + (q - p) * (2 / 3 - tt) * 6;}
  return p;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) {return [l, l, l];}
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hueToRgb(p, q, h + 1 / 3), hueToRgb(p, q, h), hueToRgb(p, q, h - 1 / 3)];
}

/** Rotate a color's hue by `degrees` (can be negative). Used for palette drift. */
export function hueShift(rgb: Rgb, degrees: number): Rgb {
  if (Math.abs(degrees) < 0.001) {return rgb;}
  const [h, s, l] = rgbToHsl(rgb);
  return hslToRgb((h + degrees / 360 + 1) % 1, s, l);
}
