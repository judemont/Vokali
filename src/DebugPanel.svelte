<script lang="ts">
  import type { TrackMeta } from './lib/ipc-types';
  import type { ExportStats } from './lib/export';
  import type { Lyrics, LyricsDebug } from './lib/lyrics';

  /**
   * Debug overlay (F8): is the current track's lyrics word-synced, and which
   * LRCLIB entry won. Read-only, never intercepts the pointer.
   */
  interface Props {
    visible: boolean;
    phase: string;
    title: string;
    meta: TrackMeta | null;
    debug: LyricsDebug | null;
    lyrics: Lyrics | null;
    exportStats: ExportStats | null;
  }

  const { visible, phase, title, meta, debug, lyrics, exportStats }: Props = $props();

  /** Lines that carry a per-word timing. */
  const wordSyncedLines = $derived(lyrics === null ? 0 : lyrics.lines.filter((l) => l.wordTimes !== undefined).length);
  const totalLines = $derived(lyrics === null ? 0 : lyrics.lines.length);

  const pct = (v: number): string => `${String(Math.round(v * 100))}%`;
  /** A shift in seconds, with its sign: "+19.5s", "0s". */
  const shift = (v: number): string => `${v > 0.05 ? '+' : ''}${v.toFixed(1)}s`;
</script>

{#if visible}
  <div class="debug" aria-hidden="true">
    <div class="row head">vokali · debug (F8)</div>
    <div class="row"><span>phase</span><b>{phase}</b></div>
    <div class="row"><span>track</span><b>{title === '' ? '—' : title}</b></div>
    {#if meta}
      <div class="row">
        <span>source</span>
        <b>
          artist={meta.artist ?? '—'} · album={meta.album ?? '—'} · uploader={meta.uploader ?? '—'} · {String(Math.round(meta.duration))}s
        </b>
      </div>
    {/if}
    {#if debug}
      <div class="row">
        <span>wanted</span>
        <b>track={debug.wanted.track} · artist={debug.wanted.artist === '' ? '—' : debug.wanted.artist} · {String(Math.round(debug.wanted.duration))}s</b>
      </div>
      <div class="row"><span>candidates</span><b>{debug.candidates} judged</b></div>
      {#if debug.match}
        {@const m = debug.match}
        <div class="row">
          <span>match</span>
          <b>
            LRCLIB #{m.entryId ?? '?'} “{m.trackName}” — “{m.artistName}” ({m.entryDuration ?? '?'}s · coverage {pct(
              m.coverage
            )} · word-sync {m.wordSync ? 'YES' : 'no'}){#if m.wordEntryId !== undefined && m.wordEntryId !== m.entryId}
              · words borrowed from #{m.wordEntryId} ({shift(m.wordShift ?? 0)}){/if}
          </b>
        </div>
      {/if}
      <div class="row">
        <span>lyrics</span>
        <b>
          {#if lyrics}
            {totalLines} lines · word-sync {wordSyncedLines}/{totalLines}
            {wordSyncedLines > 0 ? '→ word-by-word karaoke' : '→ line by line'}
          {:else}
            not found
          {/if}
        </b>
      </div>
    {:else}
      <div class="row"><span>lyrics</span><b>not looked up yet</b></div>
    {/if}
    {#if exportStats}
      {@const s = exportStats}
      <div class="row">
        <span>export</span>
        <b>
          {s.width}×{s.height} · render {s.renderMs.toFixed(1)}ms · encode {s.encodeMs.toFixed(
            1
          )}ms · send {s.sendMs.toFixed(1)}ms · {s.fps.toFixed(1)} fps
        </b>
      </div>
    {/if}
  </div>
{/if}

<style>
  .debug {
    position: fixed;
    left: 10px;
    bottom: 10px;
    z-index: 60;
    pointer-events: none;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.5;
    color: #b8e6ff;
    background: rgba(0, 0, 0, 0.62);
    border: 1px solid rgba(120, 200, 255, 0.25);
    border-radius: 6px;
    padding: 8px 10px;
    max-width: min(720px, 92vw);
  }
  .row {
    display: flex;
    gap: 8px;
    white-space: nowrap;
  }
  .row span {
    flex: 0 0 74px;
    color: #6fa8c9;
  }
  .row b {
    font-weight: normal;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .head {
    color: #e8f6ff;
    margin-bottom: 2px;
  }
</style>
