import { createRequire } from 'node:module';
import { createElement, Fragment } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionSyncEvent } from '@/types';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import type { RecordingEngine } from '@/hooks/useRecordingEngine';
import type { EventIdentity } from '@/hooks/useSessionSync';
import { SessionProvider, useSession } from './SessionProvider';
import { SegmentPanel } from './SegmentPanel';
import { Mixer } from './studio/Mixer';
import { SounderBoard } from './SounderBoard';
import { FavoritesSidebar } from './FavoritesSidebar';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const sendEvent = vi.fn<(event: SessionSyncEvent, requestId?: string) => Promise<void>>().mockResolvedValue(undefined);
const play = vi.fn();
let volume = .4;
let now = 11_000;
let receive!: (event: SessionSyncEvent, identity: EventIdentity) => void;
let live!: typeof receive;
vi.mock('convex/react', () => ({
  useQuery: (_: unknown, args: object) => 'publicSessionId' in args ? sounders : undefined,
  useMutation: () => vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false }));
vi.mock('./PresenceProvider', () => ({ usePresence: () => ({ members: [] }) }));
vi.mock('@/lib/clock', () => ({ serverNow: () => now, syncServerClock: vi.fn() }));
vi.mock('./AudioProvider', () => ({ useAudio: () => ({ play, getVolume: () => volume, volume, active: [] }) }));
vi.mock('@/hooks/useSessionSync', () => ({
  createEventId: () => 'end-request',
  useSessionSync: (options: { onRemoteEvent: typeof receive; onLiveRemoteEvent: typeof live }) => {
    receive = options.onRemoteEvent;
    live = options.onLiveRemoteEvent;
    return { sendEvent };
  },
}));
afterEach(() => { volume = .4; now = 11_000; vi.unstubAllGlobals(); vi.clearAllMocks(); });

const sounders = ['open', 'close'].map(id => ({
  id, category: 'Test', duration: 1000, name: id, url: '/' + id, blobName: id + '.mp3',
}));
const host = {
  sessionId: 'session', participantAccessToken: 'test', participantClientId: 'host',
  participantRole: 'owner', initialStatus: 'active', inviteUrl: null,
} as const;

it('retries the catalog and publishes one leveled cue per board or favorite click', async () => {
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ sounders })));
  let root: ReturnType<typeof create>;
  await act(async () => {
    const props = {
      ...host,
      children: createElement(Fragment, null, createElement(SounderBoard), createElement(FavoritesSidebar)),
    };
    root = create(createElement(SessionProvider, props));
  });
  try {
    await act(async () => root.root.findByType(SounderBoard).findByType('button').props.onClick());
    await act(async () => root.root.findByType(SounderBoard).findAllByProps({ draggable: true })
      .find((node: { type: unknown }) => node.type === 'button').props.onClick());
    await act(async () => root.root.findByProps({ title: 'close' }).props.onClick());
    expect(play).toHaveBeenCalledTimes(2);
    expect(sendEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { kind: 'sounder', sounder: { id: 'open' }, level: .4 },
      { kind: 'sounder', sounder: { id: 'close' }, level: .4 },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(['panel', 'mixer', 'competing end', 'other tab', 'retry'])('fires assigned cues once at the segment boundaries via the %s', async end => {
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.includes('templates') ? {
    segmentTemplates: [{ id: 'story', label: 'Story', type: 'news', introSounder: 'open.mp3' }],
  } : { sounders }));
  let session!: ReturnType<typeof useSession>;
  function Capture() { session = useSession(); return null; }
  const providerProps = {
    ...host,
    children: createElement(Fragment, null, createElement(Capture), createElement(SegmentPanel), end === 'mixer' && createElement(Mixer, {
      room: { state: { participants: [] }, remoteStreams: new Map() } as unknown as MeshAudioRoom,
      engine: { state: {} } as RecordingEngine, busy: false, micGain: 1, setMicGain: vi.fn(),
    })),
  };
  let root: ReturnType<typeof create>;
  await act(async () => { root = create(createElement(SessionProvider, providerProps)); });
  const click = (name: string) => act(async () => {
    root.root.findAllByType('button').find((node: { children: string[] }) => node.children.join('').startsWith(name)).props.onClick();
  });
  try {
    if (end === 'retry') {
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      // Run one frame to advance the UI to 10s, then suspend the display.
      vi.stubGlobal('requestAnimationFrame', vi.fn().mockImplementationOnce((tick: () => void) => { tick(); return 1; }));
      await act(async () => receive({ kind: 'recording-started', startedAt: 1_000, startedByRole: 'owner' },
        { actorId: 'host', eventId: 'start' }));
    }
    await click('Story');
    expect(play).not.toHaveBeenCalled();
    await act(async () => root.root.findAllByType('select')[1].props.onChange({ target: { value: 'close' } }));
    await click('Start Segment');
    expect(play).toHaveBeenCalledOnce();
    expect(session.state.segments[0]).toMatchObject({ introSounderId: 'open', outroSounderId: 'close' });
    if (end === 'competing end') sendEvent.mockRejectedValueOnce(new Error('Segment already ended'));
    if (end === 'retry') sendEvent.mockRejectedValueOnce(new Error('offline'));
    await click(end === 'mixer' ? 'End Story' : 'END SEGMENT');
    expect(root.root.findAllByType('select').map((s: { props: { value: string } }) => s.props.value)).toEqual(['', '']);
    expect(root.root.findByProps({ type: 'text' }).props.value).toBe('');
    expect(play).toHaveBeenCalledOnce();
    const [accepted, requestId] = sendEvent.mock.calls[2];
    expect(requestId).toBe('end-request');
    if (end === 'retry') {
      expect(accepted).toMatchObject({ end_ms: 10_000, outroLevel: .4 });
      now = 21_000;
      volume = 0;
    }
    const competing = end === 'competing end' || end === 'other tab';
    const receipt = {
      actorId: end === 'competing end' ? 'guest' : 'host',
      eventId: end === 'other tab' ? 'other-request' : 'end-request',
    };
    // Even a copied tab marker must reconcile the actual winner's end time.
    await act(async () => receive(competing && accepted.kind === 'segment-end' ? { ...accepted, end_ms: 800 } : accepted, receipt));
    const events = sendEvent.mock.calls.map(([event]) => event);
    if (competing) {
      expect(events.map(e => e.kind)).toEqual(['segment-start', 'sounder', 'segment-end']);
      expect(play).toHaveBeenCalledOnce();
      expect(session.state.segments[0].end_ms).toBe(800);
      return;
    }
    expect(events.map(e => e.kind)).toEqual(['segment-start', 'sounder', 'segment-end', 'sounder']);
    expect(events[1]).toMatchObject({ level: .4, sounder: { id: 'open' } });
    expect(events[3]).toMatchObject({ level: volume, sounder: { id: 'close' }, outroFor: session.state.segments[0].id });
    if (end === 'retry') {
      expect(events[3]).toMatchObject({ played_at_ms: 20_000 });
      expect(session.state.segments[0].end_ms).toBe(10_000);
      expect(session.toManifest().sounders_used[1]).toMatchObject({ played_at_ms: 20_000, level: 0 });
    }
    expect(play.mock.calls[0][0]).not.toHaveProperty('blobName');
    expect(session.toManifest().sounders_used.map(s => [s.id, s.level])).toEqual([['open', .4], ['close', volume]]);
    await act(async () => {
      for (const event of events) {
        live(event, receipt); // sender echo
        receive({ ...event, from: 'history' }, { actorId: 'guest', eventId: 'past' });
      }
    });
    expect(play).toHaveBeenCalledTimes(2);
    expect(sendEvent).toHaveBeenCalledTimes(4);
    live({ ...events[1], from: 'guest' }, { actorId: 'guest', eventId: 'live' });
    expect(play).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'open' }), { record: false, level: .4 });
  } finally {
    await act(async () => root.unmount());
  }
});
