/**
 * SHADERS
 *
 * The entire visual is one full-screen quad and this fragment shader — a single
 * pass on the GPU, near-zero CPU load per frame. Written in GLSL ES 1.00 so
 * the exact same source runs on both WebGL2 and the WebGL1 fallback.
 *
 * The scene, back to front:
 *   1. Background — a slow, flowing gradient field whose brightness breathes
 *      with the bass. It never fully disappears; it keeps the screen alive
 *      between beats.
 *   2. Circles — a fixed pool of additive radial gradients ("circles").
 *      Every circle belongs to a band, and its color, growth curve and decay
 *      curve are shared by ALL circles of that band. That regularity — same
 *      sound, same motion, same color — is what makes the picture feel caused
 *      by the music.
 *
 * Blending is in-shader accumulation: colors simply add up, so overlaps
 * brighten naturally (no gl blending state at all).
 *
 * Post: a soft exponential tone-map (the image can glow but can never clip
 * to pure white), optional saturation shaping, and a dash of ordered dither
 * so the dark gradients never show banding on a big TV.
 */

export interface ShaderSources {
  vertex: string;
  fragment: string;
}

export function buildShaders(poolSize: number): ShaderSources {
  // The pool size becomes a compile-time constant of the shader. Interpolation
  // only takes strings, so the GLSL integer literal is built here.
  const POOL = String(Math.max(1, Math.floor(poolSize)));

  const vertex = /* glsl */ `
// Full-screen quad: positions are the clip-space corners themselves.
// vUv is the screen in -1..1 on both axes (y up).
attribute vec2 aPos;
varying vec2 vUv;

void main() {
  vUv = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

  const fragment = /* glsl */ `
precision highp float;

varying vec2 vUv; // screen coordinates, -1..1 both axes

/* ── time & space ─────────────────────────────────────────────────── */
uniform float uTime;   // seconds of accumulated frame deltas (pauses with the tab)
uniform float uAspect; // canvas width / height

/* ── palette (current, after drift / mood crossfade) ──────────────── */
uniform vec3 uBgA;      // background gradient, deep end
uniform vec3 uBgB;      // background gradient, lifted end
uniform vec3 uColorLow;  // fixed color of the low band
uniform vec3 uColorMid;  // fixed color of the mid band
uniform vec3 uColorHigh; // fixed color of the high band

/* ── audio ────────────────────────────────────────────────────────── */
uniform float uLow;      // smoothed low band 0..1   (background breathing)
uniform float uMid;      // smoothed mid band 0..1   (mid circles' energy)
uniform float uHigh;     // smoothed high band 0..1 (high circles' energy)
uniform float uLoudness; // slow RMS envelope 0..1  (reserved for grading)
uniform float uBeat;     // kick pulse envelope, pre-scaled by strength
uniform float uFlash;    // low-band onset bloom on the background

/* ── style ────────────────────────────────────────────────────────── */
uniform int   uMirrorX;    // 1 = mirror the scene left/right
uniform int   uMirrorY;    // 1 = mirror the scene top/bottom
uniform float uBgDriftSpeed; // how fast the background field wanders
uniform float uBgScale;      // spatial scale of the background field
uniform float uBgBreath;     // how strongly bass lifts background glow
uniform float uExposure;     // global exposure (tone-mapped, never pure white)
uniform float uSaturation;   // final saturation shaping (1 = untouched)
uniform float uDither;       // anti-banding noise amplitude
uniform float uEnergyFloor;  // circle brightness when its band is silent

/* ── circle pool ──────────────────────────────────────────────────── */
// Per band: (growth seconds, fade seconds, peak opacity, falloff tightness).
uniform vec4 uBandParams[3];
// Circle centers in aspect space; x span depends on uAspect.
uniform vec2 uPos[${POOL}];
// Per circle: (radius, birth time, band 0/1/2, onset energy).
uniform vec4 uCircle[${POOL}];

/* Growth curve shared by every circle: a fast ease-out settle. All circles
   of the same band use the same curve — regularity reads as design. */
float easeOutCubic(float t) {
  return 1.0 - pow(1.0 - t, 3.0);
}

void main() {
  // Aspect-corrected position: x in -uAspect..uAspect, y in -1..1.
  vec2 p = vUv * vec2(uAspect, 1.0);

  // Mirror mode: fold space around the axes. Everything mirrors at once.
  if (uMirrorX == 1) p.x = abs(p.x);
  if (uMirrorY == 1) p.y = abs(p.y);

  /* ── 1. Background ────────────────────────────────────────────────
     Four slow waves drifting out of phase wash the two deep palette colors
     across the screen. The field breathes with the bass and blooms briefly
     on low-band onsets; with no music it settles to a quiet near-black. */
  float bt = uTime * uBgDriftSpeed;
  vec2 bp = p * uBgScale;
  float flow = sin(bp.x * 0.55 + bt * 0.90)
             + sin(bp.y * 0.72 - bt * 0.60)
             + sin((bp.x + bp.y) * 0.38 + bt * 0.43)
             + sin(length(bp) * 0.47 - bt * 0.50);
  float g = flow / 6.0 + 0.5; // 0..1
  float breath = 1.0 + uBgBreath * uLow + uFlash;
  vec3 col = mix(uBgA, uBgB, g) * breath;

  /* ── 2. Circles ────────────────────────────────────────────────────
     Every circle: grow fast (ease-out), then fade exponentially. All
     circles of a band share the curve, the falloff and the color; only
     size and position vary (size follows onset energy). */
  for (int i = 0; i < ${POOL}; i++) {
    vec4 c = uCircle[i];
    float age = uTime - c.y; // seconds since birth
    float band = c.z;        // 0 = low, 1 = mid, 2 = high

    // Per-band parameters & color. (GLSL ES 1.0 only allows constant
    // indices into uniform arrays, hence the literal-index ternaries.)
    vec4 prm  = band < 0.5 ? uBandParams[0] : (band < 1.5 ? uBandParams[1] : uBandParams[2]);
    vec3 tint = band < 0.5 ? uColorLow    : (band < 1.5 ? uColorMid    : uColorHigh);

    // Decay first: circles long dead cost one exp() and skip the rest.
    float fade = exp(-age / prm.y);
    if (fade < 0.003) continue;

    float grow = easeOutCubic(clamp(age / prm.x, 0.0, 1.0));
    float r = max(c.x * grow, 0.0001); // guard against div-by-zero on frame 1

    // Soft radial gradient: bright core, exponential falloff to the edge.
    float d = length(p - uPos[i]) / r;
    float glow = exp(-d * d * prm.w);

    // Living circles breathe with their band's continuous energy, so even
    // between onsets the picture follows the music, and every kick pulses
    // the brightness of everything alive at once.
    float bandEnergy = band < 0.5 ? uLow : (band < 1.5 ? uMid : uHigh);
    float alpha = prm.z * fade * mix(uEnergyFloor, 1.0, bandEnergy);
    alpha *= 1.0 + uBeat;

    col += tint * (glow * alpha); // additive: overlaps brighten naturally
  }

  /* ── 3. Grade ────────────────────────────────────────────────────── */
  // Soft tone map: brightness approaches but never reaches pure white.
  col = 1.0 - exp(-col * uExposure);

  // Saturation shaping. mix() does not clamp, so values above 1.0 push
  // color back in where bright overlaps would otherwise wash toward white.
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(lum), col, uSaturation);

  // Ordered (interleaved-gradient) dither: kills banding in dark gradients.
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  col += (n - 0.5) * uDither;

  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`;

  return { vertex, fragment };
}
