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
   * The component computes nothing musical: it reads the audio clock, the cues
   * prepared by `motion.ts` and two envelopes (energy, bass) and writes two
   * CSS variables per word. No allocation per frame.
   */
  import type { LyricsMotionConfig } from './lib/config';
  import type { LyricLine } from './lib/lyrics';
  import type { LineMotion, LyricMode, WordCue } from './lib/motion';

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

  let idx = $state(-1);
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
  /** Staging of the current line (synthesized if missing). */
  let lineMotion = $state<LineMotion>({ mode: 'flow', cues: [] });

  let raf = 0;
  let cursor = 0;
  /** Current word of the line (slam mode). */
  let slamWord = 0;
  let wordCursor = 0;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;

  /** Last values written per word: we avoid pointless writes. */
  const lastVis = new Float32Array(64).fill(-1);
  const lastHit = new Float32Array(64).fill(-1);
  const lastFl = new Float32Array(64).fill(-1);
  const lastTx = new Float32Array(64).fill(-1);
  const lastTy = new Float32Array(64).fill(-1);
  /** Words that go into flash, and their own offset (deterministic). */
  const wordFlash = new Uint8Array(64);
  const wordJX = new Float32Array(64);
  const wordJY = new Float32Array(64);

  const pop = $derived(
    mode === 'slam' ? cfg.slam.pop : mode === 'punch' ? cfg.punch.pop : cfg.flow.pop
  );
  const ghost = $derived(mode === 'punch' ? cfg.punch.ghost : cfg.flow.ghost);
  /** Burst amplitude: full in slam, discreet on a whole line (punch). */
  const flashScale = $derived(
    mode === 'slam' ? cfg.flash.scale : mode === 'punch' ? cfg.flash.scale * 0.4 : 0
  );
  const decay = $derived(mode === 'punch' ? cfg.punch.decay : cfg.flow.decay);

  function clamp01(v: number): number {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  /**
   * The space between two words. It has to travel through an expression: Svelte
   * drops a raw space in that position, which would glue the words together.
   */
  const WORD_SEPARATOR = ' ';

  /** Index of the line displayed at time t (-1 during an instrumental silence). */
  function findLine(t: number): number {
    if (cursor > 0 && t < lines[cursor - 1].time) {cursor = 0;} // backward seek
    while (cursor < lines.length && lines[cursor].time <= t) {cursor++;}
    const i = cursor - 1;
    if (i < 0) {return -1;}
    return t <= lines[i].end ? i : -1;
  }

  function resetWordCache(): void {
    lastVis.fill(-1);
    lastHit.fill(-1);
    lastFl.fill(-1);
    lastTx.fill(-1);
    lastTy.fill(-1);
  }

  /** Deterministic hash 0..1: same word = same flash position, on every play. */
  function hash2(a: number, b: number): number {
    let h = (a * 374761393 + b * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }

  /**
   * Decides which words of the line go into flash: the strong hits and one
   * word out of N (to keep a rhythm even in the calm passages).
   */
  function prepareWords(): void {
    const m = lineMotion;
    const n = Math.min(words.length, 64);
    for (let k = 0; k < n; k++) {
      const cue = m.cues.at(k);
      const strong = cue !== undefined && cue.strength >= cfg.flash.minStrength;
      const everyN = cfg.flash.everyN > 0 && k > 0 && k % cfg.flash.everyN === 0;
      wordFlash[k] = strong || everyN ? 1 : 0;
      wordJX[k] = hash2(idx * 31 + 7, k * 17 + 3) * 2 - 1;
      wordJY[k] = hash2(idx * 13 + 11, k * 29 + 5) * 2 - 1;
    }
  }

  /**
   * Flash intensity of a word: full during `holdSeconds` (the word drops
   * and stays at its maximum for a moment), then decays over `decay` seconds.
   */
  function flashAmount(k: number, age: number): number {
    if (wordFlash[k] === 0) {return 0;}
    const hold = Math.max(0, cfg.flash.holdSeconds);
    if (age < hold) {return 1;}
    return Math.exp(-(age - hold) / Math.max(0.04, cfg.flash.decay));
  }

  /**
   * Offset of a flash word, in vh: burst that decays, plus the rest
   * position `rest` (0 = center, 1 = stays at full `offset`).
   */
  function wordOffset(k: number, fl: number, rest: number): [number, number] {
    const gain = (rest + (1 - rest) * fl) * cfg.flash.offset;
    return [gain * wordJX[k] * cfg.flash.offsetX, gain * wordJY[k]];
  }

  /** Recomputes what is rendered (whole line, or one word in slam mode). */
  function applySlots(): void {
    if (mode !== 'slam') {
      slots = words;
      subText = lines[idx + 1]?.text ?? '';
      return;
    }
    const word = words.at(slamWord);
    slots = word === undefined ? [] : [word];
    // In slam, the small line announces the rest of the sentence (then the next one).
    const rest = words.slice(slamWord + 1).join(' ');
    subText = rest !== '' ? rest : (lines[idx + 1]?.text ?? '');
  }

  /**
   * Fallback: even distribution of the words over the line (classic karaoke).
   * Used when the staging is missing (lyrics without analysis, exotic track):
   * the lyrics stay readable and synchronized, never frozen.
   */
  function evenMotion(line: LyricLine, count: number): LineMotion {
    const span = Math.max(0.3, line.end - line.time);
    const n = Math.max(1, count);
    const cues: WordCue[] = [];
    for (let k = 0; k < n; k++) {cues.push({ time: line.time + (span * k) / n, strength: 0.5 });}
    return { mode: 'flow', cues };
  }

  function showLine(i: number): void {
    idx = i;
    resetWordCache();
    if (i < 0) {
      words = [];
      slots = [];
      subText = '';
      chorus = false;
      return;
    }
    const line = lines[i];
    words = line.text.split(/\s+/).filter((w) => w !== '');
    lineMotion = motion[i] ?? evenMotion(line, words.length);
    mode = lineMotion.mode;
    chorus = line.chorus;
    // Line size: musical energy at its instant + chorus bonus.
    const energy = getEnergy(line.time);
    boost = 1 + 0.22 * energy + (line.chorus ? 0.12 : 0);
    slamWord = 0;
    wordCursor = 0;
    applySlots();
    prepareWords();
    // Re-arms the CSS entrance (animation replayed on every line).
    enter = false;
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => {
      enter = true;
    }, 16);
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

  /** flow / punch: the whole line lights up word by word. */
  function fillFrame(t: number, lineEnd: number, m: LineMotion, bass: number): void {
    const p = pEl;
    if (!p) {return;}
    const els = p.children;
    const n = Math.min(els.length, m.cues.length);
    for (let k = 0; k < n; k++) {
      const cue = m.cues[k];
      const nextT = m.cues[k + 1]?.time ?? lineEnd;
      const span = Math.max(0.12, nextT - cue.time);
      const painted = clamp01((t - cue.time) / span);
      const lit = t >= cue.time;
      // An unsung word stays a readable shadow; sung, it rises fast.
      const vis = lit ? ghost + (1 - ghost) * (0.45 + 0.55 * painted) : ghost;
      // The pop: impulse that decays, sized by the hit + the bass.
      const hit = lit
        ? Math.exp(-(t - cue.time) / Math.max(0.05, decay)) *
          (0.45 + 0.55 * cue.strength) *
          (0.6 + 0.4 * bass)
        : 0;
      setVar(els[k], '--vis', vis, lastVis, k);
      setVar(els[k], '--hit', hit, lastHit, k);
      // Flash: size burst + halo, and an offset that decays back to center.
      const fl = lit ? flashAmount(k, t - cue.time) : 0;
      setVar(els[k], '--fl', fl, lastFl, k);
      if (cfg.flash.offsetInPunch) {
        const [tx, ty] = wordOffset(k, fl, 0);
        setVar(els[k], '--tx', tx, lastTx, k);
        setVar(els[k], '--ty', ty, lastTy, k);
      }
    }
  }

  /** slam: a single word on screen, it drops on the bass then decays. */
  function slamFrame(t: number, m: LineMotion, bass: number): void {
    const cues = m.cues;
    if (cues.length === 0) {return;}
    if (wordCursor > 0 && t < cues[wordCursor - 1].time) {wordCursor = 0;} // backward seek
    while (wordCursor < cues.length && cues[wordCursor].time <= t) {wordCursor++;}
    const k = Math.max(0, wordCursor - 1);
    if (k !== slamWord) {
      slamWord = k;
      resetWordCache();
      applySlots();
    }
    const el = pEl?.children[0];
    if (!el) {return;}
    const cue = cues[k];
    const age = Math.max(0, t - cue.time);
    const hit =
      Math.exp(-age / Math.max(0.05, cfg.slam.decay)) * (0.45 + 0.55 * cue.strength) * (0.6 + 0.4 * bass);
    const fl = flashAmount(k, age);
    setVar(el, '--vis', 1, lastVis, 0);
    setVar(el, '--hit', hit, lastHit, 0);
    setVar(el, '--fl', fl, lastFl, 0);
    // In slam the word keeps its rest position: each word drops at a
    // slightly different spot on screen (this is intended, it "dances").
    const [tx, ty] = wordOffset(k, fl, cfg.flash.restOffset);
    setVar(el, '--tx', tx, lastTx, 0);
    setVar(el, '--ty', ty, lastTy, 0);
  }

  /**
   * Advances the overlay up to the current instant. Idempotent: called by the
   * rAF loop and, as a fallback, by an interval (throttled tab, sleep).
   */
  function update(): void {
    // syncOffset < 0 = the lyrics arrive ahead of the music.
    const raw = getTime() - cfg.syncOffset;
    const t = Number.isFinite(raw) ? raw : 0;
    const i = findLine(t);
    if (i !== idx) {showLine(i);}
    if (i < 0) {return;}
    const m = lineMotion;
    const bass = clamp01(getBass(t));
    if (m.mode === 'slam') {slamFrame(t, m, bass);}
    else {fillFrame(t, lines[i].end, m, bass);}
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

  .current {
    max-width: 90vw;
    color: #ffffff;
    filter: drop-shadow(0 2px 24px rgba(124, 58, 237, 0.55));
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
    /* Flash: the word leaves slightly offset and bigger, then settles back. */
    transform: translate(calc(var(--tx, 0) * 1vh), calc(var(--ty, 0) * 1vh))
      scale(calc(1 + var(--hit, 0) * var(--pop, 0) + var(--fl, 0) * var(--flash-scale, 0)));
    transform-origin: 50% 80%;
  }

  .chorus .current {
    filter: drop-shadow(0 2px 22px rgba(192, 38, 211, 0.85)) drop-shadow(0 0 64px rgba(124, 58, 237, 0.45));
  }

  /* ── slam: one word at a time, very large, the sentence small underneath ── */
  .mode-slam .current {
    letter-spacing: -0.01em;
    filter: drop-shadow(0 4px 40px rgba(192, 38, 211, 0.6)) drop-shadow(0 0 90px rgba(124, 58, 237, 0.5));
  }

  .mode-slam .current .w {
    transform-origin: 50% 60%;
    /* White halo at the moment of the flash (--fl decays in ~0.13 s). */
    text-shadow: 0 0 calc(var(--fl, 0) * 0.45em)
      rgb(255 255 255 / calc(var(--fl, 0) * var(--flash-glow, 0.8)));
  }

  .mode-slam .next {
    font-size: clamp(0.95rem, 2.3vw, 1.6rem);
    color: rgba(255, 255, 255, 0.28);
  }

  /* ── punch: so the sung words really exist ── */
  .mode-punch .w {
    /* Discreet base + the flash adds a white halo. */
    text-shadow: 0 0 0.35em rgba(196, 181, 253, 0.35),
      0 0 calc(var(--fl, 0) * 0.4em) rgb(255 255 255 / calc(var(--fl, 0) * var(--flash-glow, 0.8)));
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
