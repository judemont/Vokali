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

/**
 * Creates the playback context, or fails with a message fit for the UI.
 *
 * The constructor throws on a WebView without Web Audio and on a machine with
 * no usable output device; both cases must not surface as a bare DOMException.
 */
export function createAudioContext(): AudioContext {
  try {
    return new AudioContext();
  } catch (error) {
    throw new Error('Web Audio is not available on this system', { cause: error });
  }
}

export class Player {
  private source: AudioBufferSourceNode | null = null;
  private offset = 0;
  private startedAt = 0;
  private _playing = false;

  /** Called when the track finishes and loops back to the start. */
  onLoop: (() => void) | null = null;
  /** Called when the track finishes and is NOT looped (end of the evening). */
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
    if (this._playing) {return;}
    if (this.offset >= this.duration - 0.01) {this.offset = 0;} // restart at end
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.ctx.destination);
    src.onended = () => {
      if (this.source !== src) {return;} // we stopped it ourselves (seek/pause)
      this.source = null;
      this._playing = false;
      this.offset = this.duration;
      if (this.loop) {
        this.offset = 0;
        this.play();
        this.onLoop?.();
      } else {
        // Track finished: the caller decides (back to home, fade out…).
        this.onEnded?.();
      }
    };
    this.source = src;
    this.startedAt = this.ctx.currentTime;
    src.start(0, this.offset);
    this._playing = true;
  }

  pause(): void {
    if (!this._playing) {return;}
    this.offset = this.currentTime;
    this.source?.stop();
    this.source = null;
    this._playing = false;
  }

  seek(t: number): void {
    const wasPlaying = this._playing;
    if (wasPlaying) {this.pause();}
    this.offset = Math.min(this.duration, Math.max(0, t));
    if (wasPlaying) {this.play();}
  }

  stop(): void {
    this.pause();
    this.offset = 0;
    this.onLoop = null;
    this.onEnded = null;
  }

  /**
   * Anti-freeze guard: the platform can leave the AudioContext in any
   * non-running state — 'suspended' (power saving, autoplay policy) or
   * 'interrupted', which WebKitGTK uses when the output device went away or
   * is still being switched (Bluetooth profile change, HDMI unplugged). In
   * both cases the audio clock freezes, and the picture with it. We restart
   * it silently; a state we cannot name is treated the same way.
   */
  ensureRunning(): void {
    const state: string = this.ctx.state;
    if (this._playing && state !== 'running') {
      void this.ctx.resume().catch(() => undefined);
    }
  }
}
