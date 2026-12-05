/**
 * ENGINE — ties player, timeline and renderer together and owns the frame loop.
 * Knows nothing about Svelte: the UI hands it its dependencies, calls
 * start/halt/stop/seek, and reads nothing back except through the player.
 *
 * Responsibilities:
 *   • run requestAnimationFrame: audio position → timeline → renderer
 *   • pause the loop while the tab is hidden (the audio graph keeps playing;
 *     on return the visuals snap back to the exact audio position)
 *   • survive a track change without touching the GL context: `load()` swaps
 *     the timeline and the player only, so a queue hands over between two
 *     tracks without recompiling a shader or re-creating a context
 *   • hold the screen wake lock while running (TV use)
 */

import type { TrackAnalysis } from './analysis';
import type { Config } from './config';
import type { Lyrics } from './lyrics';
import type { LineMotion } from './motion';
import { type Player } from './player';
import { Renderer } from './visual';
import { Timeline } from './timeline';
import { WakeLockController } from './wakeLock';

export class VisualEngine {
  private readonly renderer: Renderer;
  private readonly wake = new WakeLockController();
  private timeline: Timeline | null = null;
  private player: Player | null = null;
  private raf = 0;
  private last = 0;
  private running = false;
  /** Audio clock freeze detection (AudioContext suspended by the browser). */
  private lastT = 0;
  private stalled = 0;

  constructor(canvas: HTMLCanvasElement, private readonly cfg: Config) {
    this.renderer = new Renderer(canvas, cfg); // throws fast without WebGL
  }

  /**
   * Hands the engine the track it must follow from now on. No GL work: this is
   * the cheap path a queue uses between two tracks.
   */
  load(analysis: TrackAnalysis, player: Player, lyrics?: Lyrics, motion?: LineMotion[]): void {
    const timeline = new Timeline(analysis, this.cfg, lyrics, motion);
    this.player = player;
    this.timeline = timeline;
    // Loop back to the start: visuals must follow.
    player.onLoop = () => {
      timeline.reset(0);
    };
    this.lastT = 0;
    this.stalled = 0;
  }

  /** Starts (or resumes) the frame loop. Idempotent. */
  start(): void {
    if (this.running) {
      void this.wake.acquire();
      return;
    }
    this.renderer.resize();
    this.running = true;
    void this.wake.acquire();
    window.addEventListener('resize', this.onResize);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.loop);
  }

  /** Stops the frames but keeps the GL program: the next track reuses it. */
  halt(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.wake.release();
  }

  /** Full teardown: back to the home screen, the context is released. */
  stop(): void {
    this.halt();
    this.renderer.dispose();
    this.timeline = null;
    this.player = null;
  }

  /** Jump the playhead (UI transport) — visuals skip events silently. */
  seek(t: number): void {
    if (!this.player || !this.timeline) {
      return;
    }
    this.player.seek(t);
    this.timeline.reset(t);
  }

  private readonly onResize = (): void => {
    this.renderer.resize();
  };

  private readonly onVisibility = (): void => {
    if (!this.running) {
      return;
    }
    if (document.hidden) {
      // The audio keeps playing; only stop burning frames while invisible.
      cancelAnimationFrame(this.raf);
      void this.wake.release();
    } else {
      void this.wake.acquire();
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.loop);
    }
  };

  private readonly loop = (now: number): void => {
    if (!this.running) {
      return;
    }
    this.raf = requestAnimationFrame(this.loop);

    const player = this.player;
    const timeline = this.timeline;
    if (!player || !timeline) {
      return; // loaded: between two tracks, nothing to draw
    }

    // Clamp dt: one hiccup (tab switch, GC) must never produce a jump.
    const dt = Math.min(Math.max((now - this.last) / 1000, 0), 0.1);
    this.last = now;

    // The audio clock drives everything — the picture IS the music's position.
    const t = player.currentTime;
    // Guard: if the audio clock is frozen while playback is
    // active, try to wake the AudioContext (otherwise everything freezes).
    if (player.playing && Math.abs(t - this.lastT) < 1e-4) {
      this.stalled += dt;
      if (this.stalled > 1.5) {
        player.ensureRunning();
        this.stalled = 0;
      }
    } else {
      this.stalled = 0;
    }
    this.lastT = t;

    const state = timeline.sample(t, dt);
    this.renderer.render(state, dt);
  };
}
