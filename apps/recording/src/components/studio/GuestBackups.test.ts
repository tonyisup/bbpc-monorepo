import { createRequire } from 'node:module';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import { GuestBackups } from './GuestBackups';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const invoke = vi.fn(async (command: string) => command === 'backup_arm');
const stop = vi.fn();
const backup = vi.fn(() => stop);
const session = {
  isRecording: false,
  recordingStart: 100,
  recordingParticipants: [{ client_id: 'a', left_at_epoch_ms: null, joined_at_epoch_ms: 99 }],
};
vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string) => invoke(command) }));
vi.mock('@/lib/studio/backups', () => ({ backUpGuest: () => backup() }));
vi.mock('../SessionProvider', () => ({ useSession: () => ({ state: session, sessionStatus: 'active' }) }));

afterEach(() => vi.restoreAllMocks());

it('requires native consent, a current join, a live call and a recording guest for each backup', async () => {
  const guest = { clientId: 'a', role: 'participant', connectionState: 'connected', recording: true };
  const render = () => createElement(GuestBackups, {
    busy: false,
    room: {
      remoteStreams: new Map([['a', { active: true }]]),
      state: { participants: [{ ...guest }] },
    } as unknown as MeshAudioRoom,
  });
  let root: ReturnType<typeof create>;
  await act(async () => { root = create(render()); });
  const update = () => act(async () => root.update(render()));
  session.isRecording = true;
  session.recordingParticipants[0].joined_at_epoch_ms = 101;
  await update();
  expect(backup).not.toHaveBeenCalled();
  session.isRecording = false;
  await update();
  await act(async () => { await root.root.findByType('button').props.onClick(); });
  expect(invoke).toHaveBeenCalledWith('backup_arm');
  session.isRecording = true;
  session.recordingStart = 200;
  await update();
  expect(backup).not.toHaveBeenCalled();
  session.recordingParticipants[0].joined_at_epoch_ms = 201;
  guest.recording = false;
  await update();
  expect(backup).not.toHaveBeenCalled();
  guest.recording = true;
  await update();
  expect(backup).toHaveBeenCalledTimes(1);
  guest.connectionState = 'stale';
  await update();
  expect(stop).toHaveBeenCalledTimes(1);
  guest.connectionState = 'connected';
  await update();
  expect(backup).toHaveBeenCalledTimes(2);
  session.isRecording = false;
  await update();
  expect(stop).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
});
