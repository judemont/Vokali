<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch, TRACK_ENDPOINT } from './lib/api';
  import { CONFIG } from './lib/config';
  import { analyzeTrack, sampleCurve, type TrackAnalysis } from './lib/analysis';
  import { DemoAttract } from './lib/demo';
  import { VisualEngine } from './lib/engine';
  import { fetchLyrics, type Lyrics } from './lib/lyrics';
  import { buildMotion, type LineMotion } from './lib/motion';
  import { Player } from './lib/player';
  import LyricsOverlay from './Lyrics.svelte';
  import Transport from './Transport.svelte';
  import UrlScreen from './UrlScreen.svelte';

  type Phase = 'input' | 'downloading' | 'decoding' | 'analyzing' | 'lyrics' | 'missing' | 'playing' | 'error';

  let phase = $state<Phase>('input');
  let status = $state('');
  let progress = $state<number | null>(null);
  let errorMsg = $state('');
  let title = $state('');
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);
  let uiVisible = $state(false);
  /** Paroles affichées (karaoké) — null quand la piste joue sans paroles. */
  let activeLyrics = $state<Lyrics | null>(null);
  /** Mise en scène des paroles (un style + des cues par ligne), calculée une fois. */
  let activeMotion = $state<LineMotion[]>([]);
  /** Fondu de fin de piste : le noir monte, puis l'accueil revient. */
  let ending = $state(false);

  /** Non-reactive handles, only touched from event handlers / timers. */
  let canvas: HTMLCanvasElement | undefined;
  let engine: VisualEngine | null = null;
  let player: Player | null = null;
  let audioCtx: AudioContext | null = null;
  /** Festive attract mode behind the home screen (the real renderer, no track). */
  let demo: DemoAttract | null = null;
  let uiTimer: ReturnType<typeof setTimeout> | null = null;
  let posTimer: ReturnType<typeof setInterval> | null = null;
  let endTimer: ReturnType<typeof setTimeout> | null = null;
  /** Track ready to play, held back while the "no lyrics" screen is up. */
  let pendingBuffer: AudioBuffer | null = null;
  let pendingAnalysis: TrackAnalysis | null = null;
  let currentAnalysis: TrackAnalysis | null = null;

  // ── lifecycle of one track ────────────────────────────────────────────────

  function startDemo(): void {
    if (demo || !canvas) return;
    demo = new DemoAttract(canvas, CONFIG);
    demo.start();
  }

  function teardown(): void {
    if (posTimer) clearInterval(posTimer);
    posTimer = null;
    if (endTimer) clearTimeout(endTimer);
    endTimer = null;
    ending = false;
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
    pendingBuffer = null;
    pendingAnalysis = null;
    currentAnalysis = null;
    activeLyrics = null;
    activeMotion = [];
  }

  /** Starts the actual playback of the prepared track (with or without lyrics). */
  function beginPlayback(lyrics: Lyrics | null): void {
    if (!canvas || !audioCtx || !pendingBuffer || !pendingAnalysis) return;
    demo?.stop();
    demo = null;
    activeLyrics = lyrics;
    activeMotion = motionFor(lyrics, pendingAnalysis);
    currentAnalysis = pendingAnalysis;
    player = new Player(audioCtx, pendingBuffer, CONFIG.playback.loop);
    player.onEnded = endOfTrack;
    engine = new VisualEngine(
      canvas,
      pendingAnalysis,
      player,
      CONFIG,
      lyrics ?? undefined,
      activeMotion
    );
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

      // 2. Analyse complète de la piste (hors ligne).
      phase = 'analyzing';
      status = 'listening through the whole track';
      const pcm = await resampleToMono(buffer, CONFIG.analysis.targetSampleRate);
      const analysis: TrackAnalysis = await analyzeTrack(
        pcm,
        CONFIG.analysis.targetSampleRate,
        CONFIG.analysis,
        (p) => (progress = p)
      );

      // 3. Paroles (LRCLIB) — la piste est gardée de côté pendant ce temps.
      phase = 'lyrics';
      status = 'fetching lyrics';
      progress = null;
      const lyricsResult = await fetchLyrics(title, duration, CONFIG.lyrics);
      pendingBuffer = buffer;
      pendingAnalysis = analysis;

      if (lyricsResult.found && lyricsResult.lyrics) {
        beginPlayback(lyricsResult.lyrics);
      } else {
        // Pas de paroles : on bloque et on demande (choix produit).
        errorMsg = lyricsResult.reason ?? 'no lyrics found for this track';
        phase = 'missing';
        startDemo();
      }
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
    if (!player || ending) return; // pendant le fondu de fin, on ne relance pas
    if (player.playing) player.pause();
    else player.play();
    playing = player.playing;
    pokeUI();
  }

  function seek(fraction: number): void {
    if (!engine || !player || ending) return;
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

  /**
   * Fin de piste : on ne coupe pas net. Le noir monte sur les images, puis
   * l'accueil (et son fond animé) revient, prêt pour le lien suivant.
   * Le timer est annulé par teardown() si l'utilisateur change de piste avant.
   */
  function endOfTrack(): void {
    if (ending) return;
    ending = true;
    if (endTimer) clearTimeout(endTimer);
    endTimer = setTimeout(
      () => {
        endTimer = null;
        if (posTimer) clearInterval(posTimer);
        posTimer = null;
        newTrack();
      },
      Math.max(200, CONFIG.playback.endFadeSeconds * 1000)
    );
  }

  /** "No lyrics" screen → play the prepared track without them. */
  function playAnyway(): void {
    beginPlayback(null);
  }

  /** "No lyrics" screen → drop the prepared track, back to the input. */
  function changeTrack(): void {
    newTrack();
  }

  /** Enveloppe de loudness au temps t — sert à dimensionner le texte. */
  function energyAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) return 0.5;
    return sampleCurve(analysis.loudness, analysis.hopTime, t);
  }

  /**
   * Mise en scène des paroles. Un piste aux timings exotiques ne doit jamais
   * empêcher la lecture : en cas d'échec on retombe sur un karaoké régulier.
   */
  function motionFor(lyrics: Lyrics | null, analysis: TrackAnalysis): LineMotion[] {
    if (!lyrics) return [];
    try {
      return buildMotion(lyrics, analysis, CONFIG.lyrics.motion);
    } catch {
      return [];
    }
  }

  /** Enveloppe des basses (0..1) : c'est elle qui fait « tomber » les mots. */
  function bassAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) return 0.5;
    return sampleCurve(analysis.low, analysis.hopTime, t);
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
      if (phase === 'playing' && !ending && e.code === 'Space') {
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
    phase={phase === 'error'
      ? 'error'
      : phase === 'missing'
        ? 'missing'
        : phase === 'downloading' || phase === 'decoding' || phase === 'analyzing' || phase === 'lyrics'
          ? 'loading'
          : 'input'}
    {status}
    {progress}
    error={errorMsg}
    onSubmit={submit}
    onRetry={() => {
      if (phase === 'missing') changeTrack();
      else phase = 'input';
    }}
    onPlayAnyway={playAnyway}
  />
{:else}
  {#if activeLyrics}
    <LyricsOverlay
      lines={activeLyrics.lines}
      motion={activeMotion}
      config={CONFIG.lyrics.motion}
      getTime={() => player?.currentTime ?? 0}
      getEnergy={energyAt}
      getBass={bassAt}
    />
  {/if}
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

<!-- Fondu de fin de piste : le noir monte, puis l accueil revient. -->
<div
  class="endfade"
  class:on={ending}
  style="transition-duration: {CONFIG.playback.endFadeSeconds}s"
  aria-hidden="true"
></div>

<style>
  canvas {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    display: block;
    touch-action: none;
  }

  .endfade {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: #050508;
    opacity: 0;
    pointer-events: none;
    transition-property: opacity;
    transition-timing-function: ease;
  }

  .endfade.on {
    opacity: 1;
    pointer-events: auto;
  }
</style>
