export type MonitorHistoryPoint = {
  /** Start of the point's time bucket, on the same clock as `read`'s `nowMs`. */
  readonly at: number;
  /** Lowest and highest sample in the bucket, each within -1..1. */
  readonly min: number;
  readonly max: number;
};

export type MonitorReading = {
  /** Largest absolute sample since the previous read, 0..1. */
  peak: number;
  /** RMS over at least the last 50 ms, 0..1. */
  rms: number;
  /** True from a full-scale sample until CLIP_HOLD_MS after the last one. */
  clipping: boolean;
  /** True once the signal has stayed below the noise floor for SILENCE_AFTER_MS. */
  silent: boolean;
  /** Oldest first. A snapshot: later reads never change it. */
  history: readonly MonitorHistoryPoint[];
};

export const HISTORY_MS = 60_000;
export const HISTORY_BUCKET_MS = 50;
export const CLIP_HOLD_MS = 1_500;
export const SILENCE_AFTER_MS = 5_000;

const CLIP_LEVEL = 0.99;
const SILENCE_RMS = 0.002; // About -54 dBFS.
/** 170 ms at 48 kHz, so frame rates down to about 6 fps lose no samples. */
const FFT_SIZE = 8192;
const RMS_WINDOW_MS = 50;
/** Re-examined overlap per read; covers jitter between the frame and audio clocks. */
const OVERLAP_MS = 10;
/** Several meters reading one id in the same frame share a single measurement. */
const MIN_READ_INTERVAL_MS = 4;
/** After a longer gap (a hidden tab) we cannot claim the silence was continuous. */
const MAX_SILENCE_GAP_MS = 2_000;

type Channel = {
  stream: MediaStream;
  trackIds: string;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  lastReadAt: number | null;
  peak: number;
  rms: number;
  clippedAt: number | null;
  silentSince: number | null;
  history: MonitorHistoryPoint[];
};

const clamp = (value: number) => Math.max(-1, Math.min(1, value));
const audioTrackIds = (stream: MediaStream) => stream.getAudioTracks().map(track => track.id).join(' ');

/**
 * Levels for any number of streams, measured with analysers that connect to nothing
 * downstream. It never plays audio, and never touches the caller's tracks or context:
 * the caller still owns, resumes and closes the context.
 */
export class StudioMonitor {
  private readonly channels = new Map<string, Channel>();
  private readonly samples = new Float32Array(FFT_SIZE);
  private disposed = false;

  constructor(private readonly context: AudioContext) {}

  /**
   * Meters `stream` under `id`, replacing whatever was there and starting its history
   * afresh. Repeating the current stream is a no-op unless its audio tracks changed.
   * Null, or a stream without audio, disconnects the id.
   */
  setStream(id: string, stream: MediaStream | null): void {
    if (this.disposed) return;
    const trackIds = stream ? audioTrackIds(stream) : '';
    const current = this.channels.get(id);
    if (current && current.stream === stream && current.trackIds === trackIds) return;

    this.disconnect(id);
    if (!stream || !trackIds) return;

    try {
      const analyser = this.context.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      const source = this.context.createMediaStreamSource(stream);
      source.connect(analyser);
      this.channels.set(id, {
        stream, trackIds, source, analyser,
        lastReadAt: null, peak: 0, rms: 0, clippedAt: null, silentSince: null, history: [],
      });
    } catch (error) {
      // A missing meter must not take down the recording UI around it.
      console.warn(`Could not meter audio for ${id}`, error);
    }
  }

  /**
   * Measures `id` at `nowMs` (performance.now). Call once per animation frame.
   * Returns null when the id has no metered stream.
   */
  read(id: string, nowMs: number): MonitorReading | null {
    const channel = this.channels.get(id);
    if (!channel) return null;

    if (this.context.state !== 'running') {
      // The analyser would keep repeating its last buffer, showing a frozen level.
      channel.peak = 0;
      channel.rms = 0;
      channel.silentSince = null;
      channel.lastReadAt = null;
    } else if (channel.lastReadAt === null || nowMs - channel.lastReadAt >= MIN_READ_INTERVAL_MS) {
      this.measure(channel, nowMs);
    }

    while (channel.history.length && channel.history[0].at < nowMs - HISTORY_MS) channel.history.shift();

    return {
      peak: channel.peak,
      rms: channel.rms,
      clipping: channel.clippedAt !== null && nowMs - channel.clippedAt < CLIP_HOLD_MS,
      silent: channel.silentSince !== null && nowMs - channel.silentSince >= SILENCE_AFTER_MS,
      history: channel.history.slice(),
    };
  }

  /** Disconnects every meter for good. Safe to call twice. */
  dispose(): void {
    this.disposed = true;
    for (const id of [...this.channels.keys()]) this.disconnect(id);
  }

  private measure(channel: Channel, nowMs: number): void {
    const { samples } = this;
    const elapsedMs = channel.lastReadAt === null ? RMS_WINDOW_MS : nowMs - channel.lastReadAt;
    const toSamples = (ms: number) => Math.min(FFT_SIZE, Math.ceil(ms * this.context.sampleRate / 1000));
    // Peaks use only samples new since the last read, so one transient is drawn once.
    const freshStart = FFT_SIZE - toSamples(elapsedMs + OVERLAP_MS);
    const rmsStart = Math.min(freshStart, FFT_SIZE - toSamples(RMS_WINDOW_MS));

    channel.analyser.getFloatTimeDomainData(samples);
    let min = Infinity;
    let max = -Infinity;
    let sumOfSquares = 0;
    for (let i = rmsStart; i < FFT_SIZE; i++) {
      const sample = samples[i];
      sumOfSquares += sample * sample;
      if (i < freshStart) continue;
      if (sample < min) min = sample;
      if (sample > max) max = sample;
    }
    min = clamp(min);
    max = clamp(max);
    channel.peak = Math.max(Math.abs(min), Math.abs(max));
    channel.rms = Math.min(1, Math.sqrt(sumOfSquares / (FFT_SIZE - rmsStart)));

    if (channel.peak >= CLIP_LEVEL) channel.clippedAt = nowMs;
    if (channel.rms >= SILENCE_RMS) channel.silentSince = null;
    else if (channel.silentSince === null || elapsedMs > MAX_SILENCE_GAP_MS) channel.silentSince = nowMs;

    // Buckets bound the history whatever the display's refresh rate. Points are
    // replaced, not mutated, so snapshots already handed out stay as they were.
    const at = Math.floor(nowMs / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
    const last = channel.history.at(-1);
    if (last?.at === at) {
      channel.history[channel.history.length - 1] = {
        at, min: Math.min(last.min, min), max: Math.max(last.max, max),
      };
    } else {
      channel.history.push({ at, min, max });
    }
    channel.lastReadAt = nowMs;
  }

  private disconnect(id: string): void {
    const channel = this.channels.get(id);
    if (!channel) return;
    this.channels.delete(id);
    channel.source.disconnect();
    channel.analyser.disconnect();
  }
}
