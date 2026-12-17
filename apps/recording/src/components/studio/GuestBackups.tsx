'use client';

import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { backUpGuest } from '@/lib/studio/backups';
import { guestRecording } from '@/lib/studio/guest-recording';
import type { MeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import { useSession } from '../SessionProvider';

export function GuestBackups({ room, busy }: { room: MeshAudioRoom; busy: boolean }) {
  const { state, sessionStatus } = useSession();
  const [armed, setArmed] = useState(false);
  const [arming, setArming] = useState(false);
  const [error, setError] = useState('');
  const [files, setFiles] = useState(0);
  const tracks = useRef(new Map<string, { stream: MediaStream; stop: () => void }>());
  const { participants } = room.state;
  const { remoteStreams } = room;
  const { isRecording, recordingParticipants, recordingStart } = state;
  const ended = sessionStatus === 'ended';
  const protect = busy || files > 0;
  useEffect(() => {
    void invoke('studio_busy', { busy: protect }).catch(() => setError('Close protection unavailable'));
  }, [protect]);

  useEffect(() => {
    const active = tracks.current;
    return () => {
      active.forEach(track => track.stop());
      active.clear();
    };
  }, []);

  useEffect(() => {
    const keep = new Set<string>();
    if (armed && isRecording && !ended && recordingStart) {
      for (const guest of participants) {
        if (guest.role !== 'participant' || !guestRecording(guest, recordingStart, recordingParticipants)) continue;
        const id = guest.clientId;
        const stream = remoteStreams.get(id);
        if (!stream?.active) continue;
        keep.add(id);
        if (tracks.current.get(id)?.stream === stream) continue;
        tracks.current.get(id)?.stop();
        const fail = () => setError('Incomplete call backup for ' + guest.displayName);
        try {
          const stop = backUpGuest(stream, guest.displayName, fail, () => setFiles(n => n - 1));
          tracks.current.set(id, { stream, stop });
          queueMicrotask(() => setFiles(n => n + 1));
        } catch {
          fail();
          tracks.current.set(id, { stream, stop: () => {} });
        }
      }
    }
    for (const [id, track] of tracks.current) {
      if (!keep.has(id)) {
        track.stop();
        tracks.current.delete(id);
      }
    }
  }, [armed, ended, isRecording, recordingParticipants, recordingStart, participants, remoteStreams]);

  async function toggle() {
    setArming(true);
    try {
      setArmed(await invoke<boolean>('backup_arm', { enabled: !armed }));
    } catch {
      setError('Could not change call backups');
    } finally {
      setArming(false);
    }
  }

  return <>
    <button onClick={toggle} disabled={arming || isRecording || ended || files > 0}
      aria-pressed={armed} title="Optional guest call audio in Downloads/BBPC Studio. Enable before recording.">
      Call backups · {files ? (isRecording ? files + ' tracks' : 'Saving…') : armed ? 'Armed' : 'Off'}
    </button>
    {error && <span role="alert">{error}</span>}
  </>;
}
