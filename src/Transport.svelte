<script lang="ts">
  /**
   * The transport: the only visible UI while playing. A title, play/pause,
   * a seekable progress line and a new-track action. It fades away after a
   * few idle seconds so the art owns the screen.
   */
  import { fade } from 'svelte/transition';

  interface Props {
    visible: boolean;
    title: string;
    playing: boolean;
    position: number;
    duration: number;
    onTogglePlay: () => void;
    onSeek: (fraction: number) => void;
    onNewTrack: () => void;
  }

  let { visible, title, playing, position, duration, onTogglePlay, onSeek, onNewTrack }: Props =
    $props();

  /** Fraction lue (0..100). 0 tant que la durée n'est pas connue. */
  let percent = $derived(duration > 0 ? Math.min(100, Math.max(0, (position / duration) * 100)) : 0);

  /** mm:ss — l'avancement se lit aussi en chiffres, pas seulement au pixel. */
  function clock(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function seekFromEvent(e: MouseEvent): void {
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    onSeek(frac);
  }
</script>

{#if visible}
  <div class="transport" transition:fade={{ duration: 400 }}>
    <div class="row">
      <button class="icon" onclick={onTogglePlay} aria-label={playing ? 'Pause' : 'Play'}>
        {#if playing}
          <svg viewBox="0 0 12 12" width="12" height="12">
            <rect x="1.5" y="1" width="3" height="10" fill="currentColor" />
            <rect x="7.5" y="1" width="3" height="10" fill="currentColor" />
          </svg>
        {:else}
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M2 1 L11 6 L2 11 Z" fill="currentColor" />
          </svg>
        {/if}
      </button>
      <span class="title" title={title}>{title}</span>
      <button class="icon" onclick={onNewTrack} aria-label="New track">
        <svg viewBox="0 0 12 12" width="12" height="12">
          <path
            d="M6 1 a5 5 0 1 0 5 5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path d="M11 1 v3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.2" />
        </svg>
      </button>
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="progress" onclick={seekFromEvent} role="presentation">
      <div class="track"></div>
      <div class="played" style="width: {percent}%">
        <span class="head" aria-hidden="true"></span>
      </div>
    </div>
    <div class="timecodes">
      <span>{clock(position)}</span>
      <span class="sep" aria-hidden="true">/</span>
      <span>{clock(duration)}</span>
    </div>
  </div>
{/if}

<style>
  .transport {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 10;
    padding: 1.4rem 1.8rem 1.6rem;
    background: linear-gradient(to top, rgba(5, 5, 8, 0.85), transparent);
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 1.1rem;
  }

  .title {
    flex: 1;
    color: #cfd0dd;
    font-size: 0.72rem;
    font-weight: 300;
    letter-spacing: 0.12em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .icon {
    background: none;
    border: none;
    padding: 0.4rem;
    color: #8f90a3;
    cursor: pointer;
    display: grid;
    place-items: center;
    transition: color 0.4s ease;
  }

  .icon:hover {
    color: #ffffff;
  }

  .icon:focus-visible {
    outline: 1px solid rgba(207, 208, 221, 0.5);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .progress {
    position: relative;
    height: 18px; /* generous hit area */
    cursor: pointer;
  }

  .track {
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    height: 2px;
    transform: translateY(-50%);
    border-radius: 2px;
    background: rgba(207, 208, 221, 0.16);
  }

  .played {
    position: absolute;
    left: 0;
    top: 50%;
    height: 2px;
    transform: translateY(-50%);
    border-radius: 2px;
    /* Un trait fin sur un fond animé se perd : halo + tête de lecture lisible. */
    background: rgba(255, 255, 255, 0.9);
    box-shadow: 0 0 10px rgba(255, 255, 255, 0.45);
    transition: width 0.25s linear;
  }

  .head {
    position: absolute;
    right: -3.5px;
    top: 50%;
    width: 7px;
    height: 7px;
    transform: translateY(-50%);
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 0 12px rgba(255, 255, 255, 0.75);
  }

  .timecodes {
    display: flex;
    justify-content: flex-end;
    gap: 0.4rem;
    margin-top: -0.55rem; /* le temps colle à la barre, pas à la zone cliquable */
    color: rgba(207, 208, 221, 0.55);
    font-size: 0.68rem;
    font-weight: 300;
    letter-spacing: 0.1em;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }

  .sep {
    opacity: 0.5;
  }
</style>
