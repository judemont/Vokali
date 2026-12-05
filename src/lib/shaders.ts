/**
 * SHADERS
 *
 * The entire visual is one full-screen quad and this fragment shader — a single
 * pass on the GPU, near-zero CPU load per frame. Written in GLSL ES 1.00 so
 * the exact same source runs on both WebGL2 and the WebGL1 fallback.
 *
 * The scene, back to front:
 *   0. Space — the whole frame can be warped by the bass, zoomed on the beat
 *      and folded into kaleidoscope sectors. Everything below happens in the
 *      warped space, so one distortion moves the entire picture together.
 *   1. Background — a slow, flowing gradient field whose brightness breathes
 *      with the bass, with a wave band riding the low end. It never fully
 *      disappears; it keeps the screen alive between beats.
 *   2. Circles — a fixed pool of additive radial gradients (\"circles\"). Every
 *      circle belongs to a band, and its color, growth curve and decay curve
 *      are shared by ALL circles of that band. That regularity — same sound,
 *      same motion, same color — is what makes the picture feel caused by the
 *      music. A circle can also be a particle burst (a ring of dots thrown
 *      from the center) or confetti (dots falling from the top).
 *   3. Shockwave — an expanding ring on each chorus.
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

/** Particle counts are compile-time constants of the shader. */
export interface ShaderShape {
  poolSize: number;
  burstParticles: number;
  confettiParticles: number;
}

export function buildShaders(shape: ShaderShape): ShaderSources {
  // Interpolation only takes strings, so the GLSL integer literals are built here.
  const POOL = String(Math.max(1, Math.floor(shape.poolSize)));
  const BURST = String(Math.max(1, Math.floor(shape.burstParticles)));
  const CONFETTI = String(Math.max(1, Math.floor(shape.confettiParticles)));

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

/* ── effects ──────────────────────────────────────────────────────── */
uniform float uTrail;      // comet tail on circles (0 = plain circles)
uniform float uWobble;     // bass-driven warp of the whole frame (0 = off)
uniform int   uKaleido;    // sectors to fold the scene into (0 = off)
uniform float uZoom;       // frame zoom, >= 1 (beat camera)
uniform float uShock;      // chorus shockwave progress 0..1 (0 = hidden)
uniform float uShockWidth; // ring thickness
uniform float uShockAmp;   // ring brightness
uniform float uBassWaves;  // background waves riding the bass (0 = off)

/* ── circle pool ──────────────────────────────────────────────────── */
// Per band: (growth seconds, fade seconds, peak opacity, falloff tightness).
uniform vec4 uBandParams[3];
// Circle centers in aspect space; x span depends on uAspect.
uniform vec2 uPos[${POOL}];
// Per circle: (radius-or-speed, birth time, band 0/1/2, onset energy).
uniform vec4 uCircle[${POOL}];
// Per circle: (kind 0=circle 1=burst 2=confetti, deterministic seed,
// particle life seconds, particle opacity). The last two are only read by
// the particle kinds; a plain circle takes its curve from uBandParams.
uniform vec4 uAux[${POOL}];

/* Growth curve shared by every circle: a fast ease-out settle. All circles
   of the same band use the same curve — regularity reads as design. */
float easeOutCubic(float t) {
  return 1.0 - pow(1.0 - t, 3.0);
}

/* Deterministic 0..1 hash — the particle layouts replay exactly. */
float hash(float n) {
  return fract(sin(n * 127.1) * 43758.5453);
}

void main() {
  // Aspect-corrected position: x in -uAspect..uAspect, y in -1..1.
  vec2 p = vUv * vec2(uAspect, 1.0);

  /* ── 0. Space ─────────────────────────────────────────────────────
     The bass warps everything together, the beat pushes the camera in, and
     an energetic section folds the scene into kaleidoscope sectors. */
  if (uWobble > 0.0) {
    p += uWobble * uLow * vec2(
      sin(p.y * 5.5 + uTime * 6.0),
      cos(p.x * 4.5 - uTime * 5.0)
    );
  }
  p /= uZoom;
  if (uKaleido > 0) {
    float seg = 6.28318530718 / float(uKaleido);
    float a = atan(p.y, p.x);
    a = mod(a, seg);
    a = min(a, seg - a); // mirror inside the sector: no seam
    p = vec2(cos(a), sin(a)) * length(p);
  }
  if (uMirrorX == 1) p.x = abs(p.x);
  if (uMirrorY == 1) p.y = abs(p.y);

  /* ── 1. Background ────────────────────────────────────────────────
     Four slow waves drifting out of phase wash the two deep palette colors
     across the screen. The field breathes with the bass, blooms briefly on
     low-band onsets, and a fifth wave rides the bass itself; with no music
     it settles to a quiet near-black. */
  float bt = uTime * uBgDriftSpeed;
  vec2 bp = p * uBgScale;
  float flow = sin(bp.x * 0.55 + bt * 0.90)
             + sin(bp.y * 0.72 - bt * 0.60)
             + sin((bp.x + bp.y) * 0.38 + bt * 0.43)
             + sin(length(bp) * 0.47 - bt * 0.50);
  flow += uBassWaves * uLow * sin(bp.y * 2.6 - uTime * 1.9 + uLow * 4.0);
  float g = flow / 6.0 + 0.5; // 0..1
  float breath = 1.0 + uBgBreath * uLow + uFlash;
  vec3 col = mix(uBgA, uBgB, g) * breath;

  /* ── 2. Circles, bursts and confetti ──────────────────────────────
     Every pool entry: grow fast (ease-out), then fade exponentially. All
     entries of a band share the curve, the falloff and the color; only
     size, position and kind vary. */
  for (int i = 0; i < ${POOL}; i++) {
    vec4 c = uCircle[i];
    vec4 aux = uAux[i];
    float kind = aux.x;      // 0 = circle, 1 = burst, 2 = confetti
    float seed = aux.y;      // 0..1, deterministic
    float age = uTime - c.y; // seconds since birth
    float band = c.z;        // 0 = low, 1 = mid, 2 = high

    // Color: one band color per entry, whatever the kind.
    vec3 tint = band < 0.5 ? uColorLow : (band < 1.5 ? uColorMid : uColorHigh);
    float e = clamp(c.w, 0.0, 1.0); // onset energy

    if (kind < 0.5) {
      /* A circle: grow fast (ease-out), then fade exponentially. Every circle
         of a band shares the curve, the falloff and the color.
         With a trail, the glow is stretched away from the center: the falloff
         is measured in an ellipse instead of a circle. */
      vec4 prm = band < 1.5 ? uBandParams[1] : uBandParams[2];
      float fade = exp(-age / prm.y);
      if (fade < 0.003) continue;

      float grow = easeOutCubic(clamp(age / prm.x, 0.0, 1.0));
      float bandEnergy = band < 1.5 ? uMid : uHigh;
      float alpha = prm.z * fade * mix(uEnergyFloor, 1.0, bandEnergy);
      alpha *= 1.0 + uBeat;

      vec2 q = p - uPos[i];
      float r = max(c.x * grow, 0.0001);
      float len = max(length(q), 1e-4);
      vec2 dir = q / len;
      float radial = dot(q, dir); // + outward
      float tangent = length(q - dir * radial);
      float tail = 1.0 + uTrail * 3.0 * e;
      float stretched = radial > 0.0 ? radial / tail : radial;
      float d = length(vec2(tangent, stretched)) / r;
      col += tint * (exp(-d * d * prm.w) * alpha);
    } else {
      /* Particles: life and brightness come from the entry itself, so a burst
         can live 1 s while confetti falls for 2 s. */
      float fade = exp(-age / aux.z);
      if (fade < 0.004) continue;
      float alpha = aux.w * fade * (1.0 + 0.5 * uBeat);

      if (kind < 1.5) {
        /* Kick burst: ${BURST} dots thrown outward on a ring that widens with
           age, each at its own angle (golden angle: even spread). */
        float ringR = age * c.x;
        for (int k = 0; k < ${BURST}; k++) {
          float fk = float(k);
          float ang = seed * 6.28318530718 + fk * 2.39996;
          vec2 q = p - vec2(cos(ang), sin(ang)) * ringR;
          float d2 = dot(q, q);
          float rr = 0.016 + 0.014 * e;
          if (d2 < rr * rr * 6.0) { // cheap reject before the exp()
            float d = sqrt(d2) / rr;
            col += tint * (exp(-d * d * 1.6) * alpha);
          }
        }
      } else {
        /* Confetti: ${CONFETTI} dots falling from the top, each on its own lane,
           swaying slightly. Colors cycle through the three band colors only. */
        float fall = c.x;
        for (int k = 0; k < ${CONFETTI}; k++) {
          float fk = float(k);
          float lane = hash(seed * 91.7 + fk * 1.37);
          float start = hash(seed * 47.3 + fk * 0.91);
          float x0 = (lane * 2.0 - 1.0) * uAspect;
          float y0 = 0.6 + start * 0.7;
          float sway = sin(seed * 6.28318 + fk * 2.3 + age * 2.2) * 0.05 * age;
          vec2 q = p - vec2(x0 + sway, y0 - fall * age);
          float d2 = dot(q, q);
          float rr = 0.006 + 0.008 * start;
          if (d2 < rr * rr * 6.0) {
            float d = sqrt(d2) / rr;
            float pick = mod(fk, 3.0);
            vec3 conf = pick < 0.5 ? uColorLow : (pick < 1.5 ? uColorMid : uColorHigh);
            col += conf * (exp(-d * d * 1.8) * alpha);
          }
        }
      }
    }
  }

  /* ── 3. Shockwave ─────────────────────────────────────────────────
     A thin ring running out from the center, brightest when it starts. */
  if (uShock > 0.0) {
    float radius = uShock * 2.1;
    float ring = exp(-pow((length(p) - radius) * uShockWidth, 2.0));
    col += uColorHigh * (ring * (1.0 - uShock) * uShockAmp);
  }

  /* ── 4. Grade ────────────────────────────────────────────────────── */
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
