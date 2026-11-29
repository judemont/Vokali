import type { AudioFeatures } from './audio-engine';
import { hexToRgb, type Palette } from './palettes';

const VERT = `attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const FRAG = `precision highp float;

uniform vec2 u_res;
uniform float u_time;
uniform vec3 u_bands;     // smoothed bass, mid, treble
uniform float u_beat;      // 0..1 beat envelope
uniform vec3 u_c0, u_c1, u_c2;  // palette colors
uniform float u_shift;     // slow palette drift 0..1
uniform float u_intensity; // global intensity scaling (reduced motion lowers this)
uniform float u_motion;    // 1.0 normal, 0.0 reduced motion

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    v += amp * noise(p);
    p = rot * p * 2.03;
    amp *= 0.5;
  }
  return v;
}

vec3 palette(vec3 base, vec3 hi, float t) {
  vec3 c = mix(base, hi, t);
  // Slow drift within the palette over time.
  float d = 0.5 + 0.5 * sin(u_shift * 6.2831853 + t * 2.0);
  return mix(c, c * vec3(1.15, 1.05, 0.95), d * 0.5);
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res.xy;
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res.xy) / min(u_res.x, u_res.y);

  float bass = u_bands.x;
  float mid = u_bands.y;
  float treble = u_bands.z;

  // Audio drives scale, distortion, and intensity.
  float scale = mix(1.6, 3.4, bass);
  vec2 q = p * scale;
  q += vec2(u_time * 0.012, u_time * 0.008);       // slow drift
  q += vec2(sin(u_time * 0.05), cos(u_time * 0.04)) * mid * 0.35 * u_motion;
  q += vec2(fbm(q * 0.8 + u_time * 0.02));

  float warp = 0.5 + 0.5 * fbm(q + u_time * 0.03);
  vec2 wq = q + (warp - 0.5) * (0.6 + treble * 1.2);

  float f = fbm(wq);
  f += treble * 0.25 * fbm(wq * 2.5);
  f = clamp(f, 0.0, 1.2);

  // Beat: subtle brightness pulse.
  float pulse = 1.0 + u_beat * 0.18 * u_intensity;

  vec3 deep = palette(u_c0, u_c1, smoothstep(0.15, 0.75, f));
  vec3 warm = palette(u_c1, u_c2, smoothstep(0.55, 1.05, f));
  vec3 col = mix(deep, warm, smoothstep(0.4, 0.95, f));

  // Vignette keeps edges dark and elegant.
  float vig = 1.0 - 0.55 * dot(p, p);
  col *= vig;

  col *= mix(0.55, 1.05, 0.5 + 0.5 * f) * pulse;
  col += u_c2 * u_beat * 0.05 * u_intensity;

  gl_FragColor = vec4(col, 1.0);
}`;

export class Renderer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private raf = 0;
  private lastTime = 0;
  private shift = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private getFeatures: (dt: number) => AudioFeatures,
    private getPalette: () => Palette,
    private reducedMotion: () => boolean,
  ) {
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false });
    if (!gl) throw new Error('WebGL not available');
    this.gl = gl;

    this.prog = this.buildProgram(VERT, FRAG);
    gl.useProgram(this.prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    const loc = gl.getAttribLocation(this.prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    for (const name of [
      'u_res', 'u_time', 'u_bands', 'u_beat',
      'u_c0', 'u_c1', 'u_c2', 'u_shift', 'u_intensity', 'u_motion',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(this.prog, name);
    }
  }

  start(): void {
    this.lastTime = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - this.lastTime) / 1000);
      this.lastTime = now;
      this.frame(dt, now / 1000);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
  }

  private frame(dt: number, time: number): void {
    const gl = this.gl;
    const canvas = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.floor(canvas.clientWidth * dpr);
    const h = Math.floor(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);

    const f = this.getFeatures(dt);
    const pal = this.getPalette();
    const reduced = this.reducedMotion();

    this.shift += dt * (reduced ? 0.008 : 0.02);

    gl.uniform2f(this.uniforms.u_res!, canvas.width, canvas.height);
    gl.uniform1f(this.uniforms.u_time!, time);
    gl.uniform3f(this.uniforms.u_bands!, f.bass, f.mid, f.treble);
    gl.uniform1f(this.uniforms.u_beat!, reduced ? f.beat * 0.3 : f.beat);
    gl.uniform3fv(this.uniforms.u_c0!, hexToRgb(pal.colors[0]));
    gl.uniform3fv(this.uniforms.u_c1!, hexToRgb(pal.colors[1]));
    gl.uniform3fv(this.uniforms.u_c2!, hexToRgb(pal.colors[2]));
    gl.uniform1f(this.uniforms.u_shift!, this.shift);
    gl.uniform1f(this.uniforms.u_intensity!, reduced ? 0.4 : 1.0);
    gl.uniform1f(this.uniforms.u_motion!, reduced ? 0.25 : 1.0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private buildProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) ?? 'shader compile error');
      }
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    }
    return prog;
  }
}
