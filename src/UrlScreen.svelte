<script lang="ts">
  /**
   * The Vokali home screen.
   *
   * Three layers, from calm to movement: the glowing wordmark, the entry
   * (YouTube link + generate button), and the local library — every track
   * already downloaded replays without re-downloading. The whole thing floats
   * above attract mode (the real renderer runs behind the screen).
   * Errors and progress stay calm: one line, never an alert.
   */
  import { fade } from 'svelte/transition';
  import { openExternal } from './lib/ipc';
  import type { Playlist, PlaylistMeta, TrackMeta } from './lib/ipc-types';

  type ScreenPhase = 'input' | 'loading' | 'missing' | 'playlist' | 'error';

  interface Props {
    phase: ScreenPhase;
    status: string;
    /** 0..1 during the download/analysis, null otherwise. */
    progress: number | null;
    /** Download speed ("2.41MiB/s"), displayed as-is. */
    speed: string;
    /** Tracks already downloaded on the machine, most recent first. */
    library: TrackMeta[];
    /** Playlist just read from a link, waiting for the choice of order. */
    playlist: Playlist | null;
    /** Playlists already read on this machine, most recent first. */
    playlists: PlaylistMeta[];
    error: string;
    onSubmit: (url: string) => void;
    /** 'in order' (false) or 'shuffle' (true) chosen for a playlist. */
    onStartQueue: (shuffled: boolean) => void;
    onRetry: () => void;
    /** "Lyrics not found" → play anyway. */
    onPlayAnyway: () => void;
    /** Replays a track from the library (no download). */
    onPlayTrack: (id: string) => void;
    /** Removes a track from the library. */
    onDeleteTrack: (id: string) => void;
    /** Replays a saved playlist (back to the order screen, no network). */
    onPlayPlaylist: (id: string) => void;
    /** Removes a saved playlist. */
    onDeletePlaylist: (id: string) => void;
  }

  const {
    phase,
    status,
    progress,
    speed,
    library,
    playlist,
    playlists,
    error,
    onSubmit,
    onStartQueue,
    onRetry,
    onPlayAnyway,
    onPlayTrack,
    onDeleteTrack,
    onPlayPlaylist,
    onDeletePlaylist
  }: Props = $props();

  let url = $state('');
  /** The entry is a waypoint: we aim at it as soon as the screen opens. */
  let inputEl = $state<HTMLInputElement | undefined>();

  const looksLikeYouTube = (u: string): boolean =>
    /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com\/\S+|youtu\.be\/\S+)/i.test(u.trim());

  function submit(): void {
    if (looksLikeYouTube(url)) {onSubmit(url.trim());}
  }

  function fmtDuration(seconds: number): string {
    const s = Math.max(0, Math.round(seconds));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m)}:${String(r).padStart(2, '0')}`;
  }

  /** "3 days ago" — enough to recognize a track, no more. */
  function fmtAge(addedAt: number): string {
    const days = Math.floor((Date.now() - addedAt) / 86_400_000);
    if (days <= 0) {return 'today';}
    if (days === 1) {return 'yesterday';}
    if (days < 30) {return `${String(days)} days ago`;}
    return `${String(Math.floor(days / 30))} month${days < 60 ? '' : 's'} ago`;
  }

  $effect(() => {
    if (phase === 'input' && inputEl) {inputEl.focus();}
  });
</script>

<div class="overlay" transition:fade={{ duration: 600 }}>
  <div class="stack">
    <h1 class="wordmark">vokali</h1>

    {#if phase === 'error'}
      <p class="status error">{error}</p>
      <button class="action" onclick={onRetry}>try again</button>
    {:else if phase === 'missing'}
      <p class="status error">{error}</p>
      <button class="action" onclick={onPlayAnyway}>
        <span class="ring" aria-hidden="true"></span>
        <span class="label">play without lyrics</span>
      </button>
      <button class="link-button" onclick={onRetry}>change track</button>
    {:else if phase === 'playlist' && playlist}
      <p class="playlist-name">{playlist.title}</p>
      <p class="status">{playlist.entries.length} tracks &middot; how should they play?</p>
      <div class="choices">
        <button class="choice" onclick={() => { onStartQueue(false); }}>in order</button>
        <button class="choice" onclick={() => { onStartQueue(true); }}>shuffle</button>
      </div>
      <button class="link-button" onclick={onRetry}>another link</button>
    {:else if phase === 'input'}
      <input
        class="link"
        type="url"
        spellcheck="false"
        autocomplete="off"
        placeholder="paste a YouTube link — track or playlist"
        bind:this={inputEl}
        bind:value={url}
        onkeydown={(e) => {
          if (e.key === 'Enter') {submit();}
        }}
      />
      <button class="action" onclick={submit} disabled={!looksLikeYouTube(url)}>
        <span class="ring" aria-hidden="true"></span>
        <span class="label">generate</span>
      </button>

      {#if playlists.length > 0}
        <section class="library" aria-label="your playlists">
          <h2 class="library-title">your playlists</h2>
          <ul>
            {#each playlists as list (list.id)}
              <li>
                <button
                  class="row"
                  onclick={() => { onPlayPlaylist(list.id); }}
                  title="play {list.title}"
                >
                  <span class="row-title">{list.title}</span>
                  <span class="row-meta">
                    {list.entries.length} tracks
                    <span class="dot" aria-hidden="true">·</span>
                    {fmtAge(list.addedAt)}
                  </span>
                </button>
                <button
                  class="row-delete"
                  onclick={() => { onDeletePlaylist(list.id); }}
                  aria-label="remove {list.title}"
                  title="remove"
                >
                  ×
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if library.length > 0}
        <section class="library" aria-label="your tracks">
          <h2 class="library-title">your tracks</h2>
          <ul>
            {#each library as track (track.id)}
              <li>
                <button class="row" onclick={() => { onPlayTrack(track.id); }} title="play {track.title}">
                  <span class="row-title">{track.title}</span>
                  <span class="row-meta">
                    {fmtDuration(track.duration)}
                    <span class="dot" aria-hidden="true">·</span>
                    {fmtAge(track.addedAt)}
                  </span>
                </button>
                <button
                  class="row-delete"
                  onclick={() => { onDeleteTrack(track.id); }}
                  aria-label="remove {track.title}"
                  title="remove"
                >
                  ×
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {:else}
      <p class="status">
        {status}{#if progress !== null}&nbsp;&middot;&nbsp;{Math.round(progress * 100)}%{/if}
        {#if speed}&nbsp;&middot;&nbsp;{speed}{/if}
      </p>
      <div class="bar" aria-hidden="true">
        {#if progress !== null}
          <div class="fill" style="width: {progress * 100}%"></div>
        {:else}
          <div class="fill indeterminate"></div>
        {/if}
      </div>
    {/if}
  </div>

  <button class="credit" type="button" onclick={() => { openExternal('https://jdm.coffee'); }}>
    created by JdM
  </button>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 10;
    display: grid;
    place-items: center;
    /* Only a soft vignette: the live visuals behind must stay visible. */
    background: radial-gradient(ellipse 70% 60% at 50% 50%, rgba(5, 5, 8, 0.62) 30%, rgba(5, 5, 8, 0.15) 100%);
    overflow-y: auto;
  }

  .stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2rem;
    padding: 3rem 1.5rem;
    width: min(560px, 90vw);
  }

  /* Discreet author credit, pinned to the corner of the screen. */
  .credit {
    position: absolute;
    background: none;
    border: none;
    padding: 0.4rem;
    cursor: pointer;
    right: 1.2rem;
    bottom: 0.9rem;
    color: rgba(224, 224, 240, 0.4);
    font-family: inherit;
    font-size: 0.62rem;
    font-weight: 300;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    text-shadow: 0 1px 6px rgba(5, 5, 8, 0.9);
    transition: color 0.4s ease;
  }

  .credit:hover {
    color: rgba(240, 171, 252, 0.9);
  }

  .credit:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.6);
    outline-offset: 4px;
    border-radius: 6px;
  }

  .wordmark {
    margin: 0;
    color: #ffffff;
    font-family: inherit;
    font-size: 1.6rem;
    font-weight: 200;
    letter-spacing: 0.62em;
    text-indent: 0.62em;
    text-transform: lowercase;
    text-shadow:
      0 0 18px rgba(124, 58, 237, 0.85),
      0 0 48px rgba(192, 38, 211, 0.45);
    animation: glow 4.5s ease-in-out infinite;
  }

  @keyframes glow {
    0%,
    100% {
      text-shadow:
        0 0 14px rgba(124, 58, 237, 0.6),
        0 0 40px rgba(192, 38, 211, 0.3);
    }
    50% {
      text-shadow:
        0 0 24px rgba(124, 58, 237, 0.95),
        0 0 64px rgba(192, 38, 211, 0.6),
        0 0 90px rgba(56, 189, 248, 0.25);
    }
  }

  .link {
    width: 100%;
    background: rgba(5, 5, 8, 0.55);
    border: 1px solid rgba(232, 233, 242, 0.35);
    border-radius: 999px;
    padding: 0.85rem 1.4rem;
    color: #ffffff;
    font-family: inherit;
    font-size: 0.95rem;
    font-weight: 300;
    letter-spacing: 0.05em;
    text-align: center;
    transition:
      border-color 0.4s ease,
      box-shadow 0.4s ease;
  }

  .link:focus {
    outline: none;
    border-color: rgba(192, 38, 211, 0.8);
    box-shadow:
      0 0 0 1px rgba(192, 38, 211, 0.5),
      0 0 28px rgba(124, 58, 237, 0.45);
  }

  .link::placeholder {
    color: rgba(224, 224, 240, 0.55);
  }

  .status {
    color: #e0e1ee;
    font-size: 0.78rem;
    font-weight: 300;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    text-align: center;
    line-height: 1.8;
    max-width: 34ch;
    text-shadow: 0 1px 8px rgba(5, 5, 8, 0.9);
  }

  .status.error {
    color: #ffd9ec;
  }

  /* Playlist title: the only line of the screen that is a name, not a hint. */
  .playlist-name {
    margin: 0;
    max-width: 22ch;
    color: #ffffff;
    font-size: 1.05rem;
    font-weight: 300;
    letter-spacing: 0.04em;
    line-height: 1.5;
    text-align: center;
    text-shadow: 0 1px 12px rgba(5, 5, 8, 0.9);
  }

  /* Two equal choices: no primary button, no ring, no bias. */
  .choices {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    width: 100%;
    max-width: 300px;
  }

  .choice {
    padding: 0.75rem 1.2rem;
    border-radius: 999px;
    border: 1px solid rgba(232, 233, 242, 0.25);
    background: rgba(5, 5, 8, 0.45);
    color: #e0e1ee;
    font-family: inherit;
    font-size: 0.7rem;
    font-weight: 400;
    letter-spacing: 0.34em;
    text-transform: uppercase;
    text-indent: 0.34em;
    cursor: pointer;
    transition:
      border-color 0.3s ease,
      background 0.3s ease,
      color 0.3s ease,
      box-shadow 0.3s ease;
  }

  .choice:hover {
    color: #ffffff;
    border-color: rgba(192, 38, 211, 0.75);
    background: rgba(124, 58, 237, 0.18);
    box-shadow: 0 0 24px rgba(124, 58, 237, 0.35);
  }

  .choice:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.7);
    outline-offset: 3px;
  }

  .link-button {
    background: none;
    border: none;
    padding: 0.4rem;
    color: rgba(224, 224, 240, 0.65);
    font-family: inherit;
    font-size: 0.72rem;
    font-weight: 300;
    letter-spacing: 0.24em;
    text-transform: uppercase;
    cursor: pointer;
    transition: color 0.4s ease;
  }

  .link-button:hover {
    color: #ffffff;
  }

  .link-button:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.6);
    outline-offset: 4px;
    border-radius: 6px;
  }

  .action {
    position: relative;
    background: none;
    border: none;
    cursor: pointer;
    padding: 2.4rem;
    color: #ffffff;
    font-family: inherit;
    font-size: 0.74rem;
    font-weight: 400;
    letter-spacing: 0.5em;
    text-transform: uppercase;
    text-indent: 0.5em;
    transition: color 0.6s ease;
  }

  .action:hover:not(:disabled) {
    color: #f0abfc;
  }

  .action:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.7);
    outline-offset: 8px;
    border-radius: 999px;
  }

  .action:disabled {
    cursor: default;
    opacity: 0.4;
  }

  /* A glowing ring around the word: violet core, cyan halo, slow breath. */
  .ring {
    position: absolute;
    inset: 0;
    margin: auto;
    width: 76px;
    height: 76px;
    border-radius: 50%;
    border: 1px solid rgba(240, 171, 252, 0.75);
    box-shadow:
      0 0 18px rgba(124, 58, 237, 0.55),
      inset 0 0 14px rgba(124, 58, 237, 0.35);
    animation: breathe 3.6s ease-in-out infinite;
    pointer-events: none;
  }

  @keyframes breathe {
    0%,
    100% {
      transform: scale(1);
      opacity: 0.65;
      box-shadow:
        0 0 12px rgba(124, 58, 237, 0.4),
        inset 0 0 10px rgba(124, 58, 237, 0.25);
    }
    50% {
      transform: scale(1.16);
      opacity: 1;
      box-shadow:
        0 0 30px rgba(192, 38, 211, 0.75),
        0 0 60px rgba(56, 189, 248, 0.25),
        inset 0 0 18px rgba(192, 38, 211, 0.45);
    }
  }

  /* ── local library ───────────────────────────────────────────────────────── */

  .library {
    width: 100%;
    margin-top: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .library-title {
    margin: 0 0 0.2rem;
    color: rgba(224, 224, 240, 0.55);
    font-size: 0.68rem;
    font-weight: 300;
    letter-spacing: 0.34em;
    text-transform: uppercase;
    text-align: center;
  }

  .library ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 34vh;
    overflow-y: auto;
    /* near-invisible scrollbar */
    scrollbar-width: thin;
    scrollbar-color: rgba(232, 233, 242, 0.2) transparent;
  }

  .library li {
    display: flex;
    align-items: stretch;
    gap: 2px;
  }

  .row {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.9rem;
    padding: 0.55rem 0.9rem;
    background: rgba(5, 5, 8, 0.45);
    border: 1px solid rgba(232, 233, 242, 0.1);
    border-radius: 10px;
    color: #e0e1ee;
    font-family: inherit;
    cursor: pointer;
    transition:
      border-color 0.3s ease,
      background 0.3s ease;
  }

  .row:hover {
    border-color: rgba(192, 38, 211, 0.55);
    background: rgba(124, 58, 237, 0.14);
  }

  .row:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.7);
    outline-offset: 2px;
  }

  .row-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.85rem;
    font-weight: 300;
    letter-spacing: 0.02em;
  }

  .row-meta {
    flex-shrink: 0;
    color: rgba(224, 224, 240, 0.5);
    font-size: 0.66rem;
    font-weight: 300;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .dot {
    margin: 0 0.35rem;
    opacity: 0.6;
  }

  .row-delete {
    flex-shrink: 0;
    width: 34px;
    border: 1px solid rgba(232, 233, 242, 0.1);
    border-radius: 10px;
    background: rgba(5, 5, 8, 0.45);
    color: rgba(224, 224, 240, 0.4);
    font-size: 1rem;
    font-family: inherit;
    cursor: pointer;
    transition:
      color 0.3s ease,
      border-color 0.3s ease;
  }

  .row-delete:hover {
    color: #ffd9ec;
    border-color: rgba(255, 121, 198, 0.5);
  }

  .row-delete:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.7);
    outline-offset: 2px;
  }

  .bar {
    width: 100%;
    height: 2px;
    border-radius: 2px;
    background: rgba(232, 233, 242, 0.18);
    overflow: hidden;
  }

  .fill {
    height: 100%;
    background: linear-gradient(90deg, #7c3aed, #c026d3, #38bdf8);
    box-shadow: 0 0 12px rgba(192, 38, 211, 0.7);
    transition: width 0.25s ease;
  }

  .fill.indeterminate {
    width: 40%;
    animation: slide 1.6s ease-in-out infinite;
  }

  @keyframes slide {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(280%);
    }
  }
</style>
