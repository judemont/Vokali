<script lang="ts">
  /**
   * The entry screen: one elegant input for a YouTube link, one action, and
   * calm progress/error text while the server downloads and the browser
   * analyzes the track. No menus, no settings.
   */
  import { fade } from 'svelte/transition';

  type ScreenPhase = 'input' | 'downloading' | 'decoding' | 'analyzing' | 'error';

  interface Props {
    phase: ScreenPhase;
    status: string;
    /** 0..1 while analyzing, null otherwise. */
    progress: number | null;
    error: string;
    onSubmit: (url: string) => void;
    onRetry: () => void;
  }

  let { phase, status, progress, error, onSubmit, onRetry }: Props = $props();

  let url = $state('');

  const looksLikeYouTube = (u: string): boolean =>
    /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com\/\S+|youtu\.be\/\S+)/i.test(u.trim());

  function submit(): void {
    if (looksLikeYouTube(url)) onSubmit(url.trim());
  }
</script>

<div class="overlay" transition:fade={{ duration: 600 }}>
  <div class="stack">
    {#if phase === 'error'}
      <p class="status">{error}</p>
      <button class="action" onclick={onRetry}>try again</button>
    {:else if phase === 'input'}
      <input
        class="link"
        type="url"
        spellcheck="false"
        autocomplete="off"
        placeholder="paste a YouTube link"
        bind:value={url}
        onkeydown={(e) => {
          if (e.key === 'Enter') submit();
        }}
      />
      <button class="action" onclick={submit} disabled={!looksLikeYouTube(url)}>
        <span class="ring" aria-hidden="true"></span>
        <span class="label">generate</span>
      </button>
    {:else}
      <p class="status">
        {status}{#if progress !== null}&nbsp;&middot;&nbsp;{Math.round(progress * 100)}%{/if}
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
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 10;
    display: grid;
    place-items: center;
    background: rgba(5, 5, 8, 0.6);
    backdrop-filter: blur(6px);
  }

  .stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.8rem;
    padding: 0 1.5rem;
    width: min(420px, 90vw);
  }

  .link {
    width: 100%;
    background: none;
    border: none;
    border-bottom: 1px solid rgba(207, 208, 221, 0.25);
    padding: 0.6rem 0.2rem;
    color: #e8e9f2;
    font-family: inherit;
    font-size: 0.85rem;
    font-weight: 300;
    letter-spacing: 0.06em;
    text-align: center;
    transition: border-color 0.5s ease;
  }

  .link:focus {
    outline: none;
    border-bottom-color: rgba(207, 208, 221, 0.6);
  }

  .link::placeholder {
    color: rgba(143, 144, 163, 0.6);
  }

  .status {
    color: #8f90a3;
    font-size: 0.72rem;
    font-weight: 300;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    text-align: center;
    line-height: 1.8;
    max-width: 30ch;
  }

  .action {
    position: relative;
    background: none;
    border: none;
    cursor: pointer;
    padding: 2.4rem;
    color: #cfd0dd;
    font-family: inherit;
    font-size: 0.72rem;
    font-weight: 300;
    letter-spacing: 0.5em;
    text-transform: uppercase;
    text-indent: 0.5em;
    transition: color 0.8s ease;
  }

  .action:hover:not(:disabled) {
    color: #ffffff;
  }

  .action:focus-visible {
    outline: 1px solid rgba(207, 208, 221, 0.5);
    outline-offset: 8px;
    border-radius: 999px;
  }

  .action:disabled {
    cursor: default;
    opacity: 0.35;
  }

  .ring {
    position: absolute;
    inset: 0;
    margin: auto;
    width: 72px;
    height: 72px;
    border-radius: 50%;
    border: 1px solid rgba(207, 208, 221, 0.35);
    animation: breathe 4.5s ease-in-out infinite;
    pointer-events: none;
  }

  @keyframes breathe {
    0%,
    100% {
      transform: scale(1);
      opacity: 0.45;
    }
    50% {
      transform: scale(1.14);
      opacity: 0.95;
    }
  }

  .bar {
    width: 100%;
    height: 1px;
    background: rgba(207, 208, 221, 0.12);
    overflow: hidden;
  }

  .fill {
    height: 100%;
    background: rgba(207, 208, 221, 0.75);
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
