<script lang="ts">
  import { tick } from 'svelte';
  import { AudioEngine } from './lib/audio-engine';
  import { Renderer } from './lib/renderer';
  import { PALETTES, AUTO_ROTATE_MS, type Palette } from './lib/palettes';
  import { requestWakeLock } from './lib/wake-lock';
  import './app.css';

  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let started = false;
  let showSettings = false;
  let paletteIndex = 0;
  let autoRotate = false;
  let micActive = false;
  let fileActive = false;
  let fileName = '';
  let status = '';
  let renderer: Renderer | null = null;
  let autoTimer: ReturnType<typeof setInterval> | null = null;
  let fileInput: HTMLInputElement;
  let canvasEl: HTMLCanvasElement;
  let lastTap = 0;

  const engine = new AudioEngine();
  // Slower smoothing under reduced motion.
  engine.smoothing = reducedMotion ? 0.05 : 0.12;

  const palette = (): Palette => PALETTES[paletteIndex];

  async function start(): Promise<void> {
    started = true;
    await tick();
    void requestWakeLock();
    const canvas: HTMLCanvasElement = canvasEl;
    renderer = new Renderer(
      canvas,
      (dt) => engine.update(dt),
      palette,
      () => reducedMotion,
    );
    renderer.start();
    setTimeout(() => void engine.startMic().then(() => {
      micActive = true;
    }).catch(() => {
      status = 'Mic blocked — open settings to pick an audio file.';
    }), 100);
  }

  function onCanvasTap(): void {
    const now = performance.now();
    if (now - lastTap < 300) {
      showSettings = !showSettings;
    } else {
      showSettings = true;
    }
    lastTap = now;
    if (showSettings) {
      setTimeout(() => {
        if (showSettings) showSettings = false;
      }, 6000);
    }
  }

  function selectPalette(i: number): void {
    paletteIndex = i;
    autoRotate = false;
  }

  function toggleAuto(): void {
    autoRotate = !autoRotate;
    if (autoTimer) clearInterval(autoTimer);
    if (autoRotate) {
      autoTimer = setInterval(() => {
        paletteIndex = (paletteIndex + 1) % PALETTES.length;
      }, AUTO_ROTATE_MS);
    }
  }

  async function useMic(): Promise<void> {
    try {
      await engine.startMic();
      micActive = true;
      fileActive = false;
      status = '';
    } catch {
      status = 'Microphone unavailable.';
    }
  }

  async function onFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      await engine.playFile(file);
      fileActive = true;
      micActive = false;
      fileName = file.name;
      status = '';
    } catch {
      status = 'Could not play that file.';
    }
  }

  function fullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void document.documentElement.requestFullscreen();
    }
  }
</script>

{#if !started}
  <main class="landing">
    <h1>Ambiflux</h1>
    <p>an ambient visualizer for your TV</p>
    <button on:click={start}>Start</button>
    <p class="hint">
      Cast this tab, then tap the screen for settings.<br />
      Mic needs a tap — use an audio file if it's blocked.
    </p>
  </main>
{:else}
  <canvas class="visual" bind:this={canvasEl} on:click={onCanvasTap}></canvas>

  {#if showSettings}
    <div class="overlay" role="presentation" on:mousedown|stopPropagation>
      <div class="row">
        {#each PALETTES as p, i}
          <button
            class="swatch {i === paletteIndex ? 'active' : ''}"
            style="background: linear-gradient(135deg, {p.colors[0]}, {p.colors[1]} 55%, {p.colors[2]})"
            title={p.name}
            on:click={() => selectPalette(i)}
          ></button>
        {/each}
      </div>
      <div class="row">
        <button on:click={toggleAuto}>
          {autoRotate ? 'Auto ✓' : 'Auto rotate'}
        </button>
        <button on:click={useMic}>Mic {micActive ? '✓' : ''}</button>
        <button on:click={() => fileInput.click()}>File {fileActive ? '✓' : ''}</button>
        <button on:click={fullscreen}>Full screen</button>
      </div>
      {#if fileName}
        <p class="meta">{fileName}</p>
      {/if}
      {#if status}
        <p class="meta">{status}</p>
      {/if}
      <input
        bind:this={fileInput}
        type="file"
        accept="audio/*"
        style="display: none"
        on:change={onFile}
      />
    </div>
  {/if}
{/if}

<style>
  .landing {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    background: radial-gradient(ellipse at 50% 60%, #141821, #07080c);
    text-align: center;
  }
  .landing h1 {
    font-weight: 300;
    font-size: 2.4rem;
    letter-spacing: 0.35em;
    margin: 0;
    color: #d8d2c8;
  }
  .landing p {
    margin: 0;
    color: #6f6c66;
    font-size: 0.95rem;
  }
  .landing button {
    margin-top: 2rem;
    font-size: 1.15rem;
    letter-spacing: 0.2em;
    padding: 0.9rem 3.5rem;
    border-radius: 999px;
    border: 1px solid #3a3f4a;
    background: rgba(255, 255, 255, 0.04);
    color: #e8e4de;
    cursor: pointer;
    transition: background 0.3s;
  }
  .landing button:hover {
    background: rgba(255, 255, 255, 0.1);
  }
  .hint {
    margin-top: 2.5rem;
    font-size: 0.8rem;
    line-height: 1.6;
  }

  canvas.visual {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    cursor: pointer;
  }

  .overlay {
    position: fixed;
    left: 50%;
    bottom: 4vh;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    align-items: center;
    padding: 1.1rem 1.4rem;
    border-radius: 18px;
    background: rgba(10, 11, 16, 0.72);
    backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.08);
    animation: fade 0.35s ease;
  }
  @keyframes fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .row {
    display: flex;
    gap: 0.6rem;
    align-items: center;
  }
  .swatch {
    width: 44px;
    height: 28px;
    border-radius: 8px;
    border: 2px solid transparent;
    cursor: pointer;
    opacity: 0.65;
    transition: opacity 0.2s, border-color 0.2s;
  }
  .swatch.active {
    opacity: 1;
    border-color: #e8e4de;
  }
  .overlay button {
    font-size: 0.85rem;
    padding: 0.45rem 0.9rem;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.05);
    color: #d8d4cc;
    cursor: pointer;
  }
  .overlay button:hover {
    background: rgba(255, 255, 255, 0.12);
  }
  .meta {
    margin: 0;
    font-size: 0.75rem;
    color: #8a867e;
    max-width: 60vw;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
