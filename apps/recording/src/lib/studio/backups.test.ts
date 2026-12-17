import { afterEach, describe, expect, it, vi } from 'vitest';
import { backUpGuest } from './backups';

class FakeRecorder {
  static instance: FakeRecorder;
  state = 'inactive';
  ondataavailable!: (event: { data: Blob }) => void;
  onstop!: () => void;
  onerror!: () => void;
  constructor() { FakeRecorder.instance = this; }
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => this.onstop());
  }
  emit(text: string, type = 'audio/webm;codecs=opus') {
    this.ondataavailable({ data: new Blob([text], { type }) });
  }
}

afterEach(() => vi.unstubAllGlobals());

function setup(write = vi.fn<(chunk: { data: string; seq: number }) => Promise<void>>().mockResolvedValue(undefined)) {
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  const fail = vi.fn();
  const stopTrack = vi.fn();
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  const done = Promise.withResolvers<void>();
  const stop = backUpGuest(stream, 'Guest', fail, done.resolve, write);
  return { stop, done: done.promise, fail, stopTrack, recorder: FakeRecorder.instance, write };
}

describe('guest call backups', () => {
  it('serializes the final audio before closing without stopping the call', async () => {
    const { recorder, stop, done, write, fail, stopTrack } = setup();
    recorder.emit('first');
    stop();
    recorder.emit('last');
    await done;
    expect(write.mock.calls.map(([chunk]) => [chunk.seq, atob(chunk.data)])).toEqual([
      [0, 'first'], [1, 'last'], [2, ''],
    ]);
    expect(write.mock.calls[0][0]).toMatchObject({ ext: 'webm' });
    expect(fail).not.toHaveBeenCalled();
    expect(stopTrack).not.toHaveBeenCalled();
  });

  it('splits a large blob and closes a single ordered file', async () => {
    const { recorder, stop, done, write } = setup();
    recorder.emit('a'.repeat(256 * 1024 + 7), 'audio/mp4');
    stop();
    await done;
    expect(write.mock.calls.map(([c]) => atob(c.data).length)).toEqual([256 * 1024, 7, 0]);
    expect(write.mock.calls[0][0]).toMatchObject({ ext: 'm4a' });
  });

  it('isolates a failed native write from the mic and the other recorders', async () => {
    const { recorder, done, fail, stopTrack } = setup(vi.fn().mockRejectedValue(new Error('Disk full')));
    recorder.emit('first');
    await done;
    expect(fail).toHaveBeenCalledTimes(1);
    expect(recorder.state).toBe('inactive');
    expect(stopTrack).not.toHaveBeenCalled();
  });

  it('reports empty takes and unexpected stops instead of reporting success', async () => {
    const { recorder, done, fail, write } = setup();
    recorder.stop();
    await done;
    expect(fail).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});
