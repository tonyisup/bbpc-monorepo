import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIP_HOLD_MS, HISTORY_BUCKET_MS, HISTORY_MS, SILENCE_AFTER_MS, StudioMonitor } from './monitor';

const FRAME_MS = 16;

afterEach(() => { vi.restoreAllMocks(); });

function fakeStream(...trackIds: string[]) {
  const tracks = trackIds.map(id => ({ id, enabled: true, stop: vi.fn() }));
  return { tracks, getAudioTracks: () => tracks } as unknown as MediaStream & { tracks: typeof tracks };
}

function setup() {
  /** Writes the analyser's whole buffer, newest sample last. */
  let signal: (buffer: Float32Array) => void = buffer => { buffer.fill(0); };
  const analysers: ReturnType<typeof createAnalyser>[] = [];
  const sources: { stream: MediaStream; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  function createAnalyser() {
    return {
      fftSize: 2048,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getFloatTimeDomainData: vi.fn((buffer: Float32Array) => signal(buffer)),
    };
  }
  const context = {
    state: 'running',
    sampleRate: 48_000,
    destination: {},
    resume: vi.fn(),
    suspend: vi.fn(),
    close: vi.fn(),
    createAnalyser: vi.fn(() => {
      const analyser = createAnalyser();
      analysers.push(analyser);
      return analyser;
    }),
    createMediaStreamSource: vi.fn((stream: MediaStream) => {
      const source = { stream, connect: vi.fn(), disconnect: vi.fn() };
      sources.push(source);
      return source;
    }),
  };
  const monitor = new StudioMonitor(context as unknown as AudioContext);
  return {
    monitor, context, analysers, sources,
    emit: (next: typeof signal) => { signal = next; },
    level: (value: number) => { signal = buffer => { buffer.fill(value); }; },
    /** Reads every frame over [from, to], returning the last reading. */
    run: (id: string, from: number, to: number) => {
      let reading = monitor.read(id, from);
      for (let at = from + FRAME_MS; at < to; at += FRAME_MS) reading = monitor.read(id, at);
      if (to > from) reading = monitor.read(id, to) ?? reading;
      return reading!;
    },
  };
}

describe('StudioMonitor wiring', () => {
  it('taps a stream without playing it or touching its tracks and context', () => {
    const { monitor, context, analysers, sources } = setup();
    const stream = fakeStream('mic');
    monitor.setStream('host', stream);
    monitor.read('host', 0);
    monitor.dispose();

    expect(sources[0].stream).toBe(stream);
    expect(sources[0].connect.mock.calls).toEqual([[analysers[0]]]);
    expect(analysers[0].connect).not.toHaveBeenCalled();
    expect(stream.tracks[0].stop).not.toHaveBeenCalled();
    expect(stream.tracks[0].enabled).toBe(true);
    for (const method of [context.resume, context.suspend, context.close]) expect(method).not.toHaveBeenCalled();
  });

  it('returns null for unknown, disconnected and audio-less ids', () => {
    const { monitor, sources, analysers, context } = setup();
    expect(monitor.read('host', 0)).toBeNull();
    monitor.setStream('host', fakeStream('mic'));
    expect(monitor.read('host', 0)).not.toBeNull();
    monitor.setStream('host', null);
    expect(monitor.read('host', 20)).toBeNull();
    expect(sources[0].disconnect).toHaveBeenCalledOnce();
    expect(analysers[0].disconnect).toHaveBeenCalledOnce();

    monitor.setStream('guest', fakeStream());
    expect(monitor.read('guest', 0)).toBeNull();
    expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
  });

  it('ignores a repeated stream but reconnects when its audio track is swapped', () => {
    const { monitor, sources } = setup();
    const stream = fakeStream('mic');
    monitor.setStream('host', stream);
    monitor.setStream('host', stream);
    expect(sources).toHaveLength(1);

    stream.tracks[0].id = 'other-mic';
    monitor.setStream('host', stream);
    expect(sources).toHaveLength(2);
    expect(sources[0].disconnect).toHaveBeenCalledOnce();
  });

  it('starts clean on replacement and leaves other ids alone', () => {
    const { monitor, sources, level } = setup();
    monitor.setStream('host', fakeStream('a'));
    monitor.setStream('guest', fakeStream('b'));
    level(1);
    monitor.read('host', 0);
    monitor.read('guest', 0);

    level(0.25);
    monitor.setStream('host', fakeStream('c'));
    const reading = monitor.read('host', 100)!;
    expect(reading.clipping).toBe(false);
    expect(reading.history).toEqual([{ at: 100, min: 0.25, max: 0.25 }]);
    expect(monitor.read('guest', 100)!.clipping).toBe(true);
    expect(sources[0].disconnect).toHaveBeenCalledOnce();
    expect(sources[1].disconnect).not.toHaveBeenCalled();
  });

  it('survives a source that cannot be created', () => {
    const { monitor, context } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    monitor.setStream('host', fakeStream('a'));
    context.createMediaStreamSource.mockImplementationOnce(() => { throw new Error('sample rate'); });
    expect(() => monitor.setStream('host', fakeStream('b'))).not.toThrow();
    expect(monitor.read('host', 0)).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('disposes every channel once and stays disposed', () => {
    const { monitor, sources } = setup();
    monitor.setStream('host', fakeStream('a'));
    monitor.setStream('guest', fakeStream('b'));
    monitor.dispose();
    monitor.dispose();
    monitor.setStream('host', fakeStream('c'));
    expect(monitor.read('host', 0)).toBeNull();
    expect(sources).toHaveLength(2);
    for (const source of sources) expect(source.disconnect).toHaveBeenCalledOnce();
  });
});

describe('StudioMonitor levels', () => {
  it('measures peak and RMS of a sine wave', () => {
    const { monitor, emit } = setup();
    monitor.setStream('host', fakeStream('mic'));
    emit(buffer => buffer.forEach((_, i) => { buffer[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / 48_000); }));
    const reading = monitor.read('host', 0)!;
    expect(reading.peak).toBeCloseTo(0.5, 3);
    expect(reading.rms).toBeCloseTo(0.5 / Math.SQRT2, 3);
    expect(reading.history[0].min).toBeCloseTo(-0.5, 3);
    expect(reading.history[0].max).toBeCloseTo(0.5, 3);
  });

  it('keeps over-range samples within the normalized scale', () => {
    const { monitor, emit } = setup();
    monitor.setStream('host', fakeStream('mic'));
    emit(buffer => buffer.forEach((_, i) => { buffer[i] = i % 2 ? 1.5 : -1.5; }));
    expect(monitor.read('host', 0)).toMatchObject({ peak: 1, rms: 1, clipping: true, history: [{ min: -1, max: 1 }] });
  });

  it('counts a transient between slow frames once, not for as long as it stays buffered', () => {
    const { monitor, emit } = setup();
    monitor.setStream('host', fakeStream('mic'));
    monitor.read('host', 0);
    const spikeAgedMs = (age: number) => emit(buffer => {
      buffer.fill(0);
      buffer[buffer.length - 1 - age * 48] = -0.8;
    });
    spikeAgedMs(90);
    expect(monitor.read('host', 100)!.peak).toBeCloseTo(0.8);
    spikeAgedMs(106);
    expect(monitor.read('host', 116)!.peak).toBe(0);
  });

  it('shares one measurement between meters reading in the same frame', () => {
    const { monitor, analysers, level } = setup();
    monitor.setStream('host', fakeStream('mic'));
    level(0.3);
    const first = monitor.read('host', 100);
    level(0.9);
    expect(monitor.read('host', 100)).toEqual(first);
    expect(monitor.read('host', 101)).toEqual(first);
    expect(analysers[0].getFloatTimeDomainData).toHaveBeenCalledOnce();
  });

  it('holds clipping briefly after the last clipped sample', () => {
    const { monitor, level, run } = setup();
    monitor.setStream('host', fakeStream('mic'));
    level(-1);
    expect(monitor.read('host', 0)!.clipping).toBe(true);
    level(0.2);
    expect(run('host', FRAME_MS, CLIP_HOLD_MS - 1)).toMatchObject({ clipping: true });
    expect(monitor.read('host', CLIP_HOLD_MS + FRAME_MS)!.clipping).toBe(false);
  });

  it('reads zero, not a frozen level, while the context is suspended', () => {
    const { monitor, context, level, run } = setup();
    monitor.setStream('host', fakeStream('mic'));
    level(0.5);
    monitor.read('host', 0);
    context.state = 'suspended';
    const reading = run('host', 100, SILENCE_AFTER_MS * 2);
    expect(reading).toMatchObject({ peak: 0, rms: 0, silent: false });
    expect(reading.history).toHaveLength(1);
    context.state = 'running';
    expect(monitor.read('host', SILENCE_AFTER_MS * 2 + 100)!.peak).toBe(0.5);
  });
});

describe('StudioMonitor silence', () => {
  it('needs sustained silence and clears as soon as signal returns', () => {
    const { monitor, level, run } = setup();
    monitor.setStream('host', fakeStream('mic'));
    level(0.0005);
    expect(run('host', 0, SILENCE_AFTER_MS - 1).silent).toBe(false);
    expect(monitor.read('host', SILENCE_AFTER_MS + FRAME_MS)!.silent).toBe(true);
    level(0.1);
    expect(monitor.read('host', SILENCE_AFTER_MS + 100)!.silent).toBe(false);
    level(0);
    expect(run('host', SILENCE_AFTER_MS + 200, SILENCE_AFTER_MS * 2).silent).toBe(false);
  });

  it('does not count time nobody was reading', () => {
    const { monitor, run } = setup();
    monitor.setStream('host', fakeStream('mic'));
    run('host', 0, 1_000);
    expect(monitor.read('host', 60_000)!.silent).toBe(false);
    expect(run('host', 60_000 + FRAME_MS, 60_000 + SILENCE_AFTER_MS).silent).toBe(true);
  });
});

describe('StudioMonitor history', () => {
  it('merges frames into buckets without changing earlier snapshots', () => {
    const { monitor, level } = setup();
    monitor.setStream('host', fakeStream('mic'));
    level(0.25);
    const before = monitor.read('host', 1_000)!.history;
    level(-0.5);
    expect(monitor.read('host', 1_016)!.history).toEqual([{ at: 1_000, min: -0.5, max: 0.25 }]);
    expect(before).toEqual([{ at: 1_000, min: 0.25, max: 0.25 }]);
    expect(monitor.read('host', 1_000 + HISTORY_BUCKET_MS)!.history).toHaveLength(2);
  });

  it('rolls over about 60 seconds', () => {
    const { monitor, run } = setup();
    monitor.setStream('host', fakeStream('mic'));
    const end = HISTORY_MS * 1.5;
    const { history } = run('host', 0, end);
    expect(history.length).toBeGreaterThan(HISTORY_MS / HISTORY_BUCKET_MS - 2);
    expect(history.length).toBeLessThanOrEqual(HISTORY_MS / HISTORY_BUCKET_MS + 1);
    expect(history[0].at).toBeGreaterThanOrEqual(end - HISTORY_MS);
    expect(history.at(-1)!.at).toBe(end);
  });
});
