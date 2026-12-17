import { createRequire } from 'node:module';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import type { RecordingEngine } from '@/hooks/useRecordingEngine';
import { Mixer } from './Mixer';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false }));
vi.mock('../PresenceProvider', () => ({ usePresence: () => ({ members: [] }) }));
vi.mock('../SessionProvider', () => ({ useSession: () => ({
  state: { recordingRuns: [], editCues: [], segments: [], hostName: 'Host' },
}) }));
const resumeAudio = vi.fn();
vi.mock('../AudioProvider', () => ({ useAudio: () => ({ active: [], volume: 1, resumeAudio }) }));
afterEach(() => vi.unstubAllGlobals());

// Regression: ISSUE-001 — changing solo must never bounce quiet guests to full volume.
// Found by /qa on 2026-12-17
// Report: .gstack/qa-reports/run-20261217T204508Z/qa-report-studio-2026-12-17.md
it('preserves guest levels through solo and leaves solo on disconnect', async () => {
  vi.stubGlobal('window', new EventTarget());
  const setMonitorVolume = vi.fn();
  const retryPlayback = vi.fn();
  const setMuted = vi.fn();
  const setInputDevice = vi.fn();
  const participants = ['A', 'B'].map(clientId => ({ clientId, displayName: clientId, connectionState: 'connected' }));
  const remoteStreams = new Map(participants.map(p => [p.clientId, Object.assign(new EventTarget(), { active: true })]));
  const render = () => createElement(Mixer, {
    room: {
      state: { participants, joined: true, muted: true, selectedInputDeviceId: 'mic-a' },
      remoteStreams, setMonitorVolume, retryPlayback, setMuted, setInputDevice,
    } as unknown as MeshAudioRoom,
    engine: {
      state: { isRecording: true, inputSwitchable: true }, getMonitorStream: () => null,
    } as unknown as RecordingEngine, busy: true, micGain: 1, setMicGain: vi.fn(),
  });
  let root: ReturnType<typeof create>;
  await act(async () => { root = create(render()); });
  try {
    const slider = root.root.findByProps({ 'aria-label': 'B monitor volume' });
    await act(async () => slider.props.onChange({ target: { value: '0.25' } }));
    setMonitorVolume.mockClear();
    await act(async () => root.root.findAllByProps({ title: 'Listen to this guest only' })[0].props.onClick());
    expect.soft(setMonitorVolume).not.toHaveBeenCalledWith('B', 1);
    expect(setMonitorVolume).toHaveBeenCalledWith('B', 0);
    participants[0].connectionState = 'disconnected';
    await act(async () => root.update(render()));
    expect(setMonitorVolume).toHaveBeenLastCalledWith('B', .25);
    participants[0].connectionState = 'connected';
    await act(async () => root.update(render()));
    expect(setMonitorVolume).toHaveBeenLastCalledWith('B', .25);
    await act(async () => root.root.findAllByProps({ title: 'Listen to this guest only' })[0].props.onClick());
    const click = (label: string) => act(async () => {
      const control = root.root.findAllByType('button').find((button: { children: string[] }) =>
        button.children.join('') === label);
      expect(control.props.disabled).toBeFalsy();
      await control.props.onClick();
    });
    await click('Restore audio');
    expect(setMonitorVolume).toHaveBeenLastCalledWith('B', .25);
    expect(resumeAudio).toHaveBeenCalledOnce();
    expect(retryPlayback).toHaveBeenCalledOnce();
    expect(setInputDevice).not.toHaveBeenCalled();
    setInputDevice.mockRejectedValueOnce(new Error('Device unavailable'));
    await click('Restart mic');
    const alerts = () => root.root.findAllByProps({ role: 'alert' })
      .map((node: { children: string[] }) => node.children.join('')).join(' ');
    expect(alerts()).toContain('reopen mic');
    await click('Restart mic');
    expect(alerts()).not.toContain('reopen mic');
    expect(setInputDevice).toHaveBeenCalledWith('mic-a');
    expect(setMuted).not.toHaveBeenCalled();
    await click('Unmute');
    expect(setMuted).toHaveBeenCalledWith(false);
  } finally {
    await act(async () => root.unmount());
  }
});
