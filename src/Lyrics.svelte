<script lang="ts">
  /**
   * KARAOKE OVERLAY — les paroles en très grand, calées sur la musique.
   *
   * Trois mises en scène (choisies par `lib/motion.ts`, une par ligne) :
   *
   *   • flow  — toute la ligne sur une rangée, les mots s'éclairent dans
   *             l'ordre (karaoké classique), petit pop à l'appui.
   *   • punch — même mise en page, mais les mots pas encore chantés sont
   *             presque éteints et chaque mot claque sur la grille de kicks.
   *   • slam  — UN mot à la fois, énorme, révélé sur les basses ; la suite de
   *             la phrase reste en petit dessous pour que la salle suive.
   *
   * Historique des bugs corrigés ici (ne pas réintroduire) :
   *
   *  1. « Deux lignes se lisent en parallèle. » Une ligne longue était rendue
   *     comme un bloc qui passait sur deux rangées, et le remplissage était un
   *     dégradé horizontal clippé sur le texte — Chrome le peint PAR RANGÉE,
   *     chaque rangée redémarrait son balayage. Aujourd'hui : fitting sur une
   *     rangée + éclairage mot par mot (--vis / --hit), donc toujours dans
   *     l'ordre de lecture, même quand une ligne se replie.
   *  2. « Les paroles se figent. » Suivi assuré par requestAnimationFrame ET
   *     par un intervalle de secours : un onglet étranglé ne fige plus le texte.
   *
   * Le composant ne calcule rien de musical : il lit l'horloge audio, les cues
   * préparés par `motion.ts` et deux enveloppes (énergie, basses) et écrit deux
   * variables CSS par mot. Pas d'allocation par frame.
   */
  import type { LyricsMotionConfig } from './lib/config';
  import type { LyricLine } from './lib/lyrics';
  import type { LineMotion, LyricMode, WordCue } from './lib/motion';

  interface Props {
    lines: LyricLine[];
    /** Mise en scène précalculée, un élément par ligne de `lines`. */
    motion: LineMotion[];
    /** Réglages du pop / des seuils (CONFIG.lyrics.motion). */
    config: LyricsMotionConfig;
    getTime: () => number;
    getEnergy: (t: number) => number;
    getBass: (t: number) => number;
  }

  let { lines, motion, config: cfg, getTime, getEnergy, getBass }: Props = $props();

  let idx = $state(-1);
  let mode = $state<LyricMode>('flow');
  /** La ligne courante découpée en mots. */
  let words = $state<string[]>([]);
  /** Ce qui est réellement rendu : la ligne, ou un seul mot en mode slam. */
  let slots = $state<string[]>([]);
  /** Petite ligne de contexte sous le texte principal. */
  let subText = $state('');
  let chorus = $state(false);
  /** Échelle de la ligne courante (énergie + bonus refrain). */
  let boost = $state(1);
  /** Facteur de réduction/agrandissement pour tenir dans la largeur. */
  let fit = $state(1);
  /** Ré-armé à chaque changement de ligne pour jouer l'entrée CSS. */
  let enter = $state(false);
  let pEl: HTMLParagraphElement | undefined = $state();
  let measureEl: HTMLParagraphElement | undefined = $state();
  /** Bumpé au redimensionnement pour refaire la mesure de largeur. */
  let viewport = $state(0);
  /** Mise en scène de la ligne courante (synthétisée si elle manque). */
  let lineMotion = $state<LineMotion>({ mode: 'flow', cues: [] });

  let raf = 0;
  let cursor = 0;
  /** Mot courant de la ligne (mode slam). */
  let slamWord = 0;
  let wordCursor = 0;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;

  /** Dernières valeurs écrites par mot : on évite les écritures inutiles. */
  const lastVis = new Float32Array(64).fill(-1);
  const lastHit = new Float32Array(64).fill(-1);
  const lastFl = new Float32Array(64).fill(-1);
  const lastTx = new Float32Array(64).fill(-1);
  const lastTy = new Float32Array(64).fill(-1);
  /** Mots qui partent en flash, et leur décalage propre (déterministes). */
  const wordFlash = new Uint8Array(64);
  const wordJX = new Float32Array(64);
  const wordJY = new Float32Array(64);

  const pop = $derived(
    mode === 'slam' ? cfg.slam.pop : mode === 'punch' ? cfg.punch.pop : cfg.flow.pop
  );
  const ghost = $derived(mode === 'punch' ? cfg.punch.ghost : cfg.flow.ghost);
  /** Ampleur du burst : plein en slam, discret sur une ligne entière (punch). */
  const flashScale = $derived(
    mode === 'slam' ? cfg.flash.scale : mode === 'punch' ? cfg.flash.scale * 0.4 : 0
  );
  const decay = $derived(mode === 'punch' ? cfg.punch.decay : cfg.flow.decay);

  function clamp01(v: number): number {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  /** Index de la ligne affichée à l'instant t (-1 dans un silence instrumental). */
  function findLine(t: number): number {
    if (cursor > 0 && t < lines[cursor - 1].time) cursor = 0; // seek arrière
    while (cursor < lines.length && lines[cursor].time <= t) cursor++;
    const i = cursor - 1;
    if (i < 0) return -1;
    return t <= lines[i].end ? i : -1;
  }

  function resetWordCache(): void {
    lastVis.fill(-1);
    lastHit.fill(-1);
    lastFl.fill(-1);
    lastTx.fill(-1);
    lastTy.fill(-1);
  }

  /** Hash déterministe 0..1 : même mot = même position de flash, à chaque lecture. */
  function hash2(a: number, b: number): number {
    let h = (a * 374761393 + b * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }

  /**
   * Décide quels mots de la ligne partent en flash : les appuis forts et un
   * mot sur N (pour garder du rythme même dans les passages calmes).
   */
  function prepareWords(): void {
    const m = lineMotion;
    const n = Math.min(words.length, 64);
    for (let k = 0; k < n; k++) {
      const cue = m.cues[k];
      const strong = cue !== undefined && cue.strength >= cfg.flash.minStrength;
      const everyN = cfg.flash.everyN > 0 && k > 0 && k % cfg.flash.everyN === 0;
      wordFlash[k] = strong || everyN ? 1 : 0;
      wordJX[k] = hash2(idx * 31 + 7, k * 17 + 3) * 2 - 1;
      wordJY[k] = hash2(idx * 13 + 11, k * 29 + 5) * 2 - 1;
    }
  }

  /**
   * Intensité du flash d'un mot : plein pendant `holdSeconds` (le mot tombe
   * et reste un instant à son maximum), puis retombe en `decay` secondes.
   */
  function flashAmount(k: number, age: number): number {
    if (wordFlash[k] === 0) return 0;
    const hold = Math.max(0, cfg.flash.holdSeconds);
    if (age < hold) return 1;
    return Math.exp(-(age - hold) / Math.max(0.04, cfg.flash.decay));
  }

  /**
   * Décalage d'un mot flash, en vh : burst qui retombe, plus la position de
   * repos `rest` (0 = centre, 1 = reste à fond de `offset`).
   */
  function wordOffset(k: number, fl: number, rest: number): [number, number] {
    const gain = (rest + (1 - rest) * fl) * cfg.flash.offset;
    return [gain * wordJX[k] * cfg.flash.offsetX, gain * wordJY[k]];
  }

  /** Recalcule ce qui est rendu (ligne entière, ou un mot en mode slam). */
  function applySlots(): void {
    if (mode !== 'slam') {
      slots = words;
      subText = lines[idx + 1]?.text ?? '';
      return;
    }
    const word = words[slamWord];
    slots = word === undefined ? [] : [word];
    // En slam, la petite ligne annonce la suite de la phrase (puis la suivante).
    const rest = words.slice(slamWord + 1).join(' ');
    subText = rest !== '' ? rest : (lines[idx + 1]?.text ?? '');
  }

  /**
   * Repli : répartition régulière des mots sur la ligne (karaoké classique).
   * Utilisé si la mise en scène manque (paroles sans analyse, piste exotique) :
   * les paroles restent lisibles et synchronisées, jamais figées.
   */
  function evenMotion(line: LyricLine, count: number): LineMotion {
    const span = Math.max(0.3, line.end - line.time);
    const n = Math.max(1, count);
    const cues: WordCue[] = [];
    for (let k = 0; k < n; k++) cues.push({ time: line.time + (span * k) / n, strength: 0.5 });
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
    // Taille de la ligne : énergie musicale de son instant + bonus refrain.
    const energy = getEnergy(line.time);
    boost = 1 + 0.22 * energy + (line.chorus ? 0.12 : 0);
    slamWord = 0;
    wordCursor = 0;
    applySlots();
    prepareWords();
    // Ré-arme l'entrée CSS (animation rejouée à chaque ligne).
    enter = false;
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => {
      enter = true;
    }, 16);
  }

  /** Écrit une variable CSS par mot, seulement si elle a vraiment bougé. */
  function setVar(
    el: Element,
    name: '--vis' | '--hit' | '--fl' | '--tx' | '--ty',
    value: number,
    cache: Float32Array,
    k: number
  ): void {
    const v = Math.round(value * 100) / 100;
    if (Math.abs(cache[k] - v) < 0.015) return;
    cache[k] = v;
    (el as HTMLElement).style.setProperty(name, v.toFixed(2));
  }

  /** flow / punch : toute la ligne s'éclaire mot par mot. */
  function fillFrame(t: number, lineEnd: number, m: LineMotion, bass: number): void {
    const p = pEl;
    if (!p) return;
    const els = p.children;
    const n = Math.min(els.length, m.cues.length);
    for (let k = 0; k < n; k++) {
      const cue = m.cues[k];
      const nextT = m.cues[k + 1]?.time ?? lineEnd;
      const span = Math.max(0.12, nextT - cue.time);
      const painted = clamp01((t - cue.time) / span);
      const lit = t >= cue.time;
      // Un mot non chanté reste une ombre lisible ; chanté, il monte vite.
      const vis = lit ? ghost + (1 - ghost) * (0.45 + 0.55 * painted) : ghost;
      // Le pop : impulsion qui retombe, dimensionnée par l'appui + les basses.
      const hit = lit
        ? Math.exp(-(t - cue.time) / Math.max(0.05, decay)) *
          (0.45 + 0.55 * cue.strength) *
          (0.6 + 0.4 * bass)
        : 0;
      setVar(els[k], '--vis', vis, lastVis, k);
      setVar(els[k], '--hit', hit, lastHit, k);
      // Flash : burst de taille + halo, et un décalage qui retombe au centre.
      const fl = lit ? flashAmount(k, t - cue.time) : 0;
      setVar(els[k], '--fl', fl, lastFl, k);
      if (cfg.flash.offsetInPunch) {
        const [tx, ty] = wordOffset(k, fl, 0);
        setVar(els[k], '--tx', tx, lastTx, k);
        setVar(els[k], '--ty', ty, lastTy, k);
      }
    }
  }

  /** slam : un seul mot à l'écran, il tombe sur la basse puis retombe. */
  function slamFrame(t: number, m: LineMotion, bass: number): void {
    const cues = m.cues;
    if (cues.length === 0) return;
    if (wordCursor > 0 && t < cues[wordCursor - 1].time) wordCursor = 0; // seek arrière
    while (wordCursor < cues.length && cues[wordCursor].time <= t) wordCursor++;
    const k = Math.max(0, wordCursor - 1);
    if (k !== slamWord) {
      slamWord = k;
      resetWordCache();
      applySlots();
    }
    const el = pEl?.children[0];
    if (!el) return;
    const cue = cues[k];
    const age = Math.max(0, t - cue.time);
    const hit =
      Math.exp(-age / Math.max(0.05, cfg.slam.decay)) * (0.45 + 0.55 * cue.strength) * (0.6 + 0.4 * bass);
    const fl = flashAmount(k, age);
    setVar(el, '--vis', 1, lastVis, 0);
    setVar(el, '--hit', hit, lastHit, 0);
    setVar(el, '--fl', fl, lastFl, 0);
    // En slam le mot garde sa position de repos : chaque mot tombe à un
    // endroit légèrement différent de l'écran (c'est voulu, ça "danse").
    const [tx, ty] = wordOffset(k, fl, cfg.flash.restOffset);
    setVar(el, '--tx', tx, lastTx, 0);
    setVar(el, '--ty', ty, lastTy, 0);
  }

  /**
   * Avance l'overlay jusqu'à l'instant courant. Idempotent : appelé par la
   * boucle rAF et, en secours, par un intervalle (onglet étranglé, veille).
   */
  function update(): void {
    // syncOffset < 0 = les paroles arrivent en avance sur la musique.
    const raw = getTime() - cfg.syncOffset;
    const t = Number.isFinite(raw) ? raw : 0;
    const i = findLine(t);
    if (i !== idx) showLine(i);
    if (i < 0) return;
    const m = lineMotion;
    const bass = clamp01(getBass(t));
    if (m.mode === 'slam') slamFrame(t, m, bass);
    else fillFrame(t, lines[i].end, m, bass);
  }

  /**
   * Mesure la ligne et choisit la taille : une seule rangée pour flow/punch,
   * et en slam la taille se cale sur le mot le plus large de la ligne (donc
   * elle ne saute jamais d'un mot à l'autre).
   */
  function fitLine(): void {
    const p = pEl;
    const m = measureEl;
    if (!p || !m) return;
    // Même largeur utile que .current (90vw) moins une marge anti-arrondi,
    // moins la place que prend le mot au pic de son flash (sinon il déborde).
    const headroom = mode === 'slam' ? 1 + Math.max(0, cfg.flash.scale) : 1;
    // On réserve aussi la place du décalage horizontal des mots flash,
    // sinon un mot long repousse hors de l'écran au moment de son flash.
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
      // On mesure la même chose que ce qui est rendu (mots + espaces).
      m.replaceChildren(...Array.from(p.childNodes).map((n) => n.cloneNode(true)));
      natural = m.getBoundingClientRect().width;
    }
    if (natural <= 0) return;
    const scale = maxW / (natural * boost);
    fit = Math.min(mode === 'slam' ? cfg.slam.maxScale : 1, Math.max(0.08, scale));
  }

  // Mesure après chaque rendu de ligne (le DOM est à jour, le layout aussi).
  $effect(() => {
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
    return () => window.removeEventListener('resize', onResize);
  });

  $effect(() => {
    const loop = (): void => {
      raf = requestAnimationFrame(loop);
      update();
    };
    raf = requestAnimationFrame(loop);
    // Secours : si rAF est suspendu, le texte continue d'avancer quand même.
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
      {#each slots as word, i}{#if i > 0}{' '}{/if}<span class="w">{word}</span>{/each}
    </p>
    {#if subText !== ''}
      <p class="next">{subText}</p>
    {/if}
  {/if}
  <!-- Sonde invisible : même typo que .current, jamais agrandie, jamais repliée. -->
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
    /* --fit ramène (ou pousse, en slam) la taille dans la largeur utile ;
       le plancher évite l'illisible sur une ligne exceptionnellement longue. */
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

  /* Entrée de ligne : animation CSS rejouée via la classe .enter. */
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
   * Chaque mot reçoit deux variables écrites en JS :
   *   --vis  opacité (ombre lisible → mot chanté)
   *   --hit  impulsion 0..1 quand le mot tombe (grosseur du pop)
   */
  .w {
    display: inline-block;
    opacity: var(--vis, 0.3);
    /* Flash : le mot part légèrement décalé et plus gros, puis se recale. */
    transform: translate(calc(var(--tx, 0) * 1vh), calc(var(--ty, 0) * 1vh))
      scale(calc(1 + var(--hit, 0) * var(--pop, 0) + var(--fl, 0) * var(--flash-scale, 0)));
    transform-origin: 50% 80%;
  }

  .chorus .current {
    filter: drop-shadow(0 2px 22px rgba(192, 38, 211, 0.85)) drop-shadow(0 0 64px rgba(124, 58, 237, 0.45));
  }

  /* ── slam : un mot à la fois, très grand, la phrase en petit dessous ── */
  .mode-slam .current {
    letter-spacing: -0.01em;
    filter: drop-shadow(0 4px 40px rgba(192, 38, 211, 0.6)) drop-shadow(0 0 90px rgba(124, 58, 237, 0.5));
  }

  .mode-slam .current .w {
    transform-origin: 50% 60%;
    /* Halo blanc au moment du flash (--fl retombe en ~0.13 s). */
    text-shadow: 0 0 calc(var(--fl, 0) * 0.45em)
      rgb(255 255 255 / calc(var(--fl, 0) * var(--flash-glow, 0.8)));
  }

  .mode-slam .next {
    font-size: clamp(0.95rem, 2.3vw, 1.6rem);
    color: rgba(255, 255, 255, 0.28);
  }

  /* ── punch : que les mots chantés existent vraiment ── */
  .mode-punch .w {
    /* Base discrète + le flash ajoute un halo blanc. */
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

  /* La sonde mesure la mise en page, pas les effets : pas de pop, pas d'opacité. */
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
