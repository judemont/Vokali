<script lang="ts">
  /**
   * KARAOKE OVERLAY — the lyrics very large, locked to the music.
   *
   * Three stagings (chosen by `lib/motion.ts`, one per line):
   *
   *   • flow  — the whole line on one row, the words light up in
   *             order (classic karaoke), small pop on the beat.
   *   • punch — same layout, but the words not yet sung are
   *             almost dark and each word slams on the kick grid.
   *   • slam  — ONE word at a time, huge, revealed on the bass; the rest of
   *             the sentence stays small underneath so the room can follow.
   *
   * History of the bugs fixed here (do not reintroduce):
   *
   *  1. "Two lines read in parallel." A long line was rendered
   *     as a block that wrapped onto two rows, and the fill was a
   *     horizontal gradient clipped on the text — Chrome paints it PER ROW,
   *     each row restarted its sweep. Today: fitting on one
   *     row + word-by-word lighting (--vis / --hit), so always in
   *     reading order, even when a line wraps.
   *  2. "The lyrics freeze." Tracking handled by requestAnimationFrame AND
   *     by a fallback interval: a throttled tab no longer freezes the text.
   *
   * The component computes nothing musical anymore: `lib/lyricsView.ts` owns
   * the word math (and the video exporter reuses it, so an exported video
   * shows exactly what the screen shows). Here we only apply: DOM text,
   * measurement (fit), entrance animation, two CSS variables per word.
   * No allocation per frame.
   */
  import type { LyricsMotionConfig } from './lib/config';
  import type { LyricLine } from './lib/lyrics';
  import type { LineMotion, LyricMode } from './lib/motion';
  import { LyricsView } from './lib/lyricsView';

  interface Props {
    lines: LyricLine[];
    /** Precomputed staging, one element per line of `lines`. */
    motion: LineMotion[];
    /** Pop / threshold settings (CONFIG.lyrics.motion). */
    config: LyricsMotionConfig;
    getTime: () => number;
    getEnergy: (t: number) => number;
    getBass: (t: number) => number;
  }

  const { lines, motion, config: cfg, getTime, getEnergy, getBass }: Props = $props();

  /**
   * The shared karaoke state (also drives the video exporter). Rebuilt on every
   * track change: a queue hands the next track to the same mounted component,
   * and a view built once would keep showing the previous lyrics.
   */
  let view: LyricsView | undefined;

  let mode = $state<LyricMode>('flow');
  /** The current line split into words. */
  let words = $state<string[]>([]);
  /** What is actually rendered: the line, or a single word in slam mode. */
  let slots = $state<string[]>([]);
  /** Small context line under the main text. */
  let subText = $state('');
  let chorus = $state(false);
  /** Scale of the current line (energy + chorus bonus). */
  let boost = $state(1);
  /** Shrink/grow factor to fit the available width. */
  let fit = $state(1);
  /** Re-armed on every line change to play the CSS entrance. */
  let enter = $state(false);
  let pEl: HTMLParagraphElement | undefined = $state();
  let measureEl: HTMLParagraphElement | undefined = $state();
  /** Bumped on resize to redo the width measurement. */
  let viewport = $state(0);

  let raf = 0;
  /** Non-reactive trackers: which line/version the DOM already shows. */
  let domLine = -2;
  let domVersion = -1;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;

  /** Last values written per word: we avoid pointless writes. */
  const lastVis = new Float32Array(64).fill(-1);
  const lastHit = new Float32Array(64).fill(-1);
  const lastFl = new Float32Array(64).fill(-1);
  const lastTx = new Float32Array(64).fill(-1);
  const lastTy = new Float32Array(64).fill(-1);

  const pop = $derived(
    mode === 'slam' ? cfg.slam.pop : mode === 'punch' ? cfg.punch.pop : cfg.flow.pop
  );
  /** Burst amplitude: full in slam, discreet on a whole line (punch). */
  const flashScale = $derived(
    mode === 'slam' ? cfg.flash.scale : mode === 'punch' ? cfg.flash.scale * 0.4 : 0
  );

  /**
   * The space between two words. It has to travel through an expression: Svelte
   * drops a raw space in that position, which would glue the words together.
   */
  const WORD_SEPARATOR = ' ';

  function resetWordCache(): void {
    lastVis.fill(-1);
    lastHit.fill(-1);
    lastFl.fill(-1);
    lastTx.fill(-1);
    lastTy.fill(-1);
  }

  /** Writes one CSS variable per word, only if it really moved. */
  function setVar(
    el: Element,
    name: '--vis' | '--hit' | '--fl' | '--tx' | '--ty',
    value: number,
    cache: Float32Array,
    k: number
  ): void {
    const v = Math.round(value * 100) / 100;
    if (Math.abs(cache[k] - v) < 0.015) {return;}
    cache[k] = v;
    (el as HTMLElement).style.setProperty(name, v.toFixed(2));
  }

  /**
   * Advances the overlay up to the current instant. Idempotent: called by the
   * rAF loop and, as a fallback, by an interval (throttled tab, sleep).
   */
  function update(): void {
    if (!view) {
      return; // first frame after mount: the effect below has not run yet
    }
    // syncOffset < 0 = the lyrics arrive ahead of the music.
    const raw = getTime() - cfg.syncOffset;
    const t = Number.isFinite(raw) ? raw : 0;
    const f = view.at(t);
    const changed = f.lineIndex !== domLine;
    if (changed) {
      domLine = f.lineIndex;
      mode = f.mode;
      chorus = f.chorus;
      boost = f.boost;
      words = f.words;
      resetWordCache();
      // Re-arms the CSS entrance (animation replayed on every line).
      if (f.lineIndex >= 0) {
        enter = false;
        clearTimeout(enterTimer);
        enterTimer = setTimeout(() => {
          enter = true;
        }, 16);
      }
    }
    if (changed || f.version !== domVersion) {
      domVersion = f.version;
      slots = f.slots;
      subText = f.subText;
    }
    // Word states → CSS variables (only the words that really moved).
    const p = pEl;
    if (!p || f.lineIndex < 0) {return;}
    const els = p.children;
    const n = Math.min(els.length, f.states.length);
    for (let k = 0; k < n; k++) {
      const s = f.states[k];
      if (!s) {continue;} // a slot with no cue keeps its last written state
      setVar(els[k], '--vis', s.vis, lastVis, k);
      setVar(els[k], '--hit', s.hit, lastHit, k);
      setVar(els[k], '--fl', s.fl, lastFl, k);
      setVar(els[k], '--tx', s.tx, lastTx, k);
      setVar(els[k], '--ty', s.ty, lastTy, k);
    }
  }

  /**
   * Measures the line and picks the size: a single row for flow/punch,
   * and in slam the size locks onto the widest word of the line (so it
   * never jumps from one word to the next).
   */
  function fitLine(): void {
    const p = pEl;
    const m = measureEl;
    if (!p || !m) {return;}
    // Same useful width as .current (90vw) minus an anti-rounding margin,
    // minus the room the word takes at the peak of its flash (else it overflows).
    const headroom = mode === 'slam' ? 1 + Math.max(0, cfg.flash.scale) : 1;
    // We also reserve room for the horizontal offset of flash words,
    // otherwise a long word pushes off screen at the moment of its flash.
    const offsetPx =
      (cfg.flash.offset * cfg.flash.offsetX * window.innerHeight) / 100;
    const maxW = (window.innerWidth * 0.9 * 0.96 - offsetPx * 2) / headroom;
    let natural = 0;
    if (mode === 'slam') {
      for (const word of words) {
        m.textContent = word;
        natural = Math.max(natural, m.getBoundingClientRect().width);
      }
    } else {
      // We measure the same thing as what is rendered (words + spaces).
      m.replaceChildren(...Array.from(p.childNodes).map((n) => n.cloneNode(true)));
      natural = m.getBoundingClientRect().width;
    }
    if (natural <= 0) {return;}
    const scale = maxW / (natural * boost);
    fit = Math.min(mode === 'slam' ? cfg.slam.maxScale : 1, Math.max(0.08, scale));
  }

  // Measure after each line render (the DOM is up to date, and so is layout).
  $effect(() => {
    // Reading these values subscribes the effect to them: a new line, a new
    // zoom or a resized viewport all mean the line must be measured again.
    void words;
    void boost;
    void mode;
    void viewport;
    fitLine();
  });

  $effect(() => {
    const onResize = (): void => {
      viewport = window.innerWidth + window.innerHeight / 10000;
    };
    window.addEventListener('resize', onResize);
    return () => { window.removeEventListener('resize', onResize); };
  });

  // Track change (queue): rebuild the view and forget everything the DOM
  // shows, or the overlay would keep the previous track's lyrics and its line
  // counters (the component is not remounted between two prefetched tracks).
  $effect(() => {
    void lines;
    void motion;
    view = new LyricsView(lines, motion, cfg, (at) => getEnergy(at), (at) => getBass(at));
    domLine = -2;
    domVersion = -1;
    resetWordCache();
    // Blank until the next update(): no frame of stale text.
    words = [];
    slots = [];
    subText = '';
  });

  $effect(() => {
    const loop = (): void => {
      raf = requestAnimationFrame(loop);
      update();
    };
    raf = requestAnimationFrame(loop);
    // Fallback: if rAF is suspended, the text keeps advancing anyway.
    const watchdog = setInterval(update, 150);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(watchdog);
      clearTimeout(enterTimer);
    };
  });
</script>

<div
  class="lyrics mode-{mode}"
  class:chorus
  class:hidden={slots.length === 0}
  style="--boost: {boost}; --fit: {fit.toFixed(5)}; --pop: {pop}; --flash-scale: {flashScale}; --flash-glow: {cfg.flash.glow}"
>
  {#if slots.length > 0}
    <p class="current" class:enter bind:this={pEl}>
      {#each slots as word, i (i)}{#if i > 0}{WORD_SEPARATOR}{/if}<span class="w">{word}</span>{/each}
    </p>
    {#if subText !== ''}
      <p class="next">{subText}</p>
    {/if}
  {/if}
  <!-- Invisible probe: same typography as .current, never enlarged, never wrapped. -->
  <p class="measure" bind:this={measureEl} aria-hidden="true"></p>
</div>

<style>
  .lyrics {
    position: fixed;
    inset: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.4rem;
    padding: 0 5vw;
    text-align: center;
    pointer-events: none;
    user-select: none;
    transition: opacity 0.7s ease;
    --min-size: clamp(1.15rem, 2.6vw, 2.1rem);
    --base-size: clamp(2rem, 7vw, 5.2rem);
  }

  .hidden {
    opacity: 0;
  }

  .current,
  .measure {
    margin: 0;
    font-weight: 600;
    line-height: 1.14;
    letter-spacing: 0.005em;
    /* --fit brings (or pushes, in slam) the size back into the useful width;
       the floor avoids the unreadable on an exceptionally long line. */
    font-size: max(
      var(--min-size),
      calc(var(--base-size) * var(--boost, 1) * var(--fit, 1))
    );
  }

  /*
   * The glow is a text-shadow, not a drop-shadow filter.
   *
   * A filter wraps the line in an offscreen surface, re-rasterized on every
   * frame (the words animate), and older WebKitGTK tears that surface into
   * visible rectangles around very large glyphs — plus it costs a lot. A text
   * shadow is drawn by the glyph rasterizer: same glow, no surface, no seams.
   * The two custom properties are what the chorus and slam modes retune.
   */
  .current {
    --glow: 0 2px 24px rgba(124, 58, 237, 0.55);
    --glow-wide: 0 0 0 transparent;
    max-width: 90vw;
    color: #ffffff;
    opacity: 0;
  }

  /* Line entrance: CSS animation replayed through the .enter class. */
  .current.enter {
    animation: line-enter 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }

  @keyframes line-enter {
    from {
      opacity: 0;
      transform: translateY(18px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  /*
   * Each word receives two variables written in JS:
   *   --vis  opacity (readable shadow → sung word)
   *   --hit  impulse 0..1 when the word drops (size of the pop)
   */
  .w {
    display: inline-block;
    opacity: var(--vis, 0.3);
    text-shadow:
      var(--glow),
      var(--glow-wide),
      0 0 calc(var(--fl, 0) * var(--flash-blur, 0.4em))
        rgb(255 255 255 / calc(var(--fl, 0) * var(--flash-glow, 0.8)));
    /* Flash: the word leaves slightly offset and bigger, then settles back. */
    transform: translate(calc(var(--tx, 0) * 1vh), calc(var(--ty, 0) * 1vh))
      scale(calc(1 + var(--hit, 0) * var(--pop, 0) + var(--fl, 0) * var(--flash-scale, 0)));
    transform-origin: 50% 80%;
  }

  .chorus .current {
    --glow: 0 2px 22px rgba(192, 38, 211, 0.85);
    --glow-wide: 0 0 64px rgba(124, 58, 237, 0.45);
  }

  /* ── slam: one word at a time, very large, the sentence small underneath ── */
  .mode-slam .current {
    letter-spacing: -0.01em;
    --glow: 0 4px 40px rgba(192, 38, 211, 0.6);
    --glow-wide: 0 0 90px rgba(124, 58, 237, 0.5);
    --flash-blur: 0.45em;
  }

  .mode-slam .current .w {
    transform-origin: 50% 60%;
  }

  .mode-slam .next {
    font-size: clamp(0.95rem, 2.3vw, 1.6rem);
    color: rgba(255, 255, 255, 0.28);
  }

  /* ── punch: so the sung words really exist ── */
  .mode-punch .current {
    /* A faint lilac halo under the white letters. */
    --glow-wide: 0 0 0.35em rgba(196, 181, 253, 0.35);
  }

  .measure {
    position: fixed;
    top: 0;
    left: -100000px;
    width: max-content;
    max-width: none;
    white-space: nowrap;
    visibility: hidden;
    --fit: 1;
    --boost: 1;
  }

  /* The probe measures layout, not effects: no pop, no opacity. */
  .measure .w {
    transform: none;
    opacity: 1;
  }

  .next {
    margin: 0;
    max-width: 80vw;
    font-size: clamp(0.9rem, 2.1vw, 1.35rem);
    font-weight: 300;
    letter-spacing: 0.06em;
    color: rgba(255, 255, 255, 0.35);
    text-shadow: 0 2px 12px rgba(5, 5, 8, 0.9);
  }
</style>
