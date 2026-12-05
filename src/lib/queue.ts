/**
 * QUEUE — pure helpers for playlist playback.
 *
 * The queue itself (`entries` + current index) lives in `App.svelte` as plain
 * state; this module only holds the parts worth testing on their own.
 */

/**
 * Fisher–Yates shuffle on a copy.
 *
 * The playlist order is never mutated (the user may go back to it), and the
 * randomness is injectable so the result is reproducible in a test.
 */
export function shuffleEntries<T>(entries: readonly T[], random: () => number = Math.random): T[] {
  const out = entries.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const current = out[i];
    out[i] = out[j];
    out[j] = current;
  }
  return out;
}
