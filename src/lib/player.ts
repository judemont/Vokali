/**
 * PLAYER — Web Audio playback of the decoded track.
 *
 * Minimal on purpose: play, pause, seek, optional loop. Position tracking is
 * done via the AudioContext clock (offset + elapsed), which stays perfectly in
 * sync with what the listener hears — the timeline reads `currentTime` every
 * frame and the picture follows the music sample-accurately.
 *
 * With `loop` off (the app's default), the end of the last sample stops the
 * player and calls `onEnded`, so the UI can go back to the home screen.
 */

export class Player {
  private source: AudioBufferSourceNode | null = null;
  private offset = 0;
  private startedAt = 0;
  private _playing = false;

  /** Called when the track finishes and loops back to the start. */
  onLoop: (() => void) | null = null;
  /** Called when the track finishes and is NOT looped (fin de soirée). */
  onEnded: (() => void) | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly buffer: AudioBuffer,
    private readonly loop = true
  ) {}

  get duration(): number {
    return this.buffer.duration;
  }

  get playing(): boolean {
    return this._playing;
  }

  /** Seconds into the track, clamped to [0, duration]. */
  get currentTime(): number {
    const t = this._playing
      ? this.offset + (this.ctx.currentTime - this.startedAt)
      : this.offset;
    return Math.min(this.duration, Math.max(0, t));
  }

  play(): void {
    if (this._playing) return;
    if (this.offset >= this.duration - 0.01) this.offset = 0; // restart at end
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.ctx.destination);
    src.onended = () => {
      if (this.source !== src) return; // we stopped it ourselves (seek/pause)
      this.source = null;
      this._playing = false;
      this.offset = this.duration;
      if (this.loop) {
        this.offset = 0;
        this.play();
        this.onLoop?.();
      } else {
        // Piste terminée : l'appelant décide (retour à l'accueil, fondu…).
        this.onEnded?.();
      }
    };
    this.source = src;
    this.startedAt = this.ctx.currentTime;
    src.start(0, this.offset);
    this._playing = true;
  }

  pause(): void {
    if (!this._playing) return;
    this.offset = this.currentTime;
    this.source?.stop();
    this.source = null;
    this._playing = false;
  }

  seek(t: number): void {
    const wasPlaying = this._playing;
    if (wasPlaying) this.pause();
    this.offset = Math.min(this.duration, Math.max(0, t));
    if (wasPlaying) this.play();
  }

  stop(): void {
    this.pause();
    this.offset = 0;
    this.onLoop = null;
    this.onEnded = null;
  }

  /**
   * Garde-fou anti-gel : certains navigateurs suspendent l'AudioContext
   * (interruption système, économie d'énergie…) et l'horloge audio se fige —
   * les visuels et les paroles avec elle. On relance silencieusement.
   */
  ensureRunning(): void {
    if (this._playing && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
  }
}
