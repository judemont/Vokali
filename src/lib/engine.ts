/**
 * ENGINE — ties player, timeline and renderer together and owns the frame loop.
 * Knows nothing about Svelte: the UI hands it its dependencies, calls
 * start/stop/seek, and reads nothing back except through the player.
 *
 * Responsibilities:
 *   • run requestAnimationFrame: audio position → timeline → renderer
 *   • pause the loop while the tab is hidden (the audio graph keeps playing;
 *     on return the visuals snap back to the exact audio position)
 *   • hold the screen wake lock while running (TV use)
 */

import type { TrackAnalysis } from './analysis';
import type { Config } from './config';
import type { Lyrics } from './lyrics';
import type { LineMotion } from './motion';
import { Player } from './player';
import { Renderer } from './visual';
import { Timeline } from './timeline';
import { WakeLockController } from './wakeLock';

export class VisualEngine {
  private readonly timeline: Timeline;
  private readonly renderer: Renderer;
  private readonly wake = new WakeLockController();
  private raf = 0;
  private last = 0;
  private running = false;
  /** Détection de gel de l'horloge audio (AudioContext suspendu par le navigateur). */
  private lastT = 0;
  private stalled = 0;

  constructor(
    canvas: HTMLCanvasElement,
    analysis: TrackAnalysis,
    private readonly player: Player,
    cfg: Config,
    lyrics?: Lyrics,
    motion?: LineMotion[]
  ) {
    this.renderer = new Renderer(canvas, cfg); // throws fast without WebGL
    this.timeline = new Timeline(analysis, cfg, lyrics, motion);
    // Loop back to the start: visuals must follow.
    player.onLoop = () => this.timeline.reset(0);
  }

  start(): void {
    this.renderer.resize();
    this.running = true;
    void this.wake.acquire();
    window.addEventListener('resize', this.onResize);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.loop);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.wake.release();
    this.renderer.dispose();
  }

  /** Jump the playhead (UI transport) — visuals skip events silently. */
  seek(t: number): void {
    this.player.seek(t);
    this.timeline.reset(t);
  }

  private readonly onResize = (): void => {
    this.renderer.resize();
  };

  private readonly onVisibility = (): void => {
    if (!this.running) return;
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
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);

    // Clamp dt: one hiccup (tab switch, GC) must never produce a jump.
    const dt = Math.min(Math.max((now - this.last) / 1000, 0), 0.1);
    this.last = now;

    // The audio clock drives everything — the picture IS the music's position.
    const t = this.player.currentTime;
    // Garde-fou : si l'horloge audio est figée alors que la lecture est
    // active, on tente de réveiller l'AudioContext (sinon tout gèle).
    if (this.player.playing && Math.abs(t - this.lastT) < 1e-4) {
      this.stalled += dt;
      if (this.stalled > 1.5) {
        this.player.ensureRunning();
        this.stalled = 0;
      }
    } else {
      this.stalled = 0;
    }
    this.lastT = t;

    const state = this.timeline.sample(t, dt);
    this.renderer.render(state, dt);
  };
}
