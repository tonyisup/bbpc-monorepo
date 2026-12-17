'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import { BookmarkSimpleIcon, HeadphonesIcon, WaveformIcon } from '@phosphor-icons/react';
import { isTauri } from '@tauri-apps/api/core';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import type { RecordingEngine } from '@/hooks/useRecordingEngine';
import { useUniqueId } from '@/hooks/useUniqueId';
import { visibleCue } from '@/lib/studio/visible-cue';
import { StudioMonitor } from '@/lib/studio/monitor';
import { guestRecording } from '@/lib/studio/guest-recording';
import { useSession } from '../SessionProvider';
import { useAudio } from '../AudioProvider';
import { usePresence } from '../PresenceProvider';
import { GuestBackups } from './GuestBackups';
import { ActiveSounders } from './ActiveSounders';
import { TrackLane } from './TrackLane';

const colors = ['#83b9ff', '#edaa77', '#c3a2ff', '#f49aa9', '#9fd27e'];
type MixerProps = {
  room: MeshAudioRoom;
  engine: RecordingEngine;
  busy: boolean;
  micGain: number;
  setMicGain: (gain: number) => void;
};

export function Mixer({ room, engine, busy, micGain, setMicGain }: MixerProps) {
  const { state, elapsedMs, participantClientId, dispatch, sessionStatus, catalogStatus } = useSession();
  const { members } = usePresence();
  const { stopAll, setSounderMonitor, volume, setVolume, resumeAudio } = useAudio();
  const [seconds, setSeconds] = useState(30);
  const [solo, setSolo] = useState<string | null>(null);
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [meter, setMeter] = useState<{ context: AudioContext; monitor: StudioMonitor; sounders: MediaStreamAudioDestinationNode } | null>(null);
  const [micRecovery, setMicRecovery] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [meterPaused, setMeterPaused] = useState(false);
  const [meterError, setMeterError] = useState(false);
  const newId = useUniqueId('mark');
  const { remoteStreams, setMonitorVolume } = room;
  const { joined, participants, muted } = room.state;
  const live = state.isRecording;
  const active = engine.state.isRecording;
  const ended = sessionStatus === 'ended';

  const monitoring = joined || active;
  const callContext = room.studioMic?.context;
  const locked = active && !engine.state.inputSwitchable;
  function restoreAudio() {
    setSolo(null);
    resumeAudio();
    void room.retryPlayback();
  }
  async function restartMic() {
    restoreAudio();
    setMicRecovery('busy');
    try {
      await room.setInputDevice(room.state.selectedInputDeviceId ?? '');
      setMicRecovery('idle');
    } catch {
      setMicRecovery('failed');
    }
  }
  useEffect(() => {
    if (!monitoring) return;
    let context: AudioContext;
    try {
      context = callContext ?? new AudioContext();
    } catch {
      queueMicrotask(() => setMeterError(true));
      return;
    }
    const monitor = new StudioMonitor(context);
    const sounders = context.createMediaStreamDestination();
    setSounderMonitor(sounders);
    const update = () => setMeterPaused(context.state !== 'running');
    context.onstatechange = update;
    queueMicrotask(() => {
      setMeterError(false);
      setMeter({ context, monitor, sounders });
      update();
    });
    return () => {
      context.onstatechange = null;
      setSounderMonitor(null);
      sounders.stream.getTracks().forEach(track => track.stop());
      monitor.dispose();
      if (!callContext) void context.close();
    };
  }, [monitoring, callContext, setSounderMonitor]);

  // The recorder owns a different AudioContext. Tap its stream into the
  // monitor only, never back into the speakers or the recording graph.
  const localSounders = active ? engine.getMonitorStream('sounders') : null;
  useEffect(() => {
    if (!meter || !localSounders?.active || meter.context.state === 'closed') return;
    const local = meter.context.createMediaStreamSource(localSounders);
    local.connect(meter.sounders);
    return () => local.disconnect();
  }, [meter, localSounders]);

  const selected = solo && volumes[solo] !== 0 && remoteStreams.get(solo)?.active && participants.some(
    guest => guest.clientId === solo && !guest.muted && guest.connectionState === 'connected'
  ) ? solo : null;
  // A reconnect should never silence the rest of the room again.
  if (solo !== selected) setSolo(null);
  const soloStream = selected ? remoteStreams.get(selected) : null;
  useEffect(() => {
    if (!soloStream) return;
    const clear = () => setSolo(null);
    soloStream.addEventListener('inactive', clear);
    return () => soloStream.removeEventListener('inactive', clear);
  }, [soloStream]);

  const restoreLevels = useEffectEvent(() => {
    for (const id of remoteStreams.keys()) setMonitorVolume(id, 1);
  });
  useEffect(() => () => restoreLevels(), []);
  useEffect(() => {
    for (const id of remoteStreams.keys()) {
      setMonitorVolume(id, selected && selected !== id ? 0 : volumes[id] ?? 1);
    }
  }, [remoteStreams, selected, setMonitorVolume, volumes]);

  function addMarker() {
    if (!live || ended) return;
    dispatch({ type: 'ADD_NOTE', note: {
      id: newId(), text: 'Edit marker', timestamp_ms: elapsedMs, author: state.hostName,
    } });
  }
  const markFromKeyboard = useEffectEvent(addMarker);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
          (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]'))) return;
      if (event.key.toLowerCase() === 'm') markFromKeyboard();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);

  const guests = participants.filter(p => p.clientId !== participantClientId);
  const waiting = members.filter(m => m.id !== participantClientId && !guests.some(g => g.clientId === m.id));
  const monitor = joined || active ? meter?.monitor ?? null : null;
  const lane = { monitor, seconds };
  const currentRun = state.recordingRuns.at(-1);
  const cue = state.editCues.find(c => c.end_ms === null);
  const segment = state.segments.findLast(s => s.end_ms === null);

  return <main className="studio-mixer">
    <div className="studio-tools">
      <WaveformIcon size={21} /><strong>Live monitor</strong>
      {selected && <button className="studio-solo" onClick={() => setSolo(null)}>Hear all guests</button>}
      <span title="The waveform reflects the call. REC is reported by the guest.">Call audio</span>
      <div className="studio-zoom" aria-label="Waveform history">
        {[10, 30, 60].map(n => <button key={n} aria-pressed={seconds === n} onClick={() => setSeconds(n)}>{n}s</button>)}
      </div>
      <button onClick={addMarker} disabled={!live || ended} title="Add a timestamped note (M)">
        <BookmarkSimpleIcon /> Mark <kbd>M</kbd>
      </button>
    </div>
    <div className="studio-lanes">
      <div className="studio-ruler">
        <span>TRACKS <span>PEAK · dBFS</span></span>
        <div>{[1, .8, .6, .4, .2, 0].map(part => <span key={part}>{part ? '−' + Math.round(part * seconds) + 's' : 'Now'}</span>)}
          {live && currentRun && state.editCues.map(item => {
            const span = visibleCue(item, currentRun.timeline_start_ms, elapsedMs, seconds);
            if (!span) return null;
            const label = [item.type, item.reason, item.author].filter(Boolean).join(' · ');
            return <span className="studio-cue" key={item.id} title={label} aria-label={label}
              data-type={item.type} data-open={item.end_ms === null} style={span}>{item.type}</span>;
          })}
          {live && currentRun && state.notes.map(note => {
            const age = elapsedMs - note.timestamp_ms;
            if (note.timestamp_ms < currentRun.timeline_start_ms || age < 0 || age > seconds * 1000) return null;
            return <i key={note.id} title={note.text} style={{ right: age / (seconds * 10) + '%' }} />;
          })}
        </div>
      </div>
      <TrackLane {...lane} id="host" name={state.hostName + ' · You'} color="#69e6bf"
        stream={active ? engine.getMonitorStream('mic') : room.studioMic?.stream ?? room.localStream}
        quiet={joined && muted} warning={live && !active || joined && muted}
        status={[active ? 'REC' : live ? 'Not recording' : joined ? 'Connected' : 'Mic off', joined && muted ? 'Muted' : ''].filter(Boolean).join(' · ')}>
        <div className="studio-listen" title="Microphone input for the call and your recording">
          <small>Gain</small>
          <input type="range" aria-label="Microphone gain" min="0" max="2" step=".01" disabled={locked}
            value={micGain} onChange={event => setMicGain(+event.target.value)} />
          <output>{Math.round(micGain * 100)}%</output>
        </div>
        {joined && <div>
          {muted && <button onClick={() => room.setMuted(false)}>Unmute</button>}
          <button disabled={locked || micRecovery === 'busy'} onClick={restartMic}
            title="Reopen the selected microphone and restore playback. Mute is preserved.">
            {micRecovery === 'busy' ? 'Opening…' : 'Restart mic'}
          </button>
        </div>}
      </TrackLane>
      {guests.map((guest, index) => {
        const { clientId: id, connectionState } = guest;
        const connected = connectionState === 'connected';
        const stream = connected ? remoteStreams.get(id) : null;
        const rec = live && guestRecording(guest, state.recordingStart, state.recordingParticipants);
        const status = [connected ? (!stream ? 'Waiting for audio' : guest.muted ? 'Muted' : 'Connected') : connectionState,
          live ? (rec ? 'REC' : connected ? 'Not recording' : 'REC unknown') : ''].filter(Boolean).join(' · ');
        return <TrackLane {...lane} key={id} id={'guest-' + id} name={guest.displayName} color={colors[index % colors.length]}
          stream={stream ?? null} status={status} quiet={guest.muted}
          warning={!stream || live && !rec}>
          <div className="studio-listen">
            <button aria-pressed={selected === id} disabled={!stream?.active || guest.muted || volumes[id] === 0} title="Listen to this guest only"
              onClick={() => setSolo(selected === id ? null : id)}><HeadphonesIcon />{selected === id ? 'Exit solo' : 'Solo'}</button>
            <input type="range" aria-label={guest.displayName + ' monitor volume'} min="0" max="1" step=".01"
              value={volumes[id] ?? 1} onChange={event => setVolumes({ ...volumes, [id]: +event.target.value })} />
          </div>
        </TrackLane>;
      })}
      <TrackLane {...lane} id="sounders" name="Sounders" color="#ffd479" quiet
        stream={monitoring ? meter?.sounders.stream ?? null : null} status={monitoring ? 'Host + guests' : 'Join audio to monitor'}>
        <div className="studio-listen" title="Local playback and your sounder recording. Guests receive the level at trigger time.">
          <small>Level</small>
          <input type="range" aria-label="Sounder volume" min="0" max="1" step=".01"
            value={volume} onChange={event => setVolume(+event.target.value)} />
          <output>{Math.round(volume * 100)}%</output>
        </div>
        <button onClick={stopAll}>Stop all sounds</button>
      </TrackLane>
      <ActiveSounders />
      {!ended && !joined && <p>Join audio to check levels and hear your guests.</p>}
      {joined && !guests.length && <p>Copy the invite link to bring guests into the call.</p>}
      {joined && waiting.length > 0 && <p>Outside the call · {waiting.map(m => m.name).join(', ')}</p>}
    </div>
    <div className="studio-info">
      {joined && micRecovery === 'failed' && <span role="alert">Couldn’t reopen mic. Select another input.</span>}
      {monitoring && <button onClick={restoreAudio} title="Exit solo and resume playback without changing mute or restarting the take">Restore audio</button>}
      {monitoring && meterError && <span role="alert">Audio meters unavailable</span>}
      {monitoring && !meterError && meterPaused && <button onClick={() => void meter?.context.resume().catch(() => setMeterError(true))}>Enable audio</button>}
      {cue && <button disabled={ended} onClick={() => dispatch({ type: 'UPDATE_EDIT_CUE', id: cue.id, end_ms: elapsedMs })}>End {cue.type}</button>}
      {segment && <button disabled={ended || Boolean(segment.outroSounderId && catalogStatus === 'loading')} onClick={() => dispatch({ type: 'END_SEGMENT', id: segment.id, end_ms: elapsedMs })}>End {segment.label}</button>}
      {isTauri() && <GuestBackups room={room} busy={busy} />}
      <span>Peak / RMS · last {seconds}s</span>
    </div>
  </main>;
}
