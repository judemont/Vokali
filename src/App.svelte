<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch, TRACK_ENDPOINT } from './lib/api';
  import { CONFIG } from './lib/config';
  import { analyzeTrack, type TrackAnalysis } from './lib/analysis';
  import { DemoAttract } from './lib/demo';
  import { VisualEngine } from './lib/engine';
  import { Player } from './lib/player';
  import UrlScreen from './UrlScreen.svelte';
  import Transport from './Transport.svelte';

  type Phase = 'input' | 'downloading' | 'decoding' | 'analyzing' | 'playing' | 'error';

  let phase = $state<Phase>('input');
  let status = $state('');
  let progress = $state<number | null>(null);
  let errorMsg = $state('');
  let title = $state('');
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);
  let uiVisible = $state(false);

  /** Non-reactive handles, only touched from event handlers / timers. */
  let canvas: HTMLCanvasElement | undefined;
  let engine: VisualEngine | null = null;
  let player: Player | null = null;
  let audioCtx: AudioContext | null = null;
  /** Festive attract mode behind the home screen (the real renderer, no track). */
  let demo: DemoAttract | null = null;
  let uiTimer: ReturnType<typeof setTimeout> | null = null;
  let posTimer: ReturnType<typeof setInterval> | null = null;

  // ── lifecycle of one track ────────────────────────────────────────────────

  function startDemo(): void {
    if (demo || !canvas) return;
    demo = new DemoAttract(canvas, CONFIG);
    demo.start();
  }

  function teardown(): void {
    if (posTimer) clearInterval(posTimer);
    posTimer = null;
    if (uiTimer) clearTimeout(uiTimer);
    uiTimer = null;
    demo?.stop();
    demo = null;
    engine?.stop();
    engine = null;
    player?.stop();
    player = null;
    void audioCtx?.close().catch(() => undefined);
    audioCtx = null;
  }

  async function submit(url: string): Promise<void> {
    if (!canvas) return;
    teardown();
    phase = 'downloading';
    status = 'fetching audio';
    progress = null;
    try {
      // 1. Une seule requête : le serveur télécharge et renvoie le MP3 directement
      //    (métadonnées en en-têtes X-Vokali-*, aucune mise en cache disque).
      const res = await apiFetch(TRACK_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        throw new Error(readableError(body, `the server refused the link (${res.status})`));
      }
      title = decodeURIComponent(res.headers.get('X-Vokali-Title') ?? 'Untitled');
      duration = Number(res.headers.get('X-Vokali-Duration') ?? 0) || 0;
      phase = 'decoding';
      status = 'decoding audio';
      const AudioCtor = window.AudioContext;
      if (!AudioCtor) throw new Error('Web Audio is not supported in this browser');
      audioCtx = new AudioCtor();
      const bytes = await res.arrayBuffer();
      const buffer = await audioCtx.decodeAudioData(bytes);
      duration = buffer.duration;

      // 3. Analyze the ENTIRE track offline.
      phase = 'analyzing';
      status = 'listening through the whole track';
      const pcm = await resampleToMono(buffer, CONFIG.analysis.targetSampleRate);
      const analysis: TrackAnalysis = await analyzeTrack(
        pcm,
        CONFIG.analysis.targetSampleRate,
        CONFIG.analysis,
        (p) => (progress = p)
      );

      // 4. Play, with the visual locked to the audio clock.
      player = new Player(audioCtx, buffer, true);
      engine = new VisualEngine(canvas, analysis, player, CONFIG);
      engine.start();
      player.play();
      playing = true;
      phase = 'playing';
      scheduleHide();
      posTimer = setInterval(() => {
        if (player) {
          position = player.currentTime;
          playing = player.playing;
        }
      }, 250);
    } catch (err) {
      teardown();
      errorMsg = err instanceof Error ? err.message : 'something went wrong';
      phase = 'error';
      startDemo(); // the error screen keeps the festive backdrop too
    }
  }

  /** Resample + mix any AudioBuffer to mono PCM at the analysis sample rate. */
  async function resampleToMono(buffer: AudioBuffer, targetSr: number): Promise<Float32Array> {
    if (buffer.sampleRate === targetSr && buffer.numberOfChannels === 1) {
      return buffer.getChannelData(0);
    }
    const length = Math.max(1, Math.ceil(buffer.duration * targetSr));
    const offline = new OfflineAudioContext(1, length, targetSr);
    const src = offline.createBufferSource();
    src.buffer = buffer;
    src.connect(offline.destination);
    src.start();
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  }

  function readableError(body: unknown, fallback: string): string {
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const detail = (body as { error?: unknown }).error;
      if (typeof detail === 'string' && detail) return prettify(detail);
    }
    return fallback;
  }

  /** Turn terse yt-dlp failures into one calm sentence. */
  function prettify(detail: string): string {
    const d = detail.toLowerCase();
    if (d.includes('not installed')) return 'the downloader is not installed on the server — see the README';
    if (d.includes('private') || d.includes('unavailable') || d.includes('removed')) {
      return 'this video is private or unavailable — try another link';
    }
    if (d.includes('age')) return 'this video is age-restricted and cannot be fetched — try another link';
    if (d.includes('valid youtube')) return 'that does not look like a YouTube link';
    return `the download failed — ${detail.slice(0, 120)}`;
  }

  // ── transport ─────────────────────────────────────────────────────────────

  function togglePlay(): void {
    if (!player) return;
    if (player.playing) player.pause();
    else player.play();
    playing = player.playing;
    pokeUI();
  }

  function seek(fraction: number): void {
    if (!engine || !player) return;
    engine.seek(fraction * player.duration);
    position = player.currentTime;
    pokeUI();
  }

  function newTrack(): void {
    teardown();
    playing = false;
    position = 0;
    phase = 'input';
    startDemo();
  }

  function toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void canvas?.requestFullscreen().catch(() => undefined);
    }
    pokeUI();
  }

  // ── auto-hiding UI ────────────────────────────────────────────────────────

  function pokeUI(): void {
    uiVisible = true;
    if (uiTimer) clearTimeout(uiTimer);
    uiTimer = setTimeout(() => {
      uiVisible = false;
    }, 3000);
  }

  function scheduleHide(): void {
    pokeUI();
  }

  onMount(() => {
    startDemo();
    const onPointerMove = (): void => {
      if (phase === 'playing') pokeUI();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (phase === 'playing' && e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('keydown', onKey);
      teardown();
    };
  });
</script>

<canvas bind:this={canvas}></canvas>

{#if phase !== 'playing'}
  <UrlScreen
    phase={phase === 'error' ? 'error' : phase === 'downloading' || phase === 'decoding' || phase === 'analyzing' ? phase : 'input'}
    {status}
    {progress}
    error={errorMsg}
    onSubmit={submit}
    onRetry={() => (phase = 'input')}
  />
{:else}
  <Transport
    visible={uiVisible}
    {title}
    {playing}
    {position}
    {duration}
    onTogglePlay={togglePlay}
    onSeek={seek}
    onNewTrack={newTrack}
    onFullscreen={toggleFullscreen}
  />
{/if}

<style>
  canvas {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    display: block;
    touch-action: none;
  }
</style>
