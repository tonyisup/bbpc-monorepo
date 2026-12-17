'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import { BookmarkSimpleIcon, HeadphonesIcon, WaveformIcon } from '@phosphor-icons/react';
import { isTauri } from '@tauri-apps/api/core';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import type { RecordingEngine } from '@/hooks/useRecordingEngine';
import { useUniqueId } from '@/hooks/useUniqueId';
import { StudioMonitor } from '@/lib/studio/monitor';
import { guestRecording } from '@/lib/studio/guest-recording';
import { useSession } from '../SessionProvider';
import { useAudio } from '../AudioProvider';
import { usePresence } from '../PresenceProvider';
import { GuestBackups } from './GuestBackups';
import { TrackLane } from './TrackLane';

const colors = ['#83b9ff', '#edaa77', '#c3a2ff', '#f49aa9', '#9fd27e'];
type MixerProps = { room: MeshAudioRoom; engine: RecordingEngine; busy: boolean };

export function Mixer({ room, engine, busy }: MixerProps) {
  const { state, elapsedMs, participantClientId, dispatch, sessionStatus } = useSession();
  const { members } = usePresence();
  const { stopAll } = useAudio();
  const [seconds, setSeconds] = useState(30);
  const [solo, setSolo] = useState<string | null>(null);
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [meter, setMeter] = useState<{ context: AudioContext; monitor: StudioMonitor } | null>(null);
  const [meterPaused, setMeterPaused] = useState(false);
  const [meterError, setMeterError] = useState(false);
  const newId = useUniqueId('mark');
  const { remoteStreams, setMonitorVolume } = room;
  const { joined, participants, muted } = room.state;
  const live = state.isRecording;
  const active = engine.state.isRecording;
  const ended = sessionStatus === 'ended';

  const monitoring = joined || active;
  useEffect(() => {
    if (!monitoring) return;
    let context: AudioContext;
    try {
      context = new AudioContext();
    } catch {
      queueMicrotask(() => setMeterError(true));
      return;
    }
    const monitor = new StudioMonitor(context);
    const update = () => setMeterPaused(context.state !== 'running');
    context.onstatechange = update;
    queueMicrotask(() => {
      setMeterError(false);
      setMeter({ context, monitor });
      update();
    });
    return () => {
      context.onstatechange = null;
      monitor.dispose();
      void context.close();
    };
  }, [monitoring]);

  const selected = solo && remoteStreams.has(solo) && participants.some(
    guest => guest.clientId === solo && guest.connectionState === 'connected'
  ) ? solo : null;
  useEffect(() => {
    for (const id of remoteStreams.keys()) {
      setMonitorVolume(id, selected && selected !== id ? 0 : volumes[id] ?? 1);
    }
    return () => { for (const id of remoteStreams.keys()) setMonitorVolume(id, 1); };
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
  const segment = state.segments.find(s => s.end_ms === null);

  return <main className="studio-mixer">
    <div className="studio-tools">
      <WaveformIcon size={21} /><strong>Live monitor</strong>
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
          {live && currentRun && state.notes.map(note => {
            const age = elapsedMs - note.timestamp_ms;
            if (note.timestamp_ms < currentRun.timeline_start_ms || age < 0 || age > seconds * 1000) return null;
            return <i key={note.id} title={note.text} style={{ right: age / (seconds * 10) + '%' }} />;
          })}
        </div>
      </div>
      <TrackLane {...lane} id="host" name={state.hostName + ' · You'} color="#69e6bf"
        stream={active ? engine.getMonitorStream('mic') : room.localStream}
        quiet={joined && muted} warning={live && !active || joined && muted}
        status={[active ? 'REC' : live ? 'Not recording' : joined ? 'Connected' : 'Mic off', joined && muted ? 'Muted' : ''].filter(Boolean).join(' · ')} />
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
            <button aria-pressed={selected === id} disabled={!stream} title="Listen to this guest only"
              onClick={() => setSolo(selected === id ? null : id)}><HeadphonesIcon />Solo</button>
            <input type="range" aria-label={guest.displayName + ' monitor volume'} min="0" max="1" step=".01"
              value={volumes[id] ?? 1} onChange={event => setVolumes({ ...volumes, [id]: +event.target.value })} />
          </div>
        </TrackLane>;
      })}
      <TrackLane {...lane} id="sounders" name="Sounders" color="#ffd479" quiet
        stream={active ? engine.getMonitorStream('sounders') : null} status={active ? 'REC · Local mix' : 'Meters during recording'}>
        <button onClick={stopAll}>Stop all sounds</button>
      </TrackLane>
      {!ended && !joined && <p>Join audio to check levels and hear your guests.</p>}
      {joined && !guests.length && <p>Copy the invite link to bring guests into the call.</p>}
      {joined && waiting.length > 0 && <p>Outside the call · {waiting.map(m => m.name).join(', ')}</p>}
    </div>
    <div className="studio-info">
      {monitoring && meterError && <span role="alert">Audio meters unavailable</span>}
      {monitoring && !meterError && meterPaused && <button onClick={() => void meter?.context.resume().catch(() => setMeterError(true))}>Enable meters</button>}
      {cue && <button disabled={ended} onClick={() => dispatch({ type: 'UPDATE_EDIT_CUE', id: cue.id, end_ms: elapsedMs })}>End {cue.type}</button>}
      {segment && <button disabled={ended} onClick={() => dispatch({ type: 'END_SEGMENT', id: segment.id, end_ms: elapsedMs })}>End {segment.label}</button>}
      {isTauri() && <GuestBackups room={room} busy={busy} />}
      <span>Peak / RMS · last {seconds}s</span>
    </div>
  </main>;
}
