'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from './SessionProvider';
import { WaveformIcon } from '@phosphor-icons/react';
import { Mixer } from './studio/Mixer';
import { useAudio } from './AudioProvider';
import { useRecordingEngine } from '@/hooks/useRecordingEngine';
import { useRecordingUpload } from '@/hooks/useRecordingUpload';
import { useRecordingSync } from '@/hooks/useRecordingSync';
import { useMeshAudioRoom } from '@/hooks/useMeshAudioRoom';
import { createDurableSink } from '@/lib/recordings/durable-sink';
import { durableRecordingStore } from '@/lib/recordings/durable-store';
import { ensureServerClock, serverNow } from '@/lib/clock';

const CLOCK_UNAVAILABLE = 'Could not reach the server to line up clocks, so the take would be misplaced in the episode. Check your connection and try again.';

function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

const DISPLAY_NAME_STORAGE_KEY = 'bbpc-display-name-v1';

function readStoredDisplayName(): string | null {
  try {
    const storedName = window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY)?.trim();
    return storedName || null;
  } catch {
    return null;
  }
}

function writeStoredDisplayName(name: string) {
  try {
    window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, name);
  } catch {
    // The server-side participant record remains authoritative.
  }
}

function VUMeter({ level }: { level: number }) {
  const bars = 8;
  const activeBars = Math.round(level * bars);
  return (
    <div className="flex items-end gap-0.5 h-4">
      {Array.from({ length: bars }).map((_, i) => (
        <div
          key={i}
          className={`w-1 rounded-sm transition-all ${
            i < activeBars
              ? i >= bars - 2
                ? 'bg-[var(--danger)]'
                : i >= bars - 4
                ? 'bg-[var(--warning)]'
                : 'bg-[var(--success)]'
              : 'bg-[var(--card-border)]'
          }`}
          style={{ height: `${((i + 1) * 100) / bars}%` }}
        />
      ))}
    </div>
  );
}

function audioConnectionLabel(state: string): string {
  if (state === 'connected') return 'connected';
  if (state === 'connecting' || state === 'new') return 'connecting';
  if (state === 'disconnected') return 'reconnecting';
  if (state === 'failed' || state === 'closed') return 'disconnected';
  return state;
}

export function DashboardHeader({ studio = false }: { studio?: boolean }) {
  const {
    state,
    elapsedMs,
    dispatch,
    sessionId,
    inviteUrl,
    participantClientId,
    participantAccessToken,
    participantRole,
    sessionStatus,
    pendingEventCount,
    syncError,
    rejectedEventCount,
    retryPendingEvents,
  } = useSession();
  const { stopAll } = useAudio();
  const recovery = useRecordingUpload(sessionId, state.episode, state.hostName);
  const [micGain, setMicGain] = useState(1);
  const recording = useRecordingEngine(recovery.retain, studio ? micGain : undefined);
  const uploadStatus = recovery.status;
  const uploadTracks = recovery.upload;
  const [saveError, setSaveError] = useState<string | null>(null);
  // Whether the current take is also being written to this device.
  const [savingOnDevice, setSavingOnDevice] = useState<boolean | null>(null);
  const savingEditRef = useRef(false);
  const transportBusyRef = useRef(false);
  const [transportBusy, setTransportBusy] = useState(false);
  const [endingSession, setEndingSession] = useState(false);
  const endingSessionRef = useRef(false);
  const forcedUploadRef = useRef(false);
  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);
  const storedNameAppliedRef = useRef(false);
  const [micPermissionOk, setMicPermissionOk] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const hostName = state.hostName;
  const episodeName = state.episode;
  const [editingEpisode, setEditingEpisode] = useState(false);
  const [episodeInput, setEpisodeInput] = useState('');
  const episodeInputRef = useRef<HTMLInputElement>(null);

  const saveEpisode = useCallback(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || savingEditRef.current) return;
    savingEditRef.current = true;
    setSaveError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/episode`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episode: trimmed }),
      });
      if (!res.ok) throw new Error(`Could not save episode title (${res.status}). Try again.`);
      dispatch({ type: 'UPDATE_EPISODE', episode: trimmed });
      setEditingEpisode(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save episode title');
    } finally { savingEditRef.current = false; }
  }, [dispatch, sessionId]);

  const startEpisodeEdit = useCallback(() => {
    setEpisodeInput(episodeName);
    setEditingEpisode(true);
    setTimeout(() => {
      episodeInputRef.current?.focus();
      episodeInputRef.current?.select();
    }, 0);
  }, [episodeName]);

  const saveName = useCallback(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || savingEditRef.current) return;
    savingEditRef.current = true;
    setSaveError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/participant`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: trimmed }),
      });
      if (!res.ok) throw new Error(`Could not save your name (${res.status}). Try again.`);
      writeStoredDisplayName(trimmed);
      dispatch({ type: 'UPDATE_HOST_NAME', hostName: trimmed });
      setEditingName(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save your name');
    } finally { savingEditRef.current = false; }
  }, [dispatch, sessionId]);

  const startNameEdit = useCallback(() => {
    setNameInput(hostName);
    setEditingName(true);
    setTimeout(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }, 0);
  }, [hostName]);

  useEffect(() => {
    if (storedNameAppliedRef.current || sessionStatus === 'ended') return;

    storedNameAppliedRef.current = true;
    const storedName = readStoredDisplayName();
    if (!storedName || storedName === hostName) return;

    queueMicrotask(() => saveName(storedName));
  }, [hostName, saveName, sessionStatus]);

  // Realtime recording sync
  const recordingStartRef = useRef<number>(0);
  const stoppedTakesRef = useRef(new Set<number>());
  const joiningTakeRef = useRef<{ startedAt: number; canceled: boolean } | null>(null);
  // Consent is scoped to this mounted guest session. Replayed timeline events
  // cannot arm the lobby or trigger capture.
  const [inLobby, setInLobby] = useState(false);
  const [liveStart, setLiveStart] = useState<number | null>(null);
  const attemptedStart = useRef<number | null>(null);
  const isOwner = participantRole === 'owner';
  const meshAudio = useMeshAudioRoom({
    micGain: studio ? micGain : undefined,
    sessionId,
    clientId: participantClientId,
    accessToken: participantAccessToken,
    displayName: hostName,
    role: participantRole,
    recording: recording.state.isRecording,
    recordingStartedAt: state.recordingStart,
    sessionEnded: sessionStatus === 'ended',
    onAudioJoined: joinedAudioAt => {
      dispatch({
        type: 'JOIN_AUDIO',
        participant: {
          clientId: participantClientId,
          name: hostName,
          role: participantRole,
          joinedAudioAt,
          recordingStartedAt: state.recordingStart,
        },
      });
    },
    onAudioLeft: leftAudioAt => {
      dispatch({
        type: 'LEAVE_AUDIO',
        participant: {
          clientId: participantClientId,
          leftAudioAt,
          recordingStartedAt: state.recordingStart,
        },
      });
    },
    onDisconnectStarted: disconnect => {
      dispatch({
        type: 'START_AUDIO_DISCONNECT',
        disconnect: {
          ...disconnect,
          recordingStartedAt: state.recordingStart,
        },
      });
    },
    onDisconnectEnded: disconnect => {
      dispatch({
        type: 'END_AUDIO_DISCONNECT',
        disconnect: {
          ...disconnect,
          recordingStartedAt: state.recordingStart,
        },
      });
    },
  });

  const joinLobby = async () => {
    if (isOwner || sessionStatus === 'ended' || state.isRecording || recovery.hasPending()) return;
    setInLobby(true);
    if (!meshAudio.state.joined) {
      await meshAudio.joinAudio();
      if (!meshAudio.getLocalStream()) setInLobby(false);
    }
  };

  function leaveLobby() {
    setInLobby(false);
    if (joiningTakeRef.current) joiningTakeRef.current.canceled = true;
  }

  // Keep recording the call's microphone when it changes or goes away.
  const meshLocalStream = meshAudio.localStream;
  const replaceMicStream = recording.replaceMicStream;
  useEffect(() => {
    if (!recording.state.isRecording || !recording.state.inputSwitchable) return;
    void replaceMicStream(meshLocalStream);
  }, [meshLocalStream, recording.state.inputSwitchable, recording.state.isRecording, replaceMicStream]);

  const dispatchRecordingJoin = useCallback((recordingStartedAt: number, joinedAt: number) => {
    dispatch({
      type: 'JOIN_RECORDING',
      participant: {
        clientId: participantClientId,
        name: hostName,
        role: participantRole,
        joinedAt,
        recordingStartedAt,
      },
    });
  }, [dispatch, hostName, participantClientId, participantRole]);

  const dispatchRecordingLeave = useCallback((
    recordingStartedAt: number,
    leftAt: number,
    reason: 'left' | 'host-stopped',
  ) => {
    dispatch({
      type: 'LEAVE_RECORDING',
      participant: {
        clientId: participantClientId,
        leftAt,
        recordingStartedAt,
        reason,
      },
    });
  }, [dispatch, participantClientId]);

  // Each take is written to this device as it is captured, so a crash or
  // reload does not lose it; without IndexedDB it stays in memory only.
  const createTakeSink = useCallback(() => {
    const store = durableRecordingStore();
    setSavingOnDevice(store !== null);
    if (!store) return undefined;
    return createDurableSink(store, { sessionId, episode: state.episode, hostName }, error => {
      console.error('[Recording] Could not save audio on this device:', error);
      setSavingOnDevice(false);
    });
  }, [hostName, sessionId, state.episode]);

  const joinActiveRecording = useCallback(async (recordingStartedAt: number) => {
    if (sessionStatus === 'ended' || recording.state.isRecording || recovery.hasPending() || transportBusyRef.current || stoppedTakesRef.current.has(recordingStartedAt)) return;
    const attempt = { startedAt: recordingStartedAt, canceled: false };
    joiningTakeRef.current = attempt;
    transportBusyRef.current = true;
    setTransportBusy(true);
    try {
      // A take left on this device must be dealt with first.
      await recovery.whenRestored();
      if (recovery.hasPending() || attempt.canceled) return;
      if (!await ensureServerClock()) {
        setSaveError(CLOCK_UNAVAILABLE);
        return;
      }
      setSaveError(current => current === CLOCK_UNAVAILABLE ? null : current);
      if (attempt.canceled) return;
      if (!meshAudio.state.joined) await meshAudio.joinAudio();
      const micStream = meshAudio.getLocalStream();
      if (!micStream || attempt.canceled) return;
      setMicPermissionOk(true);
      await recording.startRecording({ mediaStream: micStream, sink: createTakeSink() });
      if (attempt.canceled) {
        // The host stopped while microphone/recorder startup was pending.
        // Finalize any capture immediately and preserve it through upload recovery.
        await uploadTracks(await recording.stopRecording());
        return;
      }
      recordingStartRef.current = recordingStartedAt;
      dispatchRecordingJoin(recordingStartedAt, serverNow());
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not join recording');
    } finally {
      if (joiningTakeRef.current === attempt) joiningTakeRef.current = null;
      if (attempt.canceled && recordingStartRef.current === recordingStartedAt) recordingStartRef.current = 0;
      transportBusyRef.current = false;
      setTransportBusy(false);
    }
  }, [createTakeSink, dispatchRecordingJoin, meshAudio, recording, sessionStatus, recovery, uploadTracks]);

  const leaveActiveRecording = useCallback(async (reason: 'left' | 'host-stopped') => {
    const recordingStartedAt = recordingStartRef.current || state.recordingStart;
    if (!recordingStartedAt || !recording.state.isRecording || transportBusyRef.current) return;
    transportBusyRef.current = true;
    setTransportBusy(true);
    try {
      dispatchRecordingLeave(recordingStartedAt, serverNow(), reason);
      const tracks = await recording.stopRecording();
      recordingStartRef.current = reason === 'host-stopped' ? 0 : recordingStartedAt;
      await uploadTracks(tracks);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not stop recording');
    } finally {
      transportBusyRef.current = false;
      setTransportBusy(false);
    }
  }, [dispatchRecordingLeave, recording, state.recordingStart, uploadTracks]);

  const handleRemoteStart = useCallback((startedAt: number) => {
    console.log('[Recording] Remote host started recording at', startedAt);
    setLiveStart(startedAt);
  }, []);

  const handleRemoteStop = useCallback(async (startedAt: number, durationMs: number) => {
    console.log('[Recording] Remote host stopped recording', { startedAt, durationMs });
    stoppedTakesRef.current.add(startedAt);
    setLiveStart(current => current === startedAt ? null : current);
    const joining = joiningTakeRef.current;
    if (!isOwner && joining?.startedAt === startedAt) {
      joining.canceled = true;
      return;
    }
    if (!isOwner && recording.state.isRecording && recordingStartRef.current === startedAt) {
      await leaveActiveRecording('host-stopped');
    }
    if (recordingStartRef.current === startedAt) recordingStartRef.current = 0;
  }, [isOwner, leaveActiveRecording, recording.state.isRecording]);

  const recordingSync = useRecordingSync({
    sessionId,
    clientId: participantClientId,
    accessToken: participantAccessToken,
    participantRole,
    onRemoteStart: handleRemoteStart,
    onRemoteStop: handleRemoteStop,
  });

  const copyInvite = useCallback(async () => {
    if (sessionStatus === 'ended' || inviteUrl === null) return;

    try {
      await navigator.clipboard.writeText(inviteUrl);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 1800);
    } catch (err) {
      console.error('[Session] Failed to copy invite link:', err);
      window.prompt('Copy the invite link', inviteUrl);
    }
  }, [inviteUrl, sessionStatus]);

  // Unified start: session + audio recording + broadcast
  const handleStartRecording = async () => {
    if (!isOwner || sessionStatus === 'ended' || recovery.hasPending() || transportBusyRef.current || pendingEventCount || recordingSync.pendingCount) return;
    transportBusyRef.current = true;
    setTransportBusy(true);
    try {
      // A take left on this device must be dealt with first.
      await recovery.whenRestored();
      if (recovery.hasPending()) return;
      if (!await ensureServerClock()) {
        setSaveError(CLOCK_UNAVAILABLE);
        return;
      }
      setSaveError(current => current === CLOCK_UNAVAILABLE ? null : current);

      if (!meshAudio.state.joined) await meshAudio.joinAudio();
      const micStream = meshAudio.getLocalStream();
      if (!micStream) return;
      setMicPermissionOk(true);

      const now = serverNow();
      recordingStartRef.current = now;

      try {
        // Start the local recorder before changing shared transport state.
        await recording.startRecording({ mediaStream: micStream, sink: createTakeSink() });
      } catch (err) {
        recordingStartRef.current = 0;
        console.error('[Recording] Failed to start recording:', err);
        return;
      }

      dispatch({
        type: 'START_RECORDING',
        startedAt: now,
        participant: {
          clientId: participantClientId,
          name: hostName,
          role: 'owner',
          joinedAt: now,
        },
      });

      // Broadcast to guests
      void recordingSync.broadcastStart(now, {
        clientId: participantClientId,
        name: hostName,
        joinedAt: now,
      })?.catch(() => { /* The sync banner exposes and retains the event. */ });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Recording start could not be shared');
    } finally {
      transportBusyRef.current = false;
      setTransportBusy(false);
    }
  };

  // Unified stop: session + audio recording + broadcast + upload
  const handleStopRecording = async () => {
    if (!isOwner || transportBusyRef.current) return false;
    transportBusyRef.current = true;
    setTransportBusy(true);
    try {
      const recordingStartedAt = recordingStartRef.current || state.recordingStart || serverNow();
      const stoppedAt = serverNow();

      // Stop session recording
      dispatch({
        type: 'STOP_RECORDING',
        participant: {
          clientId: participantClientId,
          leftAt: stoppedAt,
          recordingStartedAt,
          reason: 'host-stopped',
        },
      });

      // Stop WebRTC audio recording
      const tracks = await recording.stopRecording();
      recordingStartRef.current = 0;

      // Retain/upload audio alongside the shared stop event. After an
      // interruption the take is already retained and this one is empty. A
      // failure to retain must not keep guests recording, so it cannot throw here.
      const upload = tracks.mic.size || tracks.sounders.size
        ? Promise.resolve().then(() => uploadTracks(tracks))
        : Promise.resolve(true);
      const broadcast = recordingSync.broadcastStop(recordingStartedAt, stoppedAt - recordingStartedAt, {
        clientId: participantClientId,
        leftAt: stoppedAt,
      });

      const results = await Promise.allSettled([broadcast, upload]);
      return results.every(result => result.status === 'fulfilled' && result.value !== false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not stop recording');
      return false;
    } finally {
      transportBusyRef.current = false;
      setTransportBusy(false);
    }
  };

  const hostRecordingActive = state.isRecording;
  const localRecordingActive = recording.state.isRecording;
  // Without a running audio graph the recorder holds the call's input track,
  // so changing or leaving it would silently end the take (audit R03).
  const inputLocked = localRecordingActive && !recording.state.inputSwitchable;
  const isRecording = isOwner ? (hostRecordingActive || localRecordingActive) : localRecordingActive;
  const sessionEnded = sessionStatus === 'ended';
  const timelinePaused = !isRecording && state.recordingRuns.length > 0;
  const canEditEpisode = isOwner && !sessionEnded && !hostRecordingActive && !recovery.pending;
  const guestCanJoinRecording = !isOwner && !sessionEnded && hostRecordingActive && !localRecordingActive && !recovery.pending;
  // Wait for both live host notification and matching session state. A fast
  // resume may arrive while the previous take is still being uploaded.
  useEffect(() => {
    if (!inLobby || !guestCanJoinRecording || !meshAudio.state.joined || transportBusy ||
        !liveStart || liveStart !== state.recordingStart || attemptedStart.current === liveStart) return;
    attemptedStart.current = liveStart;
    void joinActiveRecording(liveStart);
  }, [inLobby, guestCanJoinRecording, meshAudio.state.joined, transportBusy, liveStart, state.recordingStart, joinActiveRecording]);

  const canEndSession = isOwner && !sessionEnded;
  const inviteUnavailable = sessionEnded || inviteUrl === null;
  const inviteButtonClassName = inviteUnavailable
    ? 'px-2 py-1.5 text-xs font-medium rounded border border-[var(--card-border)] text-[var(--muted)] opacity-50 cursor-not-allowed transition-colors'
    : 'px-2 py-1.5 text-xs font-medium rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)] hover:border-[var(--accent)] transition-colors';

  const handleEndSession = async () => {
    if (!canEndSession || endingSessionRef.current || transportBusyRef.current) return;
    const confirmed = window.confirm('End this recording session? Active recordings will be stopped and uploaded first.');
    if (!confirmed) return;

    endingSessionRef.current = true;
    setEndingSession(true);
    stopAll();

    try {
      if (hostRecordingActive || localRecordingActive) {
        if (!await handleStopRecording()) return;
      }
      if (recovery.hasPending() && !await recovery.retry()) return;
      await Promise.all([retryPendingEvents(), recordingSync.retryPendingEvents()]);
      if (meshAudio.state.joined) {
        await meshAudio.leaveAudio();
      }

      const res = await fetch(`/api/sessions/${sessionId}/end`, { method: 'POST' });
      if (!res.ok) throw new Error(`End session failed: ${res.status}`);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not end session');
    } finally {
      endingSessionRef.current = false;
      setEndingSession(false);
    }
  };

  useEffect(() => {
    if (!sessionEnded || !localRecordingActive || forcedUploadRef.current || endingSessionRef.current) return;
    forcedUploadRef.current = true;

    void leaveActiveRecording('host-stopped').finally(() => {
      forcedUploadRef.current = false;
    });
  }, [leaveActiveRecording, localRecordingActive, sessionEnded]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (!localRecordingActive && !recovery.hasPending() && !pendingEventCount && !recordingSync.pendingCount) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [localRecordingActive, pendingEventCount, recordingSync.pendingCount, recovery]);

  const busy = isRecording || transportBusy || !!recovery.pending || pendingEventCount > 0 || recordingSync.pendingCount > 0;

  return (<>
    <header className="studio-top flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 sm:px-6 py-3 border-b border-[var(--card-border)] bg-[var(--card-bg)]">
      {studio && <strong className="studio-brand"><WaveformIcon size={24} weight="bold" />BBPC Studio</strong>}
      <div className="studio-episode flex min-w-0 items-center gap-4">
        {/* Episode name — click to edit (only when not recording) */}
        {editingEpisode && canEditEpisode ? (
          <input
            ref={episodeInputRef}
            value={episodeInput}
            onChange={e => setEpisodeInput(e.target.value)}
            onBlur={() => saveEpisode(episodeInput)}
            onKeyDown={e => {
              if (e.key === 'Enter') saveEpisode(episodeInput);
              if (e.key === 'Escape') setEditingEpisode(false);
            }}
            className="text-lg font-semibold tracking-tight px-2 py-0.5 rounded border border-[var(--accent)] bg-[var(--card-bg)] text-[var(--foreground)] w-48 focus:outline-none"
            placeholder="Episode title"
          />
        ) : (
          <button
            onClick={canEditEpisode ? startEpisodeEdit : undefined}
            className={`text-lg font-semibold tracking-tight px-2 py-0.5 rounded border transition-colors ${
              !canEditEpisode
                ? 'border-transparent cursor-default'
                : 'border-transparent hover:border-[var(--card-border)] cursor-pointer hover:text-[var(--accent)]'
            }`}
            title={canEditEpisode ? 'Click to edit episode title' : undefined}
          >
            {episodeName}
          </button>
        )}
        <span className="text-xs text-[var(--muted)]">{state.date}</span>
      </div>

      {/* Wraps on narrow screens (audit R10); transport controls come first. */}
      <div className="studio-controls flex min-w-0 flex-wrap items-center justify-end gap-2 sm:gap-3">
        <div className="studio-input flex flex-wrap items-center gap-2 sm:pr-3 sm:border-r border-[var(--card-border)]">
          {!meshAudio.state.joined ? (
            <button
              onClick={() => void meshAudio.joinAudio()}
              disabled={meshAudio.state.joining || sessionEnded}
              className="px-2 py-1.5 text-xs font-medium rounded border border-[var(--accent)] text-[var(--foreground)] hover:bg-[var(--accent)] hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {meshAudio.state.joining ? 'Joining...' : 'Join Audio'}
            </button>
          ) : (
            <button
              onClick={() => { leaveLobby(); void meshAudio.leaveAudio(); }}
              disabled={inputLocked}
              title={inputLocked ? 'Stop recording before leaving audio' : localRecordingActive ? 'Leave the call and keep recording locally' : undefined}
              className="px-2 py-1.5 text-xs font-medium rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--danger)] hover:border-[var(--danger)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              Leave Audio
            </button>
          )}

          <button
            onClick={() => meshAudio.setMuted(!meshAudio.state.muted)}
            disabled={!meshAudio.state.joined}
            className="px-2 py-1.5 text-xs font-medium rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {meshAudio.state.muted ? 'Unmute' : 'Mute'}
          </button>

          <select
            value={meshAudio.state.selectedInputDeviceId ?? ''}
            onChange={event => void meshAudio.setInputDevice(event.target.value).catch(() => setSaveError('Could not switch microphone. Check device access.'))}
            disabled={!meshAudio.state.joined || meshAudio.inputDevices.length === 0 || inputLocked}
            className="max-w-36 px-2 py-1.5 text-xs rounded border border-[var(--card-border)] bg-[var(--card-bg)] text-[var(--foreground)] disabled:opacity-50"
            title={inputLocked ? 'Stop recording before changing microphone' : 'Input device'}
          >
            <option value="">Default mic</option>
            {meshAudio.inputDevices.map(device => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || `Mic ${device.deviceId.slice(0, 6)}`}
              </option>
            ))}
          </select>

          {meshAudio.state.playbackBlocked && (
            <button
              onClick={() => void meshAudio.retryPlayback()}
              className="px-2 py-1.5 text-xs font-medium rounded border border-[var(--warning)] text-[var(--warning)] hover:bg-[var(--warning)] hover:text-black transition-colors"
            >
              Tap to enable audio
            </button>
          )}

          {!studio && meshAudio.state.participants.length > 0 && (
            <div className="hidden xl:flex items-center gap-1 max-w-xl overflow-x-auto">
              {meshAudio.state.participants.map(participant => {
                const label = audioConnectionLabel(participant.connectionState);
                const warning = state.isRecording && !participant.recording;
                return (
                  <span
                    key={participant.clientId}
                    className={`whitespace-nowrap px-2 py-1 text-[11px] rounded border ${
                      warning
                        ? 'border-[var(--warning)] text-[var(--warning)]'
                        : 'border-[var(--card-border)] text-[var(--muted)]'
                    }`}
                    title={`${participant.displayName}: ${label}`}
                  >
                    {participant.displayName}
                    {participant.muted ? ' muted' : ''}
                    {participant.recording ? ' rec' : ''}
                    {' '}
                    {label}
                  </span>
                );
              })}
            </div>
          )}

          {meshAudio.state.error && (
            <span className="max-w-44 truncate text-xs text-[var(--danger)]" title={meshAudio.state.error}>
              {meshAudio.state.error}
            </span>
          )}
        </div>

        {/* WebRTC Audio Recording Status */}
        <div className="studio-take flex items-center gap-2 sm:pr-3 sm:border-r border-[var(--card-border)]">
          {recording.state.error ? (
            <span role="alert" className="max-w-64 text-xs text-[var(--danger)]" title={recording.state.error}>
              ⚠ {recording.state.error}
            </span>
          ) : recording.state.isRecording ? (
            <>
              {!studio && <VUMeter level={recording.state.micLevel} />}
              <span className="text-xs text-[var(--danger)] font-medium animate-pulse">REC</span>
              <span className="text-xs text-[var(--muted)] font-mono">
                {studio && 'Take '}{formatElapsed(recording.state.durationMs)}
              </span>
            </>
          ) : (
            <span className="text-xs text-[var(--muted)]">
              {studio ? (sessionEnded ? 'Session ended' : 'Standby') : inLobby && !sessionEnded ? 'Lobby · Auto-record on' : micPermissionOk ? '🎙 Ready' : isOwner ? '🎙 Click Start' : 'Mic idle'}
            </span>
          )}
        </div>

        <div className="studio-alerts flex flex-col gap-1 text-xs" aria-live="polite">
          {localRecordingActive && !meshAudio.state.joined && (
            <span role="status">{meshAudio.state.muted
              ? 'Still recording locally with the mic muted. Rejoin audio to unmute.'
              : 'You left the call. Your microphone is still recording locally.'}</span>
          )}
          {localRecordingActive && savingOnDevice === false && (
            <span role="alert" className="text-[var(--warning)]">Not saved on this device. Keep this tab open until the upload finishes.</span>
          )}
          {uploadStatus === 'uploading' && <span>Uploading audio…{recovery.progress !== null && ` ${Math.floor(recovery.progress * 100)}%`}</span>}
          {uploadStatus === 'done' && <span>Audio uploaded</span>}
          {recovery.pending && <>
            <span role={uploadStatus === 'error' ? 'alert' : undefined}>{recovery.error ?? recovery.notice ?? 'Audio is saved on this device. Upload it before ending the session.'}</span>
            <div className="flex gap-2">
              <button disabled={uploadStatus === 'uploading'} onClick={() => void recovery.retry()}>Retry upload</button>
              <button onClick={() => recovery.download('mic')}>Download mic</button>
              <button onClick={() => recovery.download('sounders')}>Download sounders</button>
              <button disabled={uploadStatus === 'uploading'} onClick={() => {
                if (window.confirm('Discard this audio from this device? Download both tracks first if you want to keep them. This cannot be undone.')) recovery.discard();
              }}>Discard audio</button>
            </div>
          </>}
          {(pendingEventCount > 0 || recordingSync.pendingCount > 0) && <div role="status">
            {syncError || recordingSync.syncError ? 'Changes not saved. Keep this tab open.' : 'Saving session changes…'}
            {(syncError || recordingSync.syncError) && <button onClick={() => {
              void Promise.all([retryPendingEvents(), recordingSync.retryPendingEvents()]).then(() => setSaveError(null)).catch(() => {});
            }}>Retry saving</button>}
          </div>}
          {rejectedEventCount > 0 && <span role="alert">
            {rejectedEventCount === 1 ? '1 session change was' : `${rejectedEventCount} session changes were`} rejected and not saved.
          </span>}
          {saveError && <span role="alert">{saveError}</span>}
        </div>

        {isOwner && (
          <button
            onClick={copyInvite}
            disabled={inviteUnavailable}
            className={inviteButtonClassName}
            title={
              sessionEnded
                ? 'Session ended'
                : inviteUrl === null
                  ? 'Invite link unavailable'
                  : 'Copy invite link'
            }
          >
            {inviteCopied ? 'Copied' : studio ? 'Copy invite link' : 'Invite'}
          </button>
        )}

        {!studio && <button
          onClick={stopAll}
          className="px-2 py-1.5 text-xs font-medium rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--danger)] hover:border-[var(--danger)] transition-colors"
          title="Stop all playing sounders"
        >
          ⏹
        </button>}

        {/* Host name — click to edit */}
        {editingName ? (
          <input
            ref={nameInputRef}
            value={nameInput}
            onChange={e => setNameInput(e.target.value)}
            onBlur={() => saveName(nameInput)}
            onKeyDown={e => {
              if (e.key === 'Enter') saveName(nameInput);
              if (e.key === 'Escape') setEditingName(false);
            }}
            className="text-sm px-2 py-0.5 rounded border border-[var(--accent)] bg-[var(--card-bg)] text-[var(--foreground)] w-24 focus:outline-none"
            placeholder="Your name"
          />
        ) : (
          <button
            onClick={startNameEdit}
            className="text-sm text-[var(--muted)] hover:text-[var(--foreground)] transition-colors px-2 py-0.5 rounded border border-transparent hover:border-[var(--card-border)]"
            title="Click to set your name"
          >
            {hostName}
          </button>
        )}

        <div className="studio-transport order-first flex w-full items-center justify-end gap-2 sm:order-none sm:w-auto sm:gap-3">
          {/* Session timeline: frozen while paused between runs */}
          <div className={`font-mono text-xl font-bold tabular-nums ${isRecording ? 'text-[var(--danger)]' : 'text-[var(--muted)]'}`}>
            {studio || isRecording || timelinePaused ? formatElapsed(elapsedMs) : '--:--:--'}
            {timelinePaused && <span className="ml-2 font-sans text-xs font-medium uppercase">Paused</span>}
          </div>

          {/* Recording controls */}
          {sessionEnded ? (
            <span className="px-3 py-1.5 text-xs font-medium rounded border border-[var(--warning)]/40 text-[var(--warning)]">
              Ended
            </span>
          ) : isOwner && isRecording ? (
            <button
              onClick={handleStopRecording}
              data-pause
              disabled={transportBusy}
              className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--danger)] text-white hover:opacity-90 transition-opacity"
            >
              {studio ? 'Pause & upload' : 'Stop Recording'}
            </button>
          ) : isOwner ? (
            <button
              onClick={handleStartRecording}
              disabled={transportBusy || !!recovery.pending || pendingEventCount > 0 || recordingSync.pendingCount > 0}
              className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--success)] text-white hover:opacity-90 transition-opacity"
            >
              {timelinePaused ? 'Resume Recording' : 'Start Recording'}
            </button>
          ) : localRecordingActive ? (
            <button
              onClick={() => { leaveLobby(); void leaveActiveRecording('left'); }}
              disabled={transportBusy}
              className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--danger)] text-white hover:opacity-90 transition-opacity"
            >
              Leave Recording
            </button>
          ) : guestCanJoinRecording ? (
            <button
              disabled={transportBusy}
              onClick={() => {
                const recordingStartedAt = state.recordingStart;
                if (recordingStartedAt) void joinActiveRecording(recordingStartedAt);
              }}
              className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--success)] text-white hover:opacity-90 transition-opacity"
            >
              Join Recording
            </button>
          ) : inLobby ? (
            <button onClick={leaveLobby} className="px-3 py-1.5 text-xs rounded border border-[var(--card-border)]">
              Leave Lobby
            </button>
          ) : !hostRecordingActive && !recovery.pending ? (
            <div className="flex flex-wrap justify-end items-center gap-2">
              <span className="text-xs text-[var(--muted)] max-w-52">Join audio and record automatically when the host starts or resumes.</span>
              <button onClick={joinLobby} disabled={transportBusy || meshAudio.state.joining}
                className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--accent)] text-white disabled:opacity-50">
                Join Lobby
              </button>
            </div>
          ) : null}
          {participantRole === 'owner' && !sessionEnded && (
            <button
              data-end-session
              onClick={handleEndSession}
              disabled={!canEndSession || endingSession || transportBusy || uploadStatus === 'uploading'}
              className={`px-2 py-1.5 text-xs font-medium rounded border transition-colors ${
                canEndSession && !endingSession
                  ? 'border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--danger)] hover:border-[var(--danger)]'
                  : 'border-[var(--card-border)] text-[var(--muted)] opacity-50 cursor-not-allowed'
              }`}
              title={isRecording ? 'Stop, upload, and end session' : 'End session'}
            >
              {endingSession ? 'Ending...' : 'End Session'}
            </button>
          )}
        </div>
      </div>
      {studio && sessionEnded && <Link href="/">New session</Link>}
    </header>
    {studio && <Mixer micGain={micGain} setMicGain={setMicGain} room={meshAudio} engine={recording} busy={busy} />}
  </>);
}
