<script lang="ts">
  import { onMount } from 'svelte';
  import { deleteTrack, downloadTrack, listLibrary, onDownloadProgress, openDevtools, quitApp, readTrack } from './lib/ipc';
  import type { TrackMeta } from './lib/ipc-types';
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
  /** Bibliothèque locale (morceaux déjà téléchargés, plus récents d'abord). */
  let library = $state<TrackMeta[]>([]);
  /** Vitesse affichée pendant le téléchargement (« 2.41MiB/s »). */
  let speed = $state('');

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
    // Aucune piste en mémoire : la barre de lecture ne doit rien garder.
    position = 0;
    duration = 0;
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
    // Source de vérité de la barre de lecture : le buffer réellement joué.
    // (La relecture depuis la bibliothèque ne passe pas par prepareTrack, qui
    // était jusqu'ici le seul endroit où `duration` était renseignée — d'où
    // une barre figée à 0 % sur les morceaux rejoués.)
    duration = player.duration;
    position = 0;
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
    document.title = `${title} — Vokali`;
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
    status = 'preparing the downloader';
    progress = null;
    speed = '';
    // Progression poussée par le main : install yt-dlp, puis audio.
    const stopProgress = onDownloadProgress((p) => {
      if (p.stage === 'ytdlp') {
        status = 'installing the downloader (first launch)';
      } else {
        status = 'downloading audio';
      }
      progress = p.percent;
      speed = p.speed ?? '';
    });
    try {
      const meta = await downloadTrack(url);
      stopProgress();
      void refreshLibrary();
      await prepareTrack(meta);
    } catch (err) {
      stopProgress();
      teardown();
      errorMsg = err instanceof Error ? err.message : 'something went wrong';
      phase = 'error';
      startDemo(); // the error screen keeps the festive backdrop too
    }
  }

  /** Re-joue un morceau de la bibliothèque locale : pas de re-téléchargement. */
  async function playFromLibrary(id: string): Promise<void> {
    if (!canvas) return;
    teardown();
    phase = 'decoding';
    status = 'reading from your library';
    progress = null;
    speed = '';
    try {
      const bytes = await readTrack(id);
      const meta = library.find((t) => t.id === id);
      title = meta?.title ?? 'Untitled';
      phase = 'analyzing';
      status = 'listening through the whole track';
      const buffer = await decodeBytes(bytes);
      const pcm = await resampleToMono(buffer, CONFIG.analysis.targetSampleRate);
      const analysis: TrackAnalysis = await analyzeTrack(
        pcm,
        CONFIG.analysis.targetSampleRate,
        CONFIG.analysis,
        (p) => (progress = p)
      );
      await fetchLyricsFor(buffer, analysis);
    } catch (err) {
      teardown();
      errorMsg = err instanceof Error ? err.message : 'this track could not be read';
      phase = 'error';
      startDemo();
    }
  }

  /** Supprime un morceau de la bibliothèque (audio + méta). */
  async function removeFromLibrary(id: string): Promise<void> {
    library = await deleteTrack(id);
  }

  async function refreshLibrary(): Promise<void> {
    library = await listLibrary();
  }

  /**
   * Suite du pipeline une fois la piste (télé)chargée : décodage, analyse
   * complète hors ligne, paroles, puis lecture.
   */
  async function prepareTrack(meta: TrackMeta): Promise<void> {
    title = meta.title;
    phase = 'decoding';
    status = 'decoding audio';
    const AudioCtor = window.AudioContext;
    if (!AudioCtor) throw new Error('Web Audio is not supported in this browser');
    audioCtx = new AudioCtor();
    const bytes = await readTrack(meta.id);
    const buffer = await decodeBytes(bytes);

    // Analyse complète de la piste (hors ligne).
    phase = 'analyzing';
    status = 'listening through the whole track';
    const pcm = await resampleToMono(buffer, CONFIG.analysis.targetSampleRate);
    const analysis: TrackAnalysis = await analyzeTrack(
      pcm,
      CONFIG.analysis.targetSampleRate,
      CONFIG.analysis,
      (p) => (progress = p)
    );

    await fetchLyricsFor(buffer, analysis);
  }

  /** Décodage audio avec un message d'erreur qui garde son sens. */
  async function decodeBytes(bytes: ArrayBuffer): Promise<AudioBuffer> {
    if (!audioCtx) {
      const AudioCtor = window.AudioContext;
      if (!AudioCtor) throw new Error('Web Audio is not supported in this browser');
      audioCtx = new AudioCtor();
    }
    // Copie exacte : le buffer arrive par transfert IPC et doit être un
    // ArrayBuffer pile à la taille du fichier pour decodeAudioData.
    const exact = bytes.slice(0);
    try {
      return await audioCtx.decodeAudioData(exact);
    } catch {
      throw new Error('the downloaded audio could not be decoded — update the app and retry');
    }
  }

  /**
   * Paroles LRCLIB : lignes synchronisées +, quand LRCLIB le fournit, le
   * timing mot par mot (word-sync, instantané — plus de transcription locale).
   */
  async function fetchLyricsFor(buffer: AudioBuffer, analysis: TrackAnalysis): Promise<void> {
    phase = 'lyrics';
    status = 'fetching lyrics';
    progress = null;
    const lyricsResult = await fetchLyrics(title, buffer.duration, CONFIG.lyrics);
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
    document.title = 'Vokali';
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
    // Bibliothèque locale : elle remplit l'accueil (re-écoute instantanée).
    void refreshLibrary();
    const onPointerMove = (): void => {
      if (phase === 'playing') pokeUI();
    };
    const onKey = (e: KeyboardEvent): void => {
      // Raccourcis applicatifs : l'app n'a plus de barre de menu native, tout
      // est capté ici pour rester cohérent d'une plateforme à l'autre.
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        // Ctrl+N = revenir au lien, quel que soit l'écran bloquant.
        if (phase === 'playing' || phase === 'missing' || phase === 'error') newTrack();
        return;
      }
      if (mod && (e.key === 'q' || e.key === 'Q')) {
        e.preventDefault();
        void quitApp();
        return;
      }
      if (mod && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        window.location.reload();
        return;
      }
      if (e.key === 'F12') {
        e.preventDefault();
        void openDevtools();
        return;
      }
      if (e.key === 'Escape') {
        // Échap = arrêt immédiat et retour à l'accueil (pour changer de morceau).
        // Valable pendant la lecture, sur l'écran « sans paroles » et en erreur.
        if (phase === 'playing' || phase === 'missing' || phase === 'error') {
          e.preventDefault();
          newTrack();
        }
        return;
      }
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
    {speed}
    {library}
    error={errorMsg}
    onSubmit={submit}
    onPlayTrack={(id: string) => void playFromLibrary(id)}
    onDeleteTrack={(id: string) => void removeFromLibrary(id)}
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
