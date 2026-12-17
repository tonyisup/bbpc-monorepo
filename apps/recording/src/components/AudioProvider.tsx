'use client';

import { createContext, useContext, useCallback, useEffect, useRef, useState } from 'react';
import type { Sounder } from '@/types';

export interface ActiveSounder {
  playbackId: number;
  sounder: Sounder;
  audio: HTMLAudioElement;
  remote: boolean;
  stop: () => void;
}

interface AudioManager {
  play: (sounder: Sounder, options?: { record?: boolean; level?: number }) => void;
  active: ActiveSounder[];
  volume: number;
  getVolume: () => number;
  setVolume: (level: number) => void;
  resumeAudio: () => void;
  stopAll: () => void;
  setSounderMonitor: (dest: MediaStreamAudioDestinationNode | null) => void;
  setSounderDestination: (dest: MediaStreamAudioDestinationNode | null) => void;
}

const AudioContext = createContext<AudioManager | null>(null);

function resume(context: BaseAudioContext | undefined) {
  if (context && context.state !== 'running' && context.state !== 'closed') {
    void (context as AudioContext).resume().catch(() => {});
  }
}

export function connectSounderToRecordingGraph(
  audio: HTMLMediaElement,
  destination: MediaStreamAudioDestinationNode,
  level: number,
) {
  const ctx = destination.context as AudioContext;
  resume(ctx);
  const gain = ctx.createGain();
  gain.gain.value = level;
  const source = ctx.createMediaElementSource(audio);
  source.connect(gain);
  gain.connect(ctx.destination);
  gain.connect(destination);
  return { gain, disconnect: () => { source.disconnect(); gain.disconnect(); } };
}

type Playback = ActiveSounder & { update: (volume: number) => void; context?: BaseAudioContext };

export function AudioProvider({ children }: { children: React.ReactNode }) {
  const playing = useRef(new Set<Playback>());
  const [active, setActive] = useState<ActiveSounder[]>([]);
  const sequence = useRef(0);
  const volumeRef = useRef(1);
  const getVolume = useCallback(() => volumeRef.current, []);
  const [volume, showVolume] = useState(1);
  const sounderDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const monitorRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const setSounderMonitor = useCallback((dest: MediaStreamAudioDestinationNode | null) => {
    monitorRef.current = dest;
  }, []);
  const setSounderDestination = useCallback((dest: MediaStreamAudioDestinationNode | null) => {
    sounderDestRef.current = dest;
  }, []);

  const setVolume = useCallback((value: number) => {
    const level = Math.max(0, Math.min(1, value));
    volumeRef.current = level;
    showVolume(level);
    for (const item of playing.current) item.update(level);
  }, []);

  const play = useCallback<AudioManager['play']>((sounder, options) => {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = sounder.url;
    const remote = options?.record === false;
    const sender = remote ? Math.max(0, Math.min(1, options.level ?? 1)) : 1;
    // Only the sender records a cue. Studio meters the recording separately.
    const recorder = !remote && sounderDestRef.current;
    const monitor = monitorRef.current;
    const destination = recorder || (monitor?.context.state === 'running' ? monitor : null);
    let graph: ReturnType<typeof connectSounderToRecordingGraph> | undefined;
    if (destination) {
      try {
        graph = connectSounderToRecordingGraph(audio, destination, volumeRef.current * sender);
      } catch { /* Keep ordinary playback available without Web Audio. */ }
    }
    if (!graph) audio.volume = volumeRef.current * sender;

    const finish = () => {
      if (!playing.current.delete(item)) return;
      audio.removeEventListener('ended', finish);
      audio.removeEventListener('error', finish);
      graph?.disconnect();
      setActive([...playing.current]);
    };
    const item: Playback = {
      playbackId: ++sequence.current,
      sounder,
      audio,
      remote,
      context: destination?.context,
      update(level) {
        if (graph) graph.gain.gain.setTargetAtTime(level * sender, graph.gain.context.currentTime, .01);
        else audio.volume = level * sender;
      },
      stop() {
        finish();
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      },
    };
    playing.current.add(item);
    setActive([...playing.current]);
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    void audio.play().catch(finish);
  }, []);

  const resumeAudio = useCallback(() => {
    const contexts = new Set([monitorRef.current?.context, sounderDestRef.current?.context]);
    for (const item of playing.current) contexts.add(item.context);
    contexts.forEach(resume);
    for (const item of playing.current) {
      if (item.audio.paused && !item.audio.ended) void item.audio.play().catch(item.stop);
    }
  }, []);

  const stopAll = useCallback(() => {
    for (const item of playing.current) item.stop();
  }, []);
  useEffect(() => stopAll, [stopAll]);

  return (
    <AudioContext.Provider value={{ play, active, volume, getVolume, setVolume, resumeAudio, stopAll, setSounderDestination, setSounderMonitor }}>
      {children}
    </AudioContext.Provider>
  );
}

export function useAudio(): AudioManager {
  const ctx = useContext(AudioContext);
  if (!ctx) throw new Error('useAudio must be used within AudioProvider');
  return ctx;
}
