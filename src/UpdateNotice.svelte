<script lang="ts">
  /**
   * The update pill: discreet, at the bottom right of the home screen.
   *
   * It only appears on the home screen — during playback, the screen belongs
   * to the music. One click downloads, installs and restarts: the AppImage
   * replaces itself, a `.deb` simply points to the release.
   * The check is silent: offline, nothing shows up.
   */
  import { onMount } from 'svelte';

  import { checkUpdate, installUpdate } from './lib/updater';

  interface Props {
    /** Is the home screen on screen? (otherwise we stay quiet, state is kept) */
    visible: boolean;
  }

  const { visible }: Props = $props();

  type State = 'idle' | 'available' | 'downloading' | 'installing' | 'error';

  let stage = $state<State>('idle');
  let version = $state('');
  let selfUpdate = $state(true);
  /** 0..1 during the download, null when the size is unknown. */
  let percent = $state<number | null>(null);
  let failure = $state('');

  const label = $derived(
    percent === null ? 'updating' : `updating · ${String(Math.round(percent * 100))}%`
  );

  onMount(() => {
    let alive = true;
    // We let the app get going (WebGL, library) before going to the network.
    const timer = setTimeout(() => {
      void (async () => {
        const info = await checkUpdate();
        if (!alive || !info) {return;}
        version = info.version;
        selfUpdate = info.selfUpdate;
        stage = 'available';
      })();
    }, 5_000);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  async function install(): Promise<void> {
    if (stage !== 'available') {return;}
    stage = 'downloading';
    percent = 0;
    try {
      const installed = await installUpdate((progress) => {
        if (progress.phase === 'installing') {stage = 'installing';}
        else {percent = progress.percent;}
      });
      // On Linux, installUpdate restarts the app: we only get here if the
      // release disappeared between the check and the click — we stay quiet.
      if (!installed) {stage = 'idle';}
      else {stage = 'installing';}
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      stage = 'error';
    }
  }

  function retry(): void {
    stage = 'available';
    percent = null;
  }
</script>

<aside class="notice" class:on={visible && stage !== 'idle'} aria-live="polite">
  {#if stage === 'available'}
    {#if selfUpdate}
      <button type="button" class="pill live" onclick={() => void install()} title="download and restart on {version}">
        <span class="spark" aria-hidden="true"></span>
        <span class="text">v{version} available</span>
      </button>
    {:else}
      <div class="pill" title="grab the new build from GitHub — this package is managed by the system">
        <span class="text">v{version} available</span>
        <span class="hint">from GitHub</span>
      </div>
    {/if}
  {:else if stage === 'downloading'}
    <div class="pill">
      <span class="text">{label}</span>
      <span class="track" aria-hidden="true">
        <span class="fill" style="width: {(percent ?? 0) * 100}%"></span>
      </span>
    </div>
  {:else if stage === 'installing'}
    <div class="pill">
      <span class="text">installing · restarting</span>
    </div>
  {:else if stage === 'error'}
    <button type="button" class="pill failed" onclick={retry} title={failure}>
      <span class="text">update failed · retry</span>
    </button>
  {/if}
</aside>

<style>
  .notice {
    position: fixed;
    right: 1.8rem;
    bottom: 1.8rem;
    z-index: 20;
    opacity: 0;
    visibility: hidden;
    transform: translateY(8px);
    transition:
      opacity 0.6s ease,
      transform 0.6s ease,
      visibility 0.6s;
  }

  .notice.on {
    opacity: 1;
    visibility: visible;
    transform: none;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.65rem;
    padding: 0.55rem 1.05rem;
    background: rgba(5, 5, 8, 0.55);
    border: 1px solid rgba(232, 233, 242, 0.16);
    border-radius: 999px;
    color: rgba(224, 224, 240, 0.75);
    font-family: inherit;
    font-size: 0.62rem;
    font-weight: 300;
    letter-spacing: 0.24em;
    text-transform: uppercase;
    white-space: nowrap;
    backdrop-filter: blur(14px);
    transition:
      color 0.4s ease,
      border-color 0.4s ease,
      box-shadow 0.4s ease;
  }

  button.pill {
    cursor: pointer;
  }

  button.pill:hover {
    color: #ffffff;
    border-color: rgba(192, 38, 211, 0.6);
    box-shadow: 0 0 24px rgba(124, 58, 237, 0.35);
  }

  button.pill:focus-visible {
    outline: 1px solid rgba(240, 171, 252, 0.7);
    outline-offset: 4px;
  }

  /* The clickable pill breathes: it is an invitation, not an alert. */
  .live {
    color: #f0e8ff;
  }

  .spark {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #f0abfc;
    box-shadow:
      0 0 8px rgba(240, 171, 252, 0.9),
      0 0 18px rgba(124, 58, 237, 0.7);
    animation: spark 2.8s ease-in-out infinite;
  }

  @keyframes spark {
    0%,
    100% {
      opacity: 0.5;
      transform: scale(0.85);
    }
    50% {
      opacity: 1;
      transform: scale(1.15);
    }
  }

  .hint {
    color: rgba(224, 224, 240, 0.4);
    font-size: 0.56rem;
    letter-spacing: 0.18em;
  }

  .track {
    width: 84px;
    height: 2px;
    border-radius: 2px;
    background: rgba(232, 233, 242, 0.18);
    overflow: hidden;
  }

  .fill {
    display: block;
    height: 100%;
    background: linear-gradient(90deg, #7c3aed, #c026d3, #38bdf8);
    box-shadow: 0 0 10px rgba(192, 38, 211, 0.7);
    transition: width 0.3s ease;
  }

  .failed {
    color: #ffd9ec;
    border-color: rgba(255, 121, 198, 0.45);
  }
</style>
