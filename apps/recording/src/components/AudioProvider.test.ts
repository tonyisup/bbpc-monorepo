import { createRequire } from 'node:module';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { AudioProvider, connectSounderToRecordingGraph, useAudio } from './AudioProvider';
import { ActiveSounders } from './studio/ActiveSounders';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.unstubAllGlobals());

function fakeGraph(state = 'running') {
  const speakers = {};
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const gain = {
    context: { currentTime: 1 }, gain: { value: 1, setTargetAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  };
  const context = {
    state, destination: speakers, resume: vi.fn(async () => {}),
    createGain: () => gain, createMediaElementSource: vi.fn(() => source),
  };
  const destination = { context } as unknown as MediaStreamAudioDestinationNode;
  return { speakers, context, source, gain, destination };
}

it('creates a single gain path to speakers and the chosen destination in its own context', () => {
  const { source, context, speakers, gain, destination } = fakeGraph();
  const audio = {} as HTMLAudioElement;
  const graph = connectSounderToRecordingGraph(audio, destination, .5);
  expect(context.createMediaElementSource).toHaveBeenCalledWith(audio);
  expect(source.connect.mock.calls).toEqual([[gain]]);
  expect(gain.gain.value).toBe(.5);
  expect(gain.connect.mock.calls).toEqual([[speakers], [destination]]);
  graph.disconnect();
  expect(source.disconnect).toHaveBeenCalledOnce();
  expect(gain.disconnect).toHaveBeenCalledOnce();
});

it('resumes a suspended destination before wiring playback', () => {
  const { context, destination } = fakeGraph('suspended');
  connectSounderToRecordingGraph({} as HTMLAudioElement, destination, 1);
  expect(context.resume).toHaveBeenCalledBefore(context.createMediaElementSource);
});

const bell = { id: 'bell', name: 'Bell', category: 'Music', duration: 5000, url: '/bell' };

async function mount() {
  vi.stubGlobal('Audio', class extends EventTarget {
    duration = 8;
    currentTime = 1;
    play = vi.fn(async () => {});
    pause = vi.fn();
    removeAttribute() {}
    load() {}
  });
  let audio!: ReturnType<typeof useAudio>;
  function Controls() { audio = useAudio(); return createElement(ActiveSounders); }
  let root!: ReturnType<typeof create>;
  await act(async () => { root = create(createElement(AudioProvider, null, createElement(Controls))); });
  return { root, controls: () => audio };
}

it('meters guest sounders without copying them onto the host recording or playing them twice', async () => {
  const { root, controls } = await mount();
  const recorder = fakeGraph();
  const monitor = fakeGraph();
  controls().setSounderDestination(recorder.destination);
  controls().setSounderMonitor(monitor.destination);
  await act(async () => controls().play(bell, { record: false, level: .5 }));
  expect(monitor.gain.connect.mock.calls).toEqual([[monitor.speakers], [monitor.destination]]);
  expect(recorder.source.connect).not.toHaveBeenCalled();
  expect(monitor.gain.gain.value).toBe(.5);
  await act(async () => controls().setVolume(.6));
  expect(monitor.gain.gain.setTargetAtTime).toHaveBeenCalledWith(.3, 1, .01);
  const guest = controls().active[0];
  await act(async () => controls().stopAll());
  expect(guest.audio.pause).toHaveBeenCalledOnce();
  await act(async () => controls().play(bell));
  expect(recorder.gain.connect.mock.calls).toEqual([[recorder.speakers], [recorder.destination]]);
  expect(recorder.gain.gain.value).toBe(.6);
  monitor.context.state = 'interrupted';
  recorder.context.state = 'suspended';
  controls().resumeAudio();
  expect(monitor.context.resume).toHaveBeenCalled();
  expect(recorder.context.resume).toHaveBeenCalled();
  await act(async () => root.unmount());
});

it('counts down overlapping copies using media time and removes only the stopped, failed or ended play', async () => {
  const { root, controls } = await mount();
  await act(async () => { controls().play(bell); controls().play(bell); controls().play(bell); });
  const [first, second, third] = controls().active;
  expect(root.root.findAllByType('li')).toHaveLength(3);
  await act(async () => {
    first.audio.currentTime = 5.5;
    first.audio.dispatchEvent(new Event('timeupdate'));
  });
  expect(root.root.findAllByType('output')[0].children).toEqual(['2.5s left']);
  expect(root.root.findAllByType('output')[1].children).toEqual(['7.0s left']);
  await act(async () => second.stop());
  expect(controls().active).toEqual([first, third]);
  await act(async () => { first.audio.dispatchEvent(new Event('ended')); });
  expect(controls().active).toEqual([third]);
  await act(async () => { third.audio.dispatchEvent(new Event('error')); });
  expect(root.toJSON()).toBeNull();
  await act(async () => root.unmount());
});
