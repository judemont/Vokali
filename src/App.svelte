<script lang="ts">
  /**
   * VOKALI — the app shell: one track, or a whole playlist, at a time.
   *
   * A session owns three things: one AudioContext, one WebGL engine and one
   * queue. Switching tracks therefore costs nothing (no context, no shader),
   * and the next track of a playlist is prepared while the current one plays —
   * which is what leaves no silence between two songs.
   */
  import { onMount } from 'svelte';
  import {
    deletePlaylist,
    deleteTrack,
    isDesktop,
    linkInfo,
    listLibrary,
    listPlaylists,
    onDownloadProgress,
    openDevtools,
    playlistEntries,
    quitApp,
    savePlaylist
  } from './lib/ipc';
  import type { LinkInfo, Playlist, PlaylistEntry, PlaylistMeta, TrackMeta } from './lib/ipc-types';
  import { CONFIG } from './lib/config';
  import { sampleCurve, type TrackAnalysis } from './lib/analysis';
  import { DemoAttract } from './lib/demo';
  import { VisualEngine } from './lib/engine';
  import type { Lyrics, LyricsDebug } from './lib/lyrics';
  import type { LineMotion } from './lib/motion';
  import { ExportCancelled, startExport, type ExportRun, type ExportStats } from './lib/export';
  import { Player, createAudioContext } from './lib/player';
  import { prepareTrack, type PreparedTrack, type PrepareStage } from './lib/prepare';
  import { shuffleEntries } from './lib/queue';
  import DebugPanel from './DebugPanel.svelte';
  import LyricsOverlay from './Lyrics.svelte';
  import Transport from './Transport.svelte';
  import UpdateNotice from './UpdateNotice.svelte';
  import UrlScreen from './UrlScreen.svelte';

  type Phase =
    | 'input'
    | 'downloading'
    | 'decoding'
    | 'analyzing'
    | 'lyrics'
    | 'missing'
    | 'playlist'
    | 'playing'
    | 'error';

  /** What the home screen says while each preparation stage runs. */
  const STAGE_STATUS: Record<PrepareStage, string> = {
    downloading: 'downloading audio',
    decoding: 'decoding audio',
    analyzing: 'listening through the whole track',
    lyrics: 'fetching lyrics'
  };

  let phase = $state<Phase>('input');
  let status = $state('');
  let progress = $state<number | null>(null);
  let errorMsg = $state('');
  let title = $state('');
  /** Metadata of the track being prepared, for the lyrics lookup and export. */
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
  /** Lyrics staging (one style + cues per line), computed once per track. */
  let activeMotion = $state<LineMotion[]>([]);
  /** End-of-track fade: the black rises, then the home screen comes back. */
  let ending = $state(false);
  /** Local library (tracks already downloaded, most recent first). */
  let library = $state<TrackMeta[]>([]);
  /** Playlists already read on this machine, most recent first. */
  let playlists = $state<PlaylistMeta[]>([]);
  /** Speed shown during the download ("2.41MiB/s"). */
  let speed = $state('');
  /** Video export: null = idle, 0..1 while running (button in the transport). */
  let exportProgress = $state<number | null>(null);
  /** Seconds of export left, from the measured frame rate (null = unknown). */
  let exportEta = $state<number | null>(null);
  /** Export phase timings (F8 debug panel) — how the pace spends itself. */
  let exportStats = $state<ExportStats | null>(null);
  /** Short-lived message at the bottom (export saved / track skipped). */
  let exportToast = $state('');
  /** Playlist read from the link, waiting for the choice of order. */
  let playlistInfo = $state<Playlist | null>(null);
  /** Queue in play order; empty while a single track plays. */
  let queue = $state<PlaylistEntry[]>([]);
  let queueIndex = $state(-1);

  /** Next track of the queue, if any (transport + prefetch). */
  const nextEntry = $derived(entryAt(queueIndex + 1));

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
  let pendingPrepared: PreparedTrack | null = null;
  /** Track prepared in advance for the queue (the gapless part). */
  let prefetched: PreparedTrack | null = null;
  /** Invalidates a prefetch whose track is no longer the next one. */
  let prefetchToken = 0;
  let currentAnalysis: TrackAnalysis | null = null;

  // ── session lifecycle ─────────────────────────────────────────────────────

  function startDemo(): void {
    // Never while a track owns the canvas: two renderers, one GL context.
    if (demo || !canvas || engine) {
      return;
    }
    demo = new DemoAttract(canvas, CONFIG);
    demo.start();
  }

  function ensureContext(): AudioContext {
    audioCtx ??= createAudioContext();
    return audioCtx;
  }

  function stopTimers(): void {
    if (posTimer) {
      clearInterval(posTimer);
    }
    posTimer = null;
    if (endTimer) {
      clearTimeout(endTimer);
    }
    endTimer = null;
    if (uiTimer) {
      clearTimeout(uiTimer);
    }
    uiTimer = null;
  }

  /** Full reset: no track, no queue, no context — back to the home screen. */
  function teardown(): void {
    stopTimers();
    ending = false;
    demo?.stop();
    demo = null;
    engine?.stop();
    engine = null;
    player?.stop();
    player = null;
    void audioCtx?.close().catch(() => undefined);
    audioCtx = null;
    pendingPrepared = null;
    prefetched = null;
    prefetchToken += 1;
    queue = [];
    queueIndex = -1;
    playlistInfo = null;
    currentAnalysis = null;
    currentMeta = null;
    lyricsDebug = null;
    debugVisible = false;
    activeLyrics = null;
    activeMotion = [];
    position = 0;
    duration = 0;
  }

  /**
   * Silence between two tracks that are not ready yet: the sound and the
   * frames stop, but the AudioContext and the GL context stay alive for the
   * next track (re-creating them would cost far more than the wait).
   */
  function pauseSession(): void {
    stopTimers();
    player?.stop();
    player = null;
    engine?.halt();
    playing = false;
    position = 0;
    duration = 0;
    activeLyrics = null;
    activeMotion = [];
    currentAnalysis = null;
    pendingPrepared = null;
    // A prefetch in flight is now for a track that will not play next.
    prefetched = null;
    prefetchToken += 1;
  }

  function startPositionTimer(): void {
    if (posTimer) {
      clearInterval(posTimer);
    }
    posTimer = setInterval(() => {
      if (!player) {
        return;
      }
      position = player.currentTime;
      playing = player.playing;
    }, 250);
  }

  /** Starts the prepared track for real (with lyrics, or without them). */
  function beginPlayback(): void {
    const prepared = pendingPrepared;
    if (!prepared || !canvas) {
      return;
    }
    pendingPrepared = null;
    const ctx = ensureContext();
    demo?.stop();
    demo = null;
    activeLyrics = prepared.lyrics;
    activeMotion = prepared.motion;
    currentAnalysis = prepared.analysis;
    currentMeta = prepared.meta;
    title = prepared.meta.title;
    lyricsDebug = prepared.debug;
    player?.stop();
    player = new Player(ctx, prepared.buffer, CONFIG.playback.loop);
    player.onEnded = endOfTrack;
    // Source of truth for the transport bar: the buffer actually playing.
    duration = player.duration;
    position = 0;
    // The engine outlives the track: only the timeline and the player change.
    const visual = engine ?? new VisualEngine(canvas, CONFIG);
    engine = visual;
    visual.load(prepared.analysis, player, prepared.lyrics ?? undefined, prepared.motion);
    visual.start();
    player.play();
    playing = true;
    phase = 'playing';
    document.title = `${title} — Vokali`;
    scheduleHide();
    startPositionTimer();
    void prefetchUpcoming();
  }

  /** Holds a prepared track and starts it — or asks before playing it dry. */
  function stagePrepared(prepared: PreparedTrack): void {
    pendingPrepared = prepared;
    currentMeta = prepared.meta;
    title = prepared.meta.title;
    lyricsDebug = prepared.debug;
    if (prepared.lyrics) {
      beginPlayback();
      return;
    }
    // In a queue, the evening must not stop for one track without lyrics.
    if (queue.length > 0) {
      notify(`no lyrics for ${prepared.meta.title} — playing without them`);
      beginPlayback();
      return;
    }
    // Single track: we block and ask (product choice). The debug panel opens
    // by itself here: this is exactly the moment it is useful.
    errorMsg = 'no lyrics found for this track';
    phase = 'missing';
    debugVisible = true;
    startDemo();
  }

  // ── preparing a track ─────────────────────────────────────────────────────

  /**
   * Prepares an entry with the home screen showing what it is doing. Throws:
   * the caller decides whether a failure ends the evening or just the track.
   */
  async function prepareVisible(
    entry: PlaylistEntry,
    known: TrackMeta | null = null
  ): Promise<PreparedTrack> {
    return await prepareTrack(entry, {
      ctx: ensureContext(),
      config: CONFIG,
      known,
      onStage: (stage) => {
        phase = stage;
        status = STAGE_STATUS[stage];
        progress = null;
        speed = '';
      },
      onProgress: (percent) => {
        progress = percent;
      },
      onDownload: (event) => {
        status =
          event.stage === 'ytdlp' ? 'installing the downloader (first launch)' : 'downloading audio';
        progress = event.percent;
        speed = event.speed ?? '';
      }
    });
  }

  /** Prepares and starts one entry; a failure lands on the error screen. */
  async function loadEntry(entry: PlaylistEntry, known: TrackMeta | null = null): Promise<void> {
    if (!canvas) {
      return;
    }
    try {
      stagePrepared(await prepareVisible(entry, known));
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Prepares the next track of the queue while the current one plays.
   * Deliberately silent: a prefetch that fails is simply retried, visibly,
   * when the track actually comes up.
   */
  async function prefetchUpcoming(): Promise<void> {
    if (!CONFIG.queue.prefetchNext) {
      return;
    }
    const next = nextEntry;
    if (!next || prefetched?.meta.id === next.id) {
      return;
    }
    const token = ++prefetchToken;
    try {
      const prepared = await prepareTrack(next, { ctx: ensureContext(), config: CONFIG });
      if (token === prefetchToken) {
        prefetched = prepared;
      }
    } catch {
      // Ignored on purpose: see above.
    }
  }

  /** Takes the prefetched track if it is the one we are about to play. */
  function takePrefetched(id: string): PreparedTrack | null {
    if (prefetched?.meta.id !== id) {
      return null;
    }
    const ready = prefetched;
    prefetched = null;
    return ready;
  }

  // ── queue ─────────────────────────────────────────────────────────────────

  /** Bounds-checked read: a queue index may point past the end. */
  function entryAt(index: number): PlaylistEntry | null {
    return index >= 0 && index < queue.length ? queue[index] : null;
  }

  /** Moves to the next entry; false when the queue is over. */
  function advanceQueue(): boolean {
    if (queueIndex < 0 || queueIndex + 1 >= queue.length) {
      return false;
    }
    queueIndex += 1;
    return true;
  }

  /**
   * Plays the entry the queue now points at: instant when it was prefetched,
   * prepared on the spot otherwise. A track that cannot be prepared is skipped
   * with a message instead of ending the evening.
   */
  async function switchToCurrent(): Promise<void> {
    const entry = entryAt(queueIndex);
    if (!entry) {
      newTrack();
      return;
    }
    const ready = takePrefetched(entry.id);
    pauseSession();
    if (ready) {
      stagePrepared(ready);
      return;
    }
    let current: PlaylistEntry | null = entry;
    while (current) {
      try {
        stagePrepared(await prepareVisible(current));
        return;
      } catch (err) {
        notify(describeError(err));
        if (!advanceQueue()) {
          fail(err);
          return;
        }
        current = entryAt(queueIndex);
      }
    }
  }

  // ── user actions ──────────────────────────────────────────────────────────

  async function submit(url: string): Promise<void> {
    if (!canvas) {
      return;
    }
    teardown();
    let link: LinkInfo;
    try {
      link = await linkInfo(url);
    } catch {
      fail('that does not look like a YouTube link');
      return;
    }
    if (link.kind === 'playlist') {
      await loadPlaylist(url);
      return;
    }
    phase = 'downloading';
    status = 'preparing the download';
    await loadEntry({ id: link.id, title: '', duration: 0 });
  }

  /** Reads the playlist, then asks the user how it should play. */
  async function loadPlaylist(url: string): Promise<void> {
    phase = 'downloading';
    status = 'reading the playlist';
    progress = null;
    speed = '';
    const stop = onDownloadProgress((event) => {
      if (event.stage === 'ytdlp') {
        status = 'installing the downloader (first launch)';
      }
    });
    try {
      const playlist = await playlistEntries(url);
      playlistInfo = playlist;
      phase = 'playlist';
      status = '';
      // The list is saved as soon as it is read: replaying it later costs
      // nothing (and each track it points at ends up cached by the library).
      void savePlaylist(playlist)
        .then(() => {
          void refreshLibrary();
        })
        .catch(() => undefined);
    } catch (err) {
      fail(err);
    } finally {
      stop();
    }
  }

  /** The order chosen on the home screen becomes the queue. */
  function startQueue(shuffled: boolean): void {
    const playlist = playlistInfo;
    if (!playlist) {
      return;
    }
    queue = shuffled ? shuffleEntries(playlist.entries) : playlist.entries.slice();
    queueIndex = 0;
    const first = entryAt(0);
    if (!first) {
      fail('this playlist is empty');
      return;
    }
    void loadEntry(first);
  }

  /** Replays a track from the local library: no re-download. */
  async function playFromLibrary(id: string): Promise<void> {
    if (!canvas) {
      return;
    }
    teardown();
    const meta = library.find((track) => track.id === id) ?? null;
    if (!meta) {
      fail('this track is no longer in your library');
      return;
    }
    phase = 'decoding';
    status = 'reading your library';
    await loadEntry({ id: meta.id, title: meta.title, duration: meta.duration }, meta);
  }

  /** Deletes a track from the library (audio + meta). */
  async function removeFromLibrary(id: string): Promise<void> {
    library = await deleteTrack(id);
  }

  /** A saved playlist, straight back to the order screen (no network). */
  function playFromSavedPlaylist(id: string): void {
    const saved = playlists.find((list) => list.id === id) ?? null;
    if (!saved) {
      return;
    }
    playlistInfo = { id: saved.id, title: saved.title, entries: saved.entries };
    phase = 'playlist';
    status = '';
  }

  /** Removes a saved playlist. */
  async function removeFromPlaylists(id: string): Promise<void> {
    playlists = await deletePlaylist(id);
  }

  async function refreshLibrary(): Promise<void> {
    [library, playlists] = await Promise.all([listLibrary(), listPlaylists()]);
  }

  // ── transport ─────────────────────────────────────────────────────────────

  function togglePlay(): void {
    if (!player || ending) {
      return;
    } // during the end fade, we do not restart
    if (player.playing) {
      player.pause();
    } else {
      player.play();
    }
    playing = player.playing;
    pokeUI();
  }

  function seek(fraction: number): void {
    if (!engine || !player || ending) {
      return;
    }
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

  /** Skips to the next track of the queue (or home after the last one). */
  function skip(): void {
    if (ending || !player) {
      return;
    }
    if (advanceQueue()) {
      void switchToCurrent();
      return;
    }
    finishQueue();
  }

  /**
   * End of the track list: we do not cut abruptly. The black rises over the
   * images, then the home screen comes back, ready for the next link. The timer
   * is cancelled by teardown() if the user changes track first.
   */
  function finishQueue(): void {
    ending = true;
    if (endTimer) {
      clearTimeout(endTimer);
    }
    endTimer = setTimeout(
      () => {
        endTimer = null;
        newTrack();
      },
      Math.max(200, CONFIG.playback.endFadeSeconds * 1000)
    );
  }

  /** Called by the player when a track ends and is not looped. */
  function endOfTrack(): void {
    if (ending) {
      return;
    }
    if (advanceQueue()) {
      void switchToCurrent();
      return;
    }
    finishQueue();
  }

  /** "No lyrics" screen → play the prepared track without them. */
  function playAnyway(): void {
    beginPlayback();
  }

  /** "No lyrics" / playlist screen → drop what was prepared, back to the input. */
  function changeTrack(): void {
    newTrack();
  }

  /** Loudness envelope at time t — used to size the text. */
  function energyAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) {
      return 0.5;
    }
    return sampleCurve(analysis.loudness, analysis.hopTime, t);
  }

  /** Bass envelope (0..1): this is what makes the words "drop". */
  function bassAt(t: number): number {
    const analysis = currentAnalysis;
    if (!analysis) {
      return 0.5;
    }
    return sampleCurve(analysis.low, analysis.hopTime, t);
  }

  // ── messages ──────────────────────────────────────────────────────────────

  /**
   * The text of a failure, whatever shape it arrives in.
   *
   * Tauri rejects a command with the string the Rust side returned, not with
   * an Error: testing `instanceof Error` alone turned every real reason
   * ("could not start FFmpeg", an FFmpeg stderr tail…) into "the export
   * failed". One line, visibly shortened, is better than a mystery.
   */
  function describeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : 'the export failed';
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    if (oneLine === '') {
      return 'something went wrong';
    }
    return oneLine.length > 220 ? `${oneLine.slice(0, 220)}…` : oneLine;
  }

  /** Ends the session on the error screen (keeps the festive backdrop). */
  function fail(err: unknown): void {
    teardown();
    errorMsg = describeError(err);
    phase = 'error';
    startDemo();
  }

  function notify(message: string): void {
    exportToast = message;
    if (toastTimer) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      exportToast = '';
      toastTimer = null;
    }, 6000);
  }

  // ── video export ──────────────────────────────────────────────────────────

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
    if (!analysis || !meta) {
      return;
    }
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
        if (err instanceof ExportCancelled) {
          notify('export cancelled');
        } else {
          notify(describeError(err));
        }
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
    if (uiTimer) {
      clearTimeout(uiTimer);
    }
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
      if (phase === 'playing') {
        pokeUI();
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      // App shortcuts: the app no longer has a native menu bar, everything is
      // caught here to stay consistent from one platform to another.
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        // Ctrl+N = back to the link, whatever the blocking screen.
        if (phase === 'playing' || phase === 'missing' || phase === 'playlist' || phase === 'error') {
          newTrack();
        }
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
        // Valid during playback, on the "no lyrics" and playlist screens.
        if (phase === 'playing' || phase === 'missing' || phase === 'playlist' || phase === 'error') {
          e.preventDefault();
          newTrack();
        }
        return;
      }
      if (phase === 'playing' && !ending && (e.key === 's' || e.key === 'S') && queue.length > 0) {
        // Skip: invisible until you need it, one key during the party.
        e.preventDefault();
        skip();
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
        : phase === 'playlist'
          ? 'playlist'
          : phase === 'downloading' ||
              phase === 'decoding' ||
              phase === 'analyzing' ||
              phase === 'lyrics'
            ? 'loading'
            : 'input'}
    {status}
    {progress}
    {speed}
    {library}
    {playlists}
    playlist={playlistInfo}
    error={errorMsg}
    onSubmit={submit}
    onStartQueue={startQueue}
    onPlayTrack={(id: string) => void playFromLibrary(id)}
    onDeleteTrack={(id: string) => void removeFromLibrary(id)}
    onPlayPlaylist={(id: string) => { playFromSavedPlaylist(id); }}
    onDeletePlaylist={(id: string) => void removeFromPlaylists(id)}
    onRetry={() => {
      if (phase === 'missing' || phase === 'playlist') {
        changeTrack();
      } else {
        phase = 'input';
      }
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
    canSkip={queue.length > 0}
    nextTitle={nextEntry?.title ?? ''}
    onTogglePlay={togglePlay}
    onSeek={seek}
    onSkip={skip}
    onExport={toggleExport}
    onNewTrack={newTrack}
  />
{/if}

<!-- Update: discreet, on the home screen only. -->
<UpdateNotice visible={phase === 'input' || phase === 'missing' || phase === 'playlist' || phase === 'error'} />
<!-- Export result / failure / skip message, shown wherever the user is. -->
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
