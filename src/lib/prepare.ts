/**
 * PREPARE — everything a track needs before it can play, in one place.
 *
 * download (or library replay) → decode → offline analysis → lyrics → motion
 * staging. The result is a self-contained object: handing it to the player is
 * instant, which is what makes a queue gapless — the next track is prepared
 * while the current one plays.
 */

import { analyzeTrack, type TrackAnalysis } from './analysis';
import type { Config } from './config';
import type { DownloadProgress, PlaylistEntry, TrackMeta } from './ipc-types';
import { downloadTrack, onDownloadProgress, readTrack } from './ipc';
import { fetchLyrics, type Lyrics, type LyricsDebug } from './lyrics';
import { buildMotion, type LineMotion } from './motion';

/** What the home screen displays while a track is being prepared. */
export type PrepareStage = 'downloading' | 'decoding' | 'analyzing' | 'lyrics';

/** A track ready to play: nothing left to load, decode or compute. */
export interface PreparedTrack {
  meta: TrackMeta;
  /** Decoded audio, ready for an AudioBufferSourceNode. */
  buffer: AudioBuffer;
  analysis: TrackAnalysis;
  /** null = no lyrics found (the caller decides what to do). */
  lyrics: Lyrics | null;
  /** Word choreography; empty when there are no lyrics. */
  motion: LineMotion[];
  /** What the lookup found, for the debug panel (F8). */
  debug: LyricsDebug | null;
}

export interface PrepareHooks {
  /** Playback context, also used to decode (one context for the whole session). */
  ctx: AudioContext;
  config: Config;
  /** Track already on disk (library replay): no network round trip. */
  known?: TrackMeta | null;
  onStage?: (stage: PrepareStage) => void;
  /** 0..1 analysis progress, null while another stage runs. */
  onProgress?: (percent: number | null) => void;
  /** Raw download progress (installing yt-dlp, then the audio). */
  onDownload?: (event: DownloadProgress) => void;
}

/** Decoding with an error message that keeps its meaning. */
async function decodeBytes(ctx: AudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> {
  // Exact copy: `decodeAudioData` detaches what it receives and wants an
  // ArrayBuffer of exactly the file's size.
  const exact = bytes.slice(0);
  try {
    return await ctx.decodeAudioData(exact);
  } catch {
    throw new Error('the downloaded audio could not be decoded — update the app and retry');
  }
}

/** Resample + mix any AudioBuffer to the mono PCM the analysis expects. */
async function resampleToMono(buffer: AudioBuffer, targetSampleRate: number): Promise<Float32Array> {
  if (buffer.sampleRate === targetSampleRate && buffer.numberOfChannels === 1) {
    return buffer.getChannelData(0);
  }
  const length = Math.max(1, Math.ceil(buffer.duration * targetSampleRate));
  const offline = new OfflineAudioContext(1, length, targetSampleRate);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

/**
 * Word staging. A track with exotic timings must never prevent playback:
 * on failure the lyrics fall back to a regular karaoke.
 */
function motionFor(lyrics: Lyrics | null, analysis: TrackAnalysis, config: Config): LineMotion[] {
  if (!lyrics) {
    return [];
  }
  try {
    return buildMotion(lyrics, analysis, config.lyrics.motion);
  } catch {
    return [];
  }
}

/** Canonical link for an entry of a playlist (only its id is known). */
function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

/**
 * Prepare one track. Never plays anything: the caller decides when (and
 * whether) the prepared track starts.
 */
export async function prepareTrack(entry: PlaylistEntry, hooks: PrepareHooks): Promise<PreparedTrack> {
  const { ctx, config } = hooks;

  hooks.onStage?.('downloading');
  const stopProgress = hooks.onDownload ? onDownloadProgress(hooks.onDownload) : null;
  let meta: TrackMeta;
  try {
    meta = hooks.known ?? (await downloadTrack(watchUrl(entry.id)));
  } finally {
    stopProgress?.();
  }

  hooks.onStage?.('decoding');
  const buffer = await decodeBytes(ctx, await readTrack(meta.id));

  hooks.onStage?.('analyzing');
  hooks.onProgress?.(0);
  const pcm = await resampleToMono(buffer, config.analysis.targetSampleRate);
  const analysis = await analyzeTrack(
    pcm,
    config.analysis.targetSampleRate,
    config.analysis,
    (percent) => {
      hooks.onProgress?.(percent);
    }
  );

  hooks.onStage?.('lyrics');
  hooks.onProgress?.(null);
  const result = await fetchLyrics(
    {
      title: meta.title,
      duration: buffer.duration,
      artist: meta.artist,
      album: meta.album,
      uploader: meta.uploader
    },
    config.lyrics
  );
  const lyrics = result.found ? (result.lyrics ?? null) : null;

  return {
    meta,
    buffer,
    analysis,
    lyrics,
    motion: motionFor(lyrics, analysis, config),
    debug: result.debug ?? null
  };
}
