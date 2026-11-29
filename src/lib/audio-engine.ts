export interface AudioFeatures {
  bass: number;
  mid: number;
  treble: number;
  beat: number;
  beatPulse: number;
  active: boolean;
}

const FFT_SIZE = 2048;
const SAMPLE_RATE = 44100;
// Bass: 20–250 Hz, mid: 250–2000 Hz, treble: 2000–8000 Hz.
const binHz = SAMPLE_RATE / FFT_SIZE;
const bin = (hz: number) => Math.max(1, Math.round(hz / binHz));
const BANDS: Array<[number, number]> = [
  [bin(20), bin(250)],
  [bin(250), bin(2000)],
  [bin(2000), bin(8000)],
];

// ~1 s of history at 60 fps for the rolling average.
const ENERGY_HISTORY = 60;

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private freq: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
  private micStream: MediaStream | null = null;
  private fileSource: MediaElementAudioSourceNode | null = null;
  private mediaEl: HTMLAudioElement | null = null;

  private rawBands = [0, 0, 0];
  private energyHistory: number[] = [];
  private varianceHistory: number[] = [];

  private features: AudioFeatures = {
    bass: 0, mid: 0, treble: 0, beat: 0, beatPulse: 0, active: false,
  };

  onBeat: (() => void) | null = null;
  smoothing = 0.12;

  get isMic(): boolean {
    return this.micStream !== null;
  }

  get isFile(): boolean {
    return this.mediaEl !== null;
  }

  get fileElement(): HTMLAudioElement | null {
    return this.mediaEl;
  }

  async startMic(): Promise<void> {
    this.stopFile();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const ctx = this.ensureCtx();
    this.micStream = stream;
    const src = ctx.createMediaStreamSource(stream);
    src.connect(this.getAnalyser());
  }

  async playFile(file: File): Promise<void> {
    this.stopMic();
    const ctx = this.ensureCtx();
    if (!this.mediaEl) {
      this.mediaEl = new Audio();
      this.mediaEl.crossOrigin = 'anonymous';
      this.mediaEl.loop = true;
      this.fileSource = ctx.createMediaElementSource(this.mediaEl);
      this.fileSource.connect(this.getAnalyser());
    }
    if (this.mediaEl.src.startsWith('blob:')) {
      URL.revokeObjectURL(this.mediaEl.src);
    }
    this.mediaEl.src = URL.createObjectURL(file);
    await this.mediaEl.play();
  }

  stopMic(): void {
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
  }

  stopFile(): void {
    if (this.mediaEl) {
      this.mediaEl.pause();
      if (this.mediaEl.src.startsWith('blob:')) {
        URL.revokeObjectURL(this.mediaEl.src);
      }
      this.mediaEl.removeAttribute('src');
    }
  }

  stop(): void {
    this.stopMic();
    this.stopFile();
    this.features = { ...this.features, active: false };
  }

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private getAnalyser(): AnalyserNode {
    if (!this.analyser) {
      this.analyser = this.ctx!.createAnalyser();
      this.analyser.fftSize = FFT_SIZE;
      this.analyser.smoothingTimeConstant = 0.7;
      this.analyser.minDecibels = -90;
      this.analyser.maxDecibels = -20;
      this.freq = new Uint8Array(this.analyser.frequencyBinCount);
    }
    return this.analyser;
  }

  update(dt: number): AudioFeatures {
    const f = this.features;
    if (!this.analyser || !this.ctx || this.ctx.state !== 'running') {
      f.active = false;
      this.decay(f);
      return f;
    }
    this.analyser.getByteFrequencyData(this.freq);

    for (let b = 0; b < 3; b++) {
      const [lo, hi] = BANDS[b];
      let sum = 0;
      for (let i = lo; i < hi; i++) sum += this.freq[i];
      const avg = sum / (hi - lo) / 255;
      this.rawBands[b] = avg;
    }

    f.active = this.micStream !== null || (this.mediaEl?.paused === false);
    if (!f.active) {
      this.decay(f);
      return f;
    }

    // Exponential smoothing — slow organic drift.
    const a = this.smoothing * Math.min(1, dt * 60);
    f.bass += (this.rawBands[0] - f.bass) * a;
    f.mid += (this.rawBands[1] - f.mid) * a;
    f.treble += (this.rawBands[2] - f.treble) * a;

    // Beat detection: bass energy variance vs ~1 s rolling average.
    const energy = this.rawBands[0];
    this.energyHistory.push(energy);
    if (this.energyHistory.length > ENERGY_HISTORY) this.energyHistory.shift();
    const mean =
      this.energyHistory.reduce((s, v) => s + v, 0) / this.energyHistory.length;
    const variance =
      this.energyHistory.reduce((s, v) => s + (v - mean) * (v - mean), 0) /
      this.energyHistory.length;
    this.varianceHistory.push(variance);
    if (this.varianceHistory.length > ENERGY_HISTORY) this.varianceHistory.shift();
    const varMean =
      this.varianceHistory.reduce((s, v) => s + v, 0) /
      this.varianceHistory.length;

    const beatThreshold = mean + Math.sqrt(varMean) * 1.4 + 0.012;
    const frame = 1 / Math.max(dt, 1 / 240);
    const isBeat = energy > beatThreshold && energy > 0.04 && this.cooldown <= 0;
    if (isBeat) {
      this.cooldown = 0.18 * frame; // min 180 ms between beats
      f.beat = Math.min(1, f.beat + 0.6);
      this.onBeat?.();
    } else {
      this.cooldown = Math.max(0, this.cooldown - 1);
    }

    f.beat *= 1 - Math.min(1, 0.06 * Math.min(1, dt * 60));
    f.beatPulse = f.beat;
    return f;
  }

  private cooldown = 0;

  private decay(f: AudioFeatures): void {
    f.bass *= 0.95;
    f.mid *= 0.95;
    f.treble *= 0.95;
    f.beat *= 0.9;
    f.beatPulse = f.beat;
  }
}
