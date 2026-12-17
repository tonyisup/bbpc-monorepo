'use client';

import { useEffect, useState } from 'react';
import { useAudio, type ActiveSounder } from '../AudioProvider';

function Playing({ item }: { item: ActiveSounder }) {
  const { audio, sounder, remote } = item;
  const [time, setTime] = useState({ elapsed: 0, duration: sounder.duration / 1000 });
  useEffect(() => {
    const update = () => setTime({
      elapsed: audio.currentTime,
      duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : sounder.duration / 1000,
    });
    update();
    audio.addEventListener('durationchange', update);
    audio.addEventListener('timeupdate', update);
    return () => {
      audio.removeEventListener('durationchange', update);
      audio.removeEventListener('timeupdate', update);
    };
  }, [audio, sounder]);
  const left = Math.max(0, time.duration - time.elapsed);
  return <li>
    <strong title={sounder.name}>{sounder.name}</strong>
    <small>{remote ? 'Guest' : 'You'}</small>
    <progress aria-label={sounder.name} value={time.elapsed} max={time.duration || 1} />
    <output aria-live="off">{time.duration ? left.toFixed(1) + 's left' : 'Loading…'}</output>
    <button onClick={item.stop} aria-label={'Stop ' + sounder.name}>Stop</button>
  </li>;
}

export function ActiveSounders() {
  const { active } = useAudio();
  return active.length ? <ul className="studio-playing" aria-label="Playing sounders">
    {active.map(item => <Playing key={item.playbackId} item={item} />)}
  </ul> : null;
}
