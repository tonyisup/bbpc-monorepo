import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createElement, useLayoutEffect } from 'react';
import { afterEach, describe, it, vi } from 'vitest';
import { useMeshAudioRoom } from './useMeshAudioRoom';

const mutation = vi.fn();
const query = vi.fn();

vi.mock('convex/react', () => ({
  useMutation: () => mutation,
  useQuery: (...args: unknown[]) => query(...args),
}));

const require = createRequire(import.meta.url);
const { act, create } = require('react-test-renderer') as {
  act: (callback: () => void | Promise<void>) => Promise<void>;
  create: (element: ReturnType<typeof createElement>) => {
    unmount: () => void;
    update: (element: ReturnType<typeof createElement>) => void;
  };
};

(globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
}).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ displayName }: { displayName: string }) {
  useMeshAudioRoom({
    sessionId: 'session-id',
    clientId: 'client-id',
    accessToken: 'access-token',
    displayName,
    role: 'owner',
    recording: false,
    recordingStartedAt: null,
    sessionEnded: false,
    onAudioJoined: () => undefined,
    onAudioLeft: () => undefined,
    onDisconnectStarted: () => undefined,
    onDisconnectEnded: () => undefined,
  });

  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useMeshAudioRoom', () => {
  it('does not tear down when inline event handlers change identity', async () => {
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });

    let root: ReturnType<typeof create> | undefined;
    await act(async () => {
      root = create(createElement(Harness, { displayName: 'Initial' }));
    });

    await act(async () => {
      root?.update(createElement(Harness, { displayName: 'Updated' }));
    });

    assert.equal(
      errors.some(args => args.some(value => String(value).includes('Maximum update depth exceeded'))),
      false,
    );

    await act(async () => {
      root?.unmount();
    });
  });
});

it('keeps Studio gain off the speakers and preserves mute across input recovery', async () => {
  const capture = () => {
    const track = { enabled: true, stop: vi.fn() };
    return { track, getAudioTracks: () => [track], getTracks: () => [track] };
  };
  const first = capture();
  const next = capture();
  const outbound = capture();
  const getUserMedia = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
  const gain = { gain: { value: 1, setTargetAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
  const output = { stream: outbound };
  const close = vi.fn();
  const resume = vi.fn(async () => {});
  class Context {
    state = 'running';
    currentTime = 2;
    createGain = () => gain;
    createMediaStreamDestination = () => output;
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    close = close;
    resume = resume;
  }
  const attached: unknown[] = [];
  const player = {
    play: vi.fn().mockRejectedValueOnce(new Error('Playback blocked')).mockResolvedValue(undefined),
    pause: vi.fn(), remove: vi.fn(), setAttribute: vi.fn(), dataset: {},
    set srcObject(stream: unknown) { attached.push(stream); },
  };
  const presence = [{ clientId: 'guest', lastSeenAt: Date.now() }];
  query.mockImplementation((_, args) => args === 'skip' || 'now' in args ? undefined : presence);
  const peer = { addTrack: vi.fn(), close: vi.fn(), ontrack: null as null | ((event: { track: object }) => void) };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    createElement: () => player, body: { appendChild: vi.fn() },
  }));
  vi.stubGlobal('AudioContext', Context);
  vi.stubGlobal('RTCPeerConnection', class { constructor() { return peer; } });
  vi.stubGlobal('MediaStream', class { addTrack = vi.fn(); });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('fetch', async () => Response.json({ iceServers: [] }));
  mutation.mockResolvedValue({ ok: true });
  let room!: ReturnType<typeof useMeshAudioRoom>;
  function Studio({ level }: { level: number }) {
    const current = useMeshAudioRoom({
      sessionId: 'test', clientId: 'host', accessToken: 'test', displayName: 'Host',
      role: 'owner', recording: true, recordingStartedAt: 1, sessionEnded: false,
      micGain: level, onAudioJoined: vi.fn(), onAudioLeft: vi.fn(),
      onDisconnectStarted: vi.fn(), onDisconnectEnded: vi.fn(),
    });
    useLayoutEffect(() => { room = current; });
    return null;
  }
  let root: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { root = create(createElement(Studio, { level: .8 })); });
    await act(async () => room.joinAudio());
    assert.equal(room.state.joined, true);
    assert.equal(room.getLocalStream(), first);
    assert.equal(room.studioMic?.stream, outbound);
    assert.deepEqual(gain.connect.mock.calls, [[output]]);
    await act(async () => { room.setMuted(true); root?.update(createElement(Studio, { level: 1.3 })); });
    assert.deepEqual(gain.gain.setTargetAtTime.mock.calls.at(-1), [1.3, 2, .01]);
    await act(async () => { peer.ontrack!({ track: {} }); });
    const guest = room.remoteStreams.get('guest');
    assert.ok(guest);
    assert.equal(room.state.playbackBlocked, true);
    Object.assign(room.studioMic!.context, { state: 'interrupted' });
    await act(async () => room.retryPlayback());
    assert.deepEqual(attached, [guest, null, guest]);
    assert.equal(room.state.playbackBlocked, false);
    assert.equal(peer.close.mock.calls.length, 0);
    assert.equal(resume.mock.calls.length, 1);
    assert.equal(getUserMedia.mock.calls.length, 1);
    await act(async () => room.setInputDevice(''));
    assert.equal(room.studioMic?.stream, outbound);
    assert.equal(room.getLocalStream(), next);
    assert.equal(next.track.enabled, false);
    assert.equal(first.track.stop.mock.calls.length, 1);
    await act(async () => { room.setMuted(false); });
    assert.equal(next.track.enabled, true);
    for (const olderFirst of [true, false]) {
      const older = capture();
      const latest = capture();
      let finishOlder!: (stream: typeof older) => void;
      let finishLatest!: (stream: typeof latest) => void;
      getUserMedia.mockReturnValueOnce(new Promise(resolve => { finishOlder = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { finishLatest = resolve; }));
      const restarting = room.setInputDevice('');
      const selecting = room.setInputDevice('chosen');
      const resolveOlder = () => act(async () => { finishOlder(older); await restarting; });
      const resolveLatest = () => act(async () => { finishLatest(latest); await selecting; });
      if (olderFirst) { await resolveOlder(); await resolveLatest(); }
      else { await resolveLatest(); await resolveOlder(); }
      assert.equal(older.track.stop.mock.calls.length, 1);
      assert.equal(room.getLocalStream(), latest);
      assert.equal(room.state.selectedInputDeviceId, 'chosen');
      assert.equal(latest.track.stop.mock.calls.length, 0);
    }
    const late = capture();
    let complete!: (stream: typeof late) => void;
    getUserMedia.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const restart = room.setInputDevice('new-input');
    await act(async () => room.leaveAudio());
    await act(async () => { complete(late); await restart; });
    assert.equal(late.track.stop.mock.calls.length, 1);
    assert.equal(room.getLocalStream(), null);
    assert.equal(next.track.stop.mock.calls.length, 1);
    assert.equal(outbound.track.stop.mock.calls.length, 1);
    assert.equal(close.mock.calls.length, 1);
  } finally {
    await act(async () => { root?.unmount(); });
    vi.unstubAllGlobals();
    mutation.mockReset();
    query.mockReset();
  }
});
