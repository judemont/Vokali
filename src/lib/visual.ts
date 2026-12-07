/**
 * VISUAL RENDERER
 *
 * Raw WebGL (WebGL2, WebGL1 fallback), one full-screen quad, one fragment
 * shader (see shaders.ts). Everything happens on the GPU; the CPU only fills
 * a few small uniform arrays per frame. The renderer knows nothing about
 * Svelte — it is handed a canvas and FrameStates from the timeline.
 *
 * Coherence rules enforced here:
 *   • Colors come only from the palette the timeline computed (each band is
 *     permanently bound to its color inside that palette). No per-circle
 *     color, ever.
 *   • All circles of a band share the same growth/decay curve and falloff.
 *   • Spawn positions are center-biased, edge-safe, and derived from a
 *     deterministic seed per event — the same moment always paints the same
 *     picture.
 *   • The pool is fixed-size and pre-allocated; the render loop never
 *     allocates (the oldest circle is simply recycled).
 */

import type { Config } from './config';
import { buildShaders } from './shaders';
import { Band, type FrameState, type SpawnEvent } from './timeline';

const UNIFORM_NAMES = [
  'uTime',
  'uAspect',
  'uBgA',
  'uBgB',
  'uColorLow',
  'uColorMid',
  'uColorHigh',
  'uLow',
  'uMid',
  'uHigh',
  'uLoudness',
  'uBeat',
  'uFlash',
  'uMirrorX',
  'uMirrorY',
  'uBgDriftSpeed',
  'uBgScale',
  'uBgBreath',
  'uExposure',
  'uSaturation',
  'uDither',
  'uEnergyFloor',
  'uTrail',
  'uWobble',
  'uKaleido',
  'uZoom',
  'uShock',
  'uShockWidth',
  'uShockAmp',
  'uBassWaves',
  'uBandParams',
  'uPos',
  'uCircle',
  'uAux'
] as const;

export class Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly cfg: Config;
  /** WebGL1 API surface; the context may actually be WebGL2 (same GLSL 100 source). */
  private readonly gl: WebGLRenderingContext;
  private readonly poolSize: number;

  private program: WebGLProgram | null = null;
  private quad: WebGLBuffer | null = null;
  private readonly uniforms = new Map<string, WebGLUniformLocation | null>();

  // Pre-allocated pool state (no allocation in the render loop).
  private readonly pos: Float32Array; // 2 floats per circle
  private readonly circle: Float32Array; // 4 floats per circle
  private readonly aux: Float32Array; // 2 floats per circle: (kind, seed)
  private readonly bandParams: Float32Array; // 3 vec4, from config
  private next = 0; // ring-buffer write index (oldest circle is recycled)

  private t = 0; // seconds of accumulated frame deltas
  private aspect = 1;
  private lost = false;

  private readonly onContextLost: (e: Event) => void;
  private readonly onContextRestored: () => void;

  constructor(canvas: HTMLCanvasElement, cfg: Config) {
    this.canvas = canvas;
    this.cfg = cfg;

    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false
    };
    const gl2 = canvas.getContext('webgl2', attrs);
    const gl = gl2 ?? canvas.getContext('webgl', attrs);
    if (!gl) {
      throw new Error('WebGL is not available in this browser');
    }
    this.gl = gl;

    this.poolSize = Math.max(1, Math.floor(cfg.visual.poolSize));
    this.pos = new Float32Array(this.poolSize * 2);
    this.circle = new Float32Array(this.poolSize * 4);
    this.aux = new Float32Array(this.poolSize * 2);
    this.bandParams = new Float32Array(12);
    for (let i = 0; i < this.poolSize; i++) {
      // Dead from the start: born far in the past, so their fade is zero.
      this.circle[i * 4 + 1] = -1e6;
      this.circle[i * 4 + 2] = Band.Mid;
    }

    // Per-band curve parameters, straight from the config.
    for (const [band, c] of [
      [Band.Mid, cfg.visual.circles.mid],
      [Band.High, cfg.visual.circles.high]
    ] as const) {
      this.bandParams.set([c.growthTime, c.fadeTime, c.opacity, c.falloff], band * 4);
    }

    // WebGL context loss/restoration: stop drawing while lost, rebuild after.
    this.onContextLost = (e: Event) => {
      e.preventDefault();
      this.lost = true;
    };
    this.onContextRestored = () => {
      this.lost = false;
      this.initGL();
      this.resize();
    };
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);

    this.initGL();
  }

  /** Compile the program and cache uniform locations. Also used on restoration. */
  private initGL(): void {
    const gl = this.gl;
    const { vertex, fragment } = buildShaders({
      poolSize: this.poolSize,
      burstParticles: this.cfg.visual.effects.burst.particles,
      confettiParticles: this.cfg.visual.effects.confetti.count
    });

    const vs = this.compileShader(gl.VERTEX_SHADER, vertex);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fragment);
    // lib.dom types `createProgram()` as non-null, but WebGL hands back null
    // when the driver is out of resources: widen the type so the guard holds.
    const program = gl.createProgram() as WebGLProgram | null;
    if (!program) {throw new Error('WebGL failed to create a program');}
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`WebGL program link failed: ${log ?? 'unknown error'}`);
    }
    this.program = program;

    // Full-screen quad as a triangle strip.
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    this.uniforms.clear();
    for (const name of UNIFORM_NAMES) {
      this.uniforms.set(name, gl.getUniformLocation(program, name));
    }
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) {throw new Error('WebGL failed to create a shader');}
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Shader compile failed: ${log ?? 'unknown error'}`);
    }
    return shader;
  }

  /** Match the drawing buffer to the CSS size and device pixel ratio. */
  resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, this.cfg.visual.maxPixelRatio);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    this.resizeTo(w, h);
  }

  /**
   * Explicit buffer size, bypassing the CSS layout: the video exporter
   * renders off-screen at a fixed resolution, whatever the window shows.
   */
  resizeTo(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.aspect = w / h;
    this.gl.viewport(0, 0, w, h);
  }

  /**
   * One rendered frame. Spawns the events the timeline collected, then draws.
   * No allocation, no Svelte.
   */
  render(state: FrameState, dt: number): void {
    if (this.lost || !this.program) {return;}
    this.t += dt;

    for (const ev of state.spawns) {
      this.spawn(ev);
    }

    const gl = this.gl;
    const cfgV = this.cfg.visual;
    const u = (name: (typeof UNIFORM_NAMES)[number]): WebGLUniformLocation | null =>
      this.uniforms.get(name) ?? null;

    gl.useProgram(this.program);

    gl.uniform1f(u('uTime'), this.t);
    gl.uniform1f(u('uAspect'), this.aspect);

    gl.uniform3f(u('uBgA'), state.colors[0], state.colors[1], state.colors[2]);
    gl.uniform3f(u('uBgB'), state.colors[3], state.colors[4], state.colors[5]);
    gl.uniform3f(u('uColorLow'), state.colors[6], state.colors[7], state.colors[8]);
    gl.uniform3f(u('uColorMid'), state.colors[9], state.colors[10], state.colors[11]);
    gl.uniform3f(u('uColorHigh'), state.colors[12], state.colors[13], state.colors[14]);

    gl.uniform1f(u('uLow'), state.low);
    gl.uniform1f(u('uMid'), state.mid);
    gl.uniform1f(u('uHigh'), state.high);
    gl.uniform1f(u('uLoudness'), state.loudness);
    gl.uniform1f(u('uBeat'), state.beatPulse * cfgV.beatPulse.strength);
    gl.uniform1f(u('uFlash'), state.flash);

    gl.uniform1i(u('uMirrorX'), cfgV.mirror.x ? 1 : 0);
    gl.uniform1i(u('uMirrorY'), cfgV.mirror.y ? 1 : 0);
    gl.uniform1f(u('uBgDriftSpeed'), cfgV.background.driftSpeed);
    gl.uniform1f(u('uBgScale'), cfgV.background.scale);
    gl.uniform1f(u('uBgBreath'), cfgV.background.breathIntensity);
    gl.uniform1f(u('uExposure'), cfgV.exposure);
    gl.uniform1f(u('uSaturation'), cfgV.saturation);
    gl.uniform1f(u('uDither'), cfgV.dither);
    gl.uniform1f(u('uEnergyFloor'), cfgV.energyFloor);

    // Effects. The kaleidoscope only opens on an energetic enough frame, so
    // a quiet verse keeps the plain scene and the fold arrives with the chorus.
    const fx = cfgV.effects;
    const energy = (state.low + state.mid + state.high) / 3;
    gl.uniform1f(u('uTrail'), fx.trail);
    gl.uniform1f(u('uWobble'), fx.wobble);
    gl.uniform1i(
      u('uKaleido'),
      fx.kaleidoscope.enabled && energy >= fx.kaleidoscope.minEnergy
        ? fx.kaleidoscope.folds
        : 0
    );
    gl.uniform1f(u('uZoom'), 1 + state.camera * fx.camera.strength);
    gl.uniform1f(u('uShock'), state.shock);
    gl.uniform1f(u('uShockWidth'), fx.shockwave.width);
    gl.uniform1f(u('uShockAmp'), fx.shockwave.strength);
    gl.uniform1f(u('uBassWaves'), fx.bassWaves);

    gl.uniform4fv(u('uBandParams'), this.bandParams);
    gl.uniform2fv(u('uPos'), this.pos);
    gl.uniform4fv(u('uCircle'), this.circle);
    gl.uniform4fv(u('uAux'), this.aux);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Release GL resources and detach listeners. Does not lose the context. */
  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    const gl = this.gl;
    if (this.quad) {gl.deleteBuffer(this.quad);}
    if (this.program) {gl.deleteProgram(this.program);}
    this.quad = null;
    this.program = null;
    this.lost = false;
  }

  // ─────────────────────────────── private ────────────────────────────────

  /**
   * Spawn (or recycle) a pool entry from an event.
   *
   * A circle: the event's seed drives a tiny PRNG whose three-sample average
   * approximates a normal distribution around the screen center (natural
   * center bias), scaled by the band's spread and clamped so the whole circle
   * stays clear of the edges.
   *
   * A burst or some confetti: the pool entry carries the particle layout
   * itself (kind, seed, life, opacity); the shader expands it into dots, so a
   * whole burst costs one entry and no CPU per particle.
   *
   * Deterministic: replays look identical.
   */
  private spawn(ev: SpawnEvent): void {
    const fx = this.cfg.visual.effects;
    const i = this.next;
    this.next = (this.next + 1) % this.poolSize;
    const e = Math.min(1, Math.max(0, ev.strength));
    // 0..1 seed for the shader (angles, lanes, hashes).
    const seed = ((ev.seed >>> 0) % 100003) / 100003;

    const base = i * 4;
    this.circle[base + 1] = this.t; // birth
    this.circle[base + 2] = ev.band;
    this.circle[base + 3] = e;

    if (ev.kind === 'burst') {
      // uCircle.x holds the outward speed, uAux the particle parameters.
      this.circle[base] = fx.burst.speed * (0.75 + 0.5 * e);
      this.aux[i * 4] = 1;
      this.aux[i * 4 + 1] = seed;
      this.aux[i * 4 + 2] = fx.burst.lifeSeconds;
      this.aux[i * 4 + 3] = fx.burst.opacity;
      return;
    }

    if (ev.kind === 'confetti') {
      // uCircle.x holds the fall speed; the dots spread on their own lanes.
      this.circle[base] = fx.confetti.fallSpeed * (0.85 + 0.3 * seed);
      this.aux[i * 4] = 2;
      this.aux[i * 4 + 1] = seed;
      this.aux[i * 4 + 2] = fx.confetti.lifeSeconds;
      this.aux[i * 4 + 3] = fx.confetti.opacity;
      return;
    }

    const c = ev.band === Band.Mid ? this.cfg.visual.circles.mid : this.cfg.visual.circles.high;
    const radius = c.radiusMin + (c.radiusMax - c.radiusMin) * e;

    const margin = c.edgeMargin + radius;
    const maxX = Math.max(0.02, this.aspect - margin);
    const maxY = Math.max(0.02, 1 - margin);
    const rng = mulberry32(ev.seed);
    const gauss = () => (rng() + rng() + rng()) / 3;

    this.pos[i * 2] = clampRange((gauss() * 2 - 1) * maxX * c.spread, -maxX, maxX);
    this.pos[i * 2 + 1] = clampRange((gauss() * 2 - 1) * maxY * c.spread, -maxY, maxY);
    this.circle[base] = radius;
    this.aux[i * 4] = 0;
    this.aux[i * 4 + 1] = seed;
    this.aux[i * 4 + 2] = 0;
    this.aux[i * 4 + 3] = 0;
  }
}

function clampRange(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** Tiny deterministic PRNG (mulberry32) — same seed, same picture. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
