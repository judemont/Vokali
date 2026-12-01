<script lang="ts">
  /**
   * The entry screen: a glowing wordmark, the link input and the generate
   * action — all floating over the live attract-mode visuals (the real
   * renderer runs behind this screen). Progress and errors stay calm.
   */
  import { fade } from 'svelte/transition';

  type ScreenPhase = 'input' | 'loading' | 'missing' | 'error';

  interface Props {
    phase: ScreenPhase;
    status: string;
    /** 0..1 while analyzing, null otherwise. */
    progress: number | null;
    error: string;
    onSubmit: (url: string) => void;
    onRetry: () => void;
    /** « Paroles introuvables » → jouer quand même. */
    onPlayAnyway: () => void;
  }

  let { phase, status, progress, error, onSubmit, onRetry, onPlayAnyway }: Props = $props();

  let url = $state('');

  const looksLikeYouTube = (u: string): boolean =>
    /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com\/\S+|youtu\.be\/\S+)/i.test(u.trim());

  function submit(): void {
    if (looksLikeYouTube(url)) onSubmit(url.trim());
  }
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
    /* Only a soft vignette: the live visuals behind must stay visible. */
    background: radial-gradient(ellipse 70% 60% at 50% 50%, rgba(5, 5, 8, 0.62) 30%, rgba(5, 5, 8, 0.15) 100%);
  }

  .stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2rem;
    padding: 0 1.5rem;
    width: min(460px, 90vw);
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
    max-width: 32ch;
    text-shadow: 0 1px 8px rgba(5, 5, 8, 0.9);
  }

  .status.error {
    color: #ffd9ec;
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
