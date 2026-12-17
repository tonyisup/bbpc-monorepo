import { createRequire } from 'node:module';
import { createElement } from 'react';
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { AudioProvider, connectSounderToRecordingGraph, useAudio } from './AudioProvider';

describe('connectSounderToRecordingGraph', () => {
  it('creates the source in the recording destination context', () => {
    const connections: string[] = [];
    const speakerDestination = { kind: 'speakers' } as unknown as AudioDestinationNode;
    const recordingDestination = { kind: 'recording' } as unknown as MediaStreamAudioDestinationNode;
    const ctx = {
      state: 'running',
      destination: speakerDestination,
    } as unknown as AudioContext;
    Object.defineProperty(recordingDestination, 'context', { value: ctx });

    const source = {
      connect(node: AudioNode) {
        connections.push(node === speakerDestination ? 'speakers' : 'recording');
        return source;
      },
    } as unknown as MediaElementAudioSourceNode;

    let sourceContext: AudioContext | null = null;
    connectSounderToRecordingGraph(
      {} as HTMLAudioElement,
      recordingDestination,
      (incomingCtx) => {
        sourceContext = incomingCtx;
        return source;
      },
    );

    assert.equal(sourceContext, ctx);
    assert.deepEqual(connections, ['speakers', 'recording']);
  });

  it('resumes a suspended context before wiring playback', () => {
    let resumeCalled = false;
    const speakerDestination = {} as AudioDestinationNode;
    const recordingDestination = {} as MediaStreamAudioDestinationNode;
    const ctx = {
      state: 'suspended',
      destination: speakerDestination,
      resume() {
        resumeCalled = true;
        return Promise.resolve();
      },
    } as unknown as AudioContext;
    Object.defineProperty(recordingDestination, 'context', { value: ctx });

    const source = {
      connect() {
        return source;
      },
    } as unknown as MediaElementAudioSourceNode;

    connectSounderToRecordingGraph(
      {} as HTMLAudioElement,
      recordingDestination,
      () => source,
    );

    assert.equal(resumeCalled, true);
  });
});

it('meters guest sounders without copying them onto the host recording or playing them twice', async () => {
  const { act, create } = createRequire(import.meta.url)('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const connect = vi.fn();
  const pause = vi.fn();
  const speakers = {};
  const context = {
    state: 'running', destination: speakers,
    createMediaElementSource: () => ({ connect }),
  };
  const recorder = { context } as unknown as MediaStreamAudioDestinationNode;
  const monitor = { context } as unknown as MediaStreamAudioDestinationNode;
  vi.stubGlobal('Audio', class {
    addEventListener() {}
    play() { return Promise.resolve(); }
    pause = pause;
    removeAttribute() {}
    load() {}
  });
  let audio!: ReturnType<typeof useAudio>;
  function Controls() { audio = useAudio(); return null; }
  let root: ReturnType<typeof create>;
  try {
    await act(async () => { root = create(createElement(AudioProvider, null, createElement(Controls))); });
    audio.setSounderDestination(recorder);
    audio.setSounderMonitor(monitor);
    audio.play('/guest', { record: false });
    assert.deepEqual(connect.mock.calls.map(([dest]) => dest), [speakers, monitor]);
    assert.equal(connect.mock.calls[1][0], monitor);
    audio.stopAll();
    assert.equal(pause.mock.calls.length, 1);
    connect.mockClear();
    audio.play('/host');
    assert.equal(connect.mock.calls[1][0], recorder);
    assert.equal(connect.mock.calls.length, 2);
  } finally {
    await act(async () => root?.unmount());
    vi.unstubAllGlobals();
  }
});
