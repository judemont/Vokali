<script lang="ts">
  import { onMount } from 'svelte';
  import { deleteTrack, downloadTrack, isDesktop, listLibrary, onDownloadProgress, openDevtools, quitApp, readTrack } from './lib/ipc';
  import type { TrackMeta } from './lib/ipc-types';
  import { CONFIG } from './lib/config';
  import { analyzeTrack, sampleCurve, type TrackAnalysis } from './lib/analysis';
  import { DemoAttract } from './lib/demo';
  import { VisualEngine } from './lib/engine';
  import { fetchLyrics, type Lyrics, type LyricsDebug } from './lib/lyrics';
  import { buildMotion, type LineMotion } from './lib/motion';
  import { ExportCancelled, startExport, type ExportRun, type ExportStats } from './lib/export';
  import { Player, createAudioContext } from './lib/player';
  import DebugPanel from './DebugPanel.svelte';
  import LyricsOverlay from './Lyrics.svelte';
  import Transport from './Transport.svelte';
  import UpdateNotice from './UpdateNotice.svelte';
  import UrlScreen from './UrlScreen.svelte';

  type Phase = 'input' | 'downloading' | 'decoding' | 'analyzing' | 'lyrics' | 'missing' | 'playing' | 'error';

  let phase = $state<Phase>('input');
  let status = $state('');
  let progress = $state<number | null>(null);
  let errorMsg = $state('');
  let title = $state('');
  /** Metadata of the track being prepared, for the lyrics lookup. */
  let currentMeta = $state<TrackMeta | null>(null);
  /** Debug overlay (F8) and the lyrics lookup it shows. */
  let debugVisible = $state(false);
  let lyricsDebug = $state<LyricsDebug | null>(null);
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);
  let uiVisible = $state(false);
  /** Displayed lyrics (karaoke) — null when the track plays without lyrics. */
  let activeLyrics = $state<Lyrics | null>(null);
  /** Lyrics staging (one style + cues per line), computed once. */
  let activeMotion = $state<LineMotion[]>([]);
  /** End-of-track fade: the black rises, then the home screen comes back. */
  let ending = $state(false);
  /** Local library (tracks already downloaded, most recent first). */
  let library = $state<TrackMeta[]>([]);
  /** Speed shown during the download ("2.41MiB/s"). */
  let speed = $state('');
  /** Video export: null = idle, 0..1 while running (button in the transport). */
  let exportProgress = $state<number | null>(null);
  /** Seconds of export left, from the measured frame rate (null = unknown). */
  let exportEta = $state<number | null>(null);
  /** Export phase timings (F8 debug panel) — how the pace spends itself. */
  let exportStats = $state<ExportStats | null>(null);
  /** Short-lived message at the bottom (export saved / failed). */
  let exportToast = $state('');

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
  /** Running export — deliberately survives a track change (independent job). */
  let exportRun: ExportRun | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** Track ready to play, held back while the "no lyrics" screen is up. */
  let pendingBuffer: AudioBuffer | null = null;
  let pendingAnalysis: TrackAnalysis | null = null;
  let currentAnalysis: TrackAnalysis | null = null;

  // ── lifecycle of one track ────────────────────────────────────────────────

  function startDemo(): void {
    if (demo || !canvas) {return;}
    demo = new DemoAttract(canvas, CONFIG);
    demo.start();
  }

  function teardown(): void {
    if (posTimer) {clearInterval(posTimer);}
    posTimer = null;
    if (endTimer) {clearTimeout(endTimer);}
    endTimer = null;
    ending = false;
    if (uiTimer) {clearTimeout(uiTimer);}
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
    currentMeta = null;
    lyricsDebug = null;
    debugVisible = false;
    activeLyrics = null;
    activeMotion = [];
    // No track in memory: the transport bar must not keep anything.
    position = 0;
    duration = 0;
  }

  /** Starts the actual playback of the prepared track (with or without lyrics). */
  function beginPlayback(lyrics: Lyrics | null): void {
    if (!canvas || !audioCtx || !pendingBuffer || !pendingAnalysis) {return;}
    demo?.stop();
    demo = null;
    activeLyrics = lyrics;
    activeMotion = motionFor(lyrics, pendingAnalysis);
    currentAnalysis = pendingAnalysis;
    player = new Player(audioCtx, pendingBuffer, CONFIG.playback.loop);
    player.onEnded = endOfTrack;
    // Source of truth for the transport bar: the buffer actually playing.
    // (Replay from the library does not go through prepareTrack, which was
    // until now the only place where `duration` was set — hence a bar
    // stuck at 0% on replayed tracks.)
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
    if (!canvas) {return;}
    teardown();
    phase = 'downloading';
    status = 'preparing the downloader';
    progress = null;
    speed = '';
    // Progress pushed by the main process: install yt-dlp, then audio.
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

  /** Replays a track from the local library: no re-download. */
  async function playFromLibrary(id: string): Promise<void> {
    if (!canvas) {return;}
    teardown();
    phase = 'decoding';
    status = 'reading from your library';
    progress = null;
    speed = '';
    try {
      const bytes = await readTrack(id);
      const meta = library.find((t) => t.id === id);
      title = meta?.title ?? 'Untitled';
      // The export button needs the track id (audio muxing) — keep the meta.
      currentMeta = meta ?? null;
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

  /** Deletes a track from the library (audio + meta). */
  async function removeFromLibrary(id: string): Promise<void> {
    library = await deleteTrack(id);
  }

  async function refreshLibrary(): Promise<void> {
    library = await listLibrary();
  }

  /**
   * Rest of the pipeline once the track is (down)loaded: decoding, full
   * offline analysis, lyrics, then playback.
   */
  async function prepareTrack(meta: TrackMeta): Promise<void> {
    currentMeta = meta;
    title = meta.title;
    phase = 'decoding';
    status = 'decoding audio';
    audioCtx = createAudioContext();
    const bytes = await readTrack(meta.id);
    const buffer = await decodeBytes(bytes);

    // Full analysis of the track (offline).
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

  /** Audio decoding with an error message that keeps its meaning. */
  async function decodeBytes(bytes: ArrayBuffer): Promise<AudioBuffer> {
    audioCtx ??= createAudioContext();
    // Exact copy: the buffer arrives by IPC transfer and must be an
    // ArrayBuffer exactly the size of the file for decodeAudioData.
    const exact = bytes.slice(0);
    try {
      return await audioCtx.decodeAudioData(exact);
    } catch {
      throw new Error('the downloaded audio could not be decoded — update the app and retry');
    }
  }

  /**
   * LRCLIB lyrics: synchronized lines plus, when LRCLIB provides it, the
   * word-by-word timing (word-sync, instant — no more local transcription).
   */
  async function fetchLyricsFor(buffer: AudioBuffer, analysis: TrackAnalysis): Promise<void> {
    phase = 'lyrics';
    status = 'fetching lyrics';
    progress = null;
    const lyricsResult = await fetchLyrics(
      {
        title,
        duration: buffer.duration,
        artist: currentMeta?.artist,
        album: currentMeta?.album,
        uploader: currentMeta?.uploader
      },
      CONFIG.lyrics
    );
    pendingBuffer = buffer;
    pendingAnalysis = analysis;
    lyricsDebug = lyricsResult.debug ?? null;

    if (lyricsResult.found && lyricsResult.lyrics) {
      beginPlayback(lyricsResult.lyrics);
    } else {
      // No lyrics: we block and ask (product choice). The debug panel opens
      // by itself here: this is exactly the moment it is useful.
      errorMsg = lyricsResult.reason ?? 'no lyrics found for this track';
      phase = 'missing';
      debugVisible = true;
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
    if (!player || ending) {return;} // during the end fade, we do not restart
    if (player.playing) {player.pause();}
    else {player.play();}
    playing = player.playing;
    pokeUI();
  }

  function seek(fraction: number): void {
    if (!engine || !player || ending) {return;}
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
   * End of track: we do not cut abruptly. The black rises over the images, then
   * the home screen (and its animated backdrop) comes back, ready for the next
   * link. The timer is cancelled by teardown() if the user changes track first.
   */
  function endOfTrack(): void {
    if (ending) {return;}
    ending = true;
    if (endTimer) {clearTimeout(endTimer);}
    endTimer = setTimeout(
      () => {
        endTimer = null;
        if (posTimer) {clearInterval(posTimer);}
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

  /** Loudness envelope at time t — used to size the text. */
  function energyAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) {return 0.5;}
    return sampleCurve(analysis.loudness, analysis.hopTime, t);
  }

  /**
   * Lyrics staging. A track with exotic timings must never prevent playback:
   * on failure we fall back to a regular karaoke.
   */
  function motionFor(lyrics: Lyrics | null, analysis: TrackAnalysis): LineMotion[] {
    if (!lyrics) {return [];}
    try {
      return buildMotion(lyrics, analysis, CONFIG.lyrics.motion);
    } catch {
      return [];
    }
  }

  /** Bass envelope (0..1): this is what makes the words "drop". */
  function bassAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) {return 0.5;}
    return sampleCurve(analysis.low, analysis.hopTime, t);
  }

  // ── video export ───────────────────────────────────────────────────────────

  /** Shows a short message at the bottom (where the transport lives). */
  /**
   * The text of a failure, whatever shape it arrives in.
   *
   * Tauri rejects a command with the string the Rust side returned, not with
   * an Error: testing `instanceof Error` alone turned every real reason
   * ("could not start FFmpeg", an FFmpeg stderr tail…) into "the export
   * failed". One line, visibly shortened, is better than a mystery.
   */
  function failureText(err: unknown): string {
    const raw =
      err instanceof Error ? err.message : typeof err === 'string' ? err : 'the export failed';
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    if (oneLine === '') {return 'the export failed';}
    return oneLine.length > 220 ? `${oneLine.slice(0, 220)}…` : oneLine;
  }

  function notify(message: string): void {
    exportToast = message;
    if (toastTimer) {clearTimeout(toastTimer);}
    toastTimer = setTimeout(() => {
      exportToast = '';
      toastTimer = null;
    }, 6000);
  }

  /**
   * The download button: renders the current karaoke into a video. The
   * export runs off-screen and keeps going if the user changes track —
   * only the button (or closing the app) stops it.
   */
  function toggleExport(): void {
    if (exportRun) {
      exportRun.cancel();
      return;
    }
    const analysis = currentAnalysis;
    const meta = currentMeta;
    if (!analysis || !meta) {return;}
    if (!isDesktop()) {
      notify('video export is only available in the app');
      return;
    }
    exportProgress = 0;
    exportEta = null;
    exportRun = startExport(
      {
        analysis,
        lyrics: activeLyrics,
        motion: activeMotion,
        duration: player?.duration ?? meta.duration,
        trackId: meta.id,
        title
      },
      CONFIG,
      (p, secondsLeft) => {
        exportProgress = p;
        // Shown once the pace settles (the first frames are misleadingly
        // fast — the encoder pipe is still empty).
        exportEta = p > 0.03 ? secondsLeft : null;
      },
      (stats) => {
        exportStats = stats;
      }
    );
    void exportRun.promise
      .then((path) => {
        notify(`video saved: ${path}`);
      })
      .catch((err: unknown) => {
        // A cancel is a choice, not a failure: no red message for it.
        if (err instanceof ExportCancelled) {notify('export cancelled');}
        else {notify(failureText(err));}
      })
      .finally(() => {
        exportRun = null;
        exportProgress = null;
        exportEta = null;
        exportStats = null;
      });
  }

  // ── auto-hiding UI ────────────────────────────────────────────────────────

  function pokeUI(): void {
    uiVisible = true;
    if (uiTimer) {clearTimeout(uiTimer);}
    uiTimer = setTimeout(() => {
      uiVisible = false;
    }, 3000);
  }

  function scheduleHide(): void {
    pokeUI();
  }

  onMount(() => {
    startDemo();
    // Local library: it fills the home screen (instant re-listening).
    void refreshLibrary();
    const onPointerMove = (): void => {
      if (phase === 'playing') {pokeUI();}
    };
    const onKey = (e: KeyboardEvent): void => {
      // App shortcuts: the app no longer has a native menu bar, everything is
      // caught here to stay consistent from one platform to another.
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        // Ctrl+N = back to the link, whatever the blocking screen.
        if (phase === 'playing' || phase === 'missing' || phase === 'error') {newTrack();}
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
      if (e.key === 'F8') {
        // Debug overlay: word-sync? which LRCLIB entry won?
        e.preventDefault();
        debugVisible = !debugVisible;
        return;
      }
      if (e.key === 'Escape') {
        // Escape = immediate stop and back to the home screen (to change track).
        // Valid during playback, on the "no lyrics" screen and on error.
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
      if (phase === 'missing') {changeTrack();}
      else {phase = 'input';}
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
    {exportProgress}
    {exportEta}
    onTogglePlay={togglePlay}
    onSeek={seek}
    onExport={toggleExport}
    onNewTrack={newTrack}
  />
{/if}

<!-- Update: discreet, on the home screen only. -->
<UpdateNotice visible={phase === 'input' || phase === 'missing' || phase === 'error'} />
<!-- Export result / failure message, shown wherever the user is. -->
{#if exportToast !== ''}
  <div class="toast" role="status">{exportToast}</div>
{/if}
<DebugPanel
  visible={debugVisible}
  phase={phase}
  {title}
  meta={currentMeta}
  debug={lyricsDebug}
  lyrics={activeLyrics}
  {exportStats}
/>

<!-- End-of-track fade: the black rises, then the home screen comes back. -->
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

  .toast {
    position: fixed;
    left: 50%;
    bottom: 8.5rem;
    z-index: 60;
    transform: translateX(-50%);
    max-width: 80vw;
    padding: 0.55rem 1rem;
    border-radius: 999px;
    background: rgba(12, 12, 18, 0.85);
    color: #cfd0dd;
    font-size: 0.72rem;
    font-weight: 300;
    letter-spacing: 0.06em;
    text-align: center;
    pointer-events: none;
    animation: toast-in 0.4s ease;
  }

  @keyframes toast-in {
    from {
      opacity: 0;
      transform: translate(-50%, 6px);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  }

  .endfade.on {
    opacity: 1;
    pointer-events: auto;
  }
</style>
