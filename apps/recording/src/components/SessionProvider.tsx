'use client';

import {
  createContext,
  useContext,
  useReducer,
  useCallback,
  useRef,
  useState,
  useEffect,
} from 'react';
import { useQuery } from 'convex/react';
import { createEventId, useSessionSync, type EventIdentity } from '@/hooks/useSessionSync';
import type { SessionState, SessionAction, Manifest, Sounder, SessionSyncEvent } from '@/types';
import type { SessionRole, SessionStatus } from '@/lib/sessions/types';
import { useAudio } from './AudioProvider';
import {
  actionToSyncEvent,
  createInitialState,
  sessionReducer,
  sessionStateToManifest,
  syncEventToAction,
} from '@/lib/session-state';
import { recordingApi } from '@/lib/convex/api';
import { createPortableId } from '@/lib/portable-ids';
import { timelineLengthMs } from '@/lib/session-timeline';
import { serverNow, syncServerClock } from '@/lib/clock';

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface SessionContextValue {
  state: SessionState;
  catalog: Array<Sounder & { blobName: string }>;
  catalogStatus: 'loading' | 'ready' | 'error';
  retryCatalog: () => void;
  dispatch: React.Dispatch<SessionAction>;
  elapsedMs: number;
  toManifest: () => Manifest;
  sessionId: string;
  inviteUrl: string | null;
  participantClientId: string;
  participantAccessToken: string;
  participantRole: SessionRole;
  sessionStatus: SessionStatus;
  endedAt: string | null;
  pendingEventCount: number;
  syncError: string | null;
  /** Changes the server permanently rejected; they were dropped, not saved. */
  rejectedEventCount: number;
  retryPendingEvents: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);
const CLOCK_RESYNC_MS = 10 * 60 * 1000;

interface SessionProviderProps {
  children: React.ReactNode;
  sessionId: string;
  inviteUrl: string | null;
  episode?: string;
  date?: string;
  hostName?: string;
  participantClientId: string;
  participantAccessToken: string;
  participantRole: SessionRole;
  initialStatus: SessionStatus;
  initialEndedAt?: string | null;
  sounders?: Sounder[];
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function SessionProvider({
  children,
  sessionId,
  inviteUrl,
  episode = 'EP-NEW',
  date = new Date().toISOString().slice(0, 10),
  hostName = 'host',
  participantClientId,
  participantAccessToken,
  participantRole,
  initialStatus,
  initialEndedAt = null,
  sounders = [],
}: SessionProviderProps) {
  const { play, getVolume } = useAudio();
  const [catalog, setCatalog] = useState<SessionContextValue['catalog']>([]);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [catalogStatus, setCatalogStatus] = useState<SessionContextValue['catalogStatus']>('loading');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/sounders/list', { signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw new Error('Catalog unavailable');
        const data = await res.json();
        if (controller.signal.aborted) return;
        setCatalog(data.sounders ?? []);
        setCatalogStatus('ready');
      })
      .catch(() => { if (!controller.signal.aborted) setCatalogStatus('error'); });
    return () => controller.abort();
  }, [catalogAttempt]);
  const retryCatalog = useCallback(() => {
    setCatalogStatus('loading');
    setCatalogAttempt(attempt => attempt + 1);
  }, []);
  const [state, rawDispatch] = useReducer(
    sessionReducer,
    null,
    () => createInitialState(episode, date, hostName, sounders)
  );

  // Align this device with the server clock that every participant's
  // timestamps use; refresh it over long sessions and after sleeping.
  useEffect(() => {
    void syncServerClock();
    const timer = setInterval(() => { void syncServerClock(); }, CLOCK_RESYNC_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void syncServerClock(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // Session timeline position: advances while recording, frozen while paused.
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);
  const rafRef = useRef<number>(0);
  const runs = state.recordingRuns;

  useEffect(() => {
    if (!state.isRecording) {
      return;
    }
    const tick = () => {
      setLiveElapsedMs(timelineLengthMs(runs, serverNow()));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [state.isRecording, runs]);
  // Every run is closed while paused, so the length no longer depends on now.
  const elapsedMs = state.isRecording ? liveElapsedMs : timelineLengthMs(runs, 0);

  // Identifies this mounted tab, not the participant: events it dispatched
  // locally are skipped when they echo back, while a reload replays them.
  const [eventSourceId] = useState(() => createPortableId('sess'));
  const sessionIdRef = useRef(eventSourceId);
  const pendingOutros = useRef(new Map<string, { eventId: string; sounder: Sounder }>());

  function handleRemoteEvent(event: SessionSyncEvent, { actorId, eventId }: EventIdentity) {
    // Always reconcile the winning end. A tab marker is client-supplied, so
    // only the authenticated actor and the exact queued request can fire it.
    if (event.kind === 'segment-end') {
      const pending = pendingOutros.current.get(event.id);
      pendingOutros.current.delete(event.id);
      if (pending && actorId === participantClientId && eventId === pending.eventId) {
        dispatch({ type: 'TRIGGER_SOUNDER', sounder: pending.sounder, outroFor: event.id });
      }
    } else if (actorId === participantClientId && event.from === sessionIdRef.current) return;
    const action = syncEventToAction(event);
    if (action) rawDispatch(action);
  }

  const handleLiveRemoteEvent = useCallback((event: SessionSyncEvent, { actorId }: EventIdentity) => {
    if (event.kind !== 'sounder' || (actorId === participantClientId && event.from === sessionIdRef.current)) return;
    play(event.sounder, { record: false, level: event.level });
  }, [participantClientId, play]);

  const { sendEvent, pendingCount, syncError, rejectedCount, retryPendingEvents } = useSessionSync({
    sessionId,
    clientId: participantClientId,
    accessToken: participantAccessToken,
    onRemoteEvent: handleRemoteEvent,
    onLiveRemoteEvent: handleLiveRemoteEvent,
  });
  const lifecycle = useQuery(recordingApi.sessions.getSessionLifecycle, {
    publicId: sessionId,
    clientId: participantClientId,
    accessToken: participantAccessToken,
  });
  const sessionStatus = lifecycle?.status ?? initialStatus;
  const endedAt = lifecycle?.endedAt ?? initialEndedAt;

  // Only the participant performing the action plays and publishes a cue.
  // Replayed segment events go straight to rawDispatch, never through here.
  const dispatch = useCallback((action: SessionAction) => {
    if (sessionStatus === 'ended' && action.type !== 'UPDATE_HOST_NAME') return;
    const now = timelineLengthMs(runs, serverNow());
    function publish(change: SessionAction, requestId?: string) {
      rawDispatch(change);
      const event = actionToSyncEvent(change, state.hostName, now, sessionIdRef.current);
      if (event?.kind === 'sounder') play(event.sounder);
      if (event) void sendEvent(event, requestId).catch(() => { /* The sync banner reports the failure. */ });
    }
    function trigger({ id, name, category, duration, url }: Sounder, played_at_ms: number, outroFor?: string) {
      // Catalog entries include storage fields that are not part of the sync event.
      publish({ type: 'TRIGGER_SOUNDER', sounder: { id, name, category, duration, url }, played_at_ms, level: getVolume(), outroFor });
    }
    if (action.type === 'TRIGGER_SOUNDER') {
      trigger(action.sounder, action.played_at_ms ?? now, action.outroFor);
      return;
    }
    if (action.type === 'END_SEGMENT') {
      const id = state.segments.find(s => s.id === action.id && s.end_ms === null)?.outroSounderId;
      const sounder = id && catalog.find(s => s.id === id);
      if (id) {
        if (pendingOutros.current.has(action.id)) return;
        const eventId = createEventId();
        if (sounder) pendingOutros.current.set(action.id, { eventId, sounder });
        publish({ ...action, outroLevel: getVolume() }, eventId);
        return;
      }
    }
    publish(action);
    if (action.type === 'START_SEGMENT') {
      const id = action.segment.introSounderId;
      const sounder = id && catalog.find(s => s.id === id);
      if (sounder) trigger(sounder, action.segment.start_ms);
    }
  }, [catalog, getVolume, play, runs, sendEvent, sessionStatus, state.hostName, state.segments]);

  const toManifest = useCallback(
    (): Manifest => sessionStateToManifest(state, sessionId),
    [state, sessionId],
  );

  return (
    <SessionContext.Provider
      value={{
        state,
        catalog,
        catalogStatus,
        retryCatalog,
        dispatch,
        elapsedMs,
        toManifest,
        sessionId,
        inviteUrl,
        participantClientId,
        participantAccessToken,
        participantRole,
        sessionStatus,
        endedAt,
        pendingEventCount: pendingCount,
        syncError,
        rejectedEventCount: rejectedCount,
        retryPendingEvents,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within SessionProvider');
  return ctx;
}
