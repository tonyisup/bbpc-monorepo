'use client';

import { useEffect, useRef } from 'react';
import { HISTORY_BUCKET_MS, StudioMonitor } from '@/lib/studio/monitor';

interface LaneProps {
  id: string;
  name: string;
  status: string;
  color: string;
  warning?: boolean;
  quiet?: boolean;
  monitor: StudioMonitor | null;
  stream: MediaStream | null;
  seconds: number;
  children?: React.ReactNode;
}

function db(value: number) {
  return value > 0.001 ? Math.round(20 * Math.log10(value)) + ' dB' : '−∞ dB';
}

export function TrackLane({ id, name, status, color, warning, quiet, monitor, stream, seconds, children }: LaneProps) {
  const wave = useRef<HTMLCanvasElement>(null);
  const peak = useRef<HTMLOutputElement>(null);
  const rms = useRef<HTMLDivElement>(null);
  const alert = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!monitor) return;
    monitor.setStream(id, stream);
    return () => monitor.setStream(id, null);
  }, [monitor, id, stream]);

  useEffect(() => {
    const canvas = wave.current;
    const pen = canvas?.getContext('2d');
    if (!canvas || !pen || !peak.current || !alert.current || !rms.current) return;
    const output = peak.current;
    const badge = alert.current;
    const bar = rms.current;
    const resize = () => {
      canvas.width = Math.round(canvas.clientWidth * devicePixelRatio);
      canvas.height = Math.round(canvas.clientHeight * devicePixelRatio);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    let frame = 0;
    let last = -Infinity;
    let shownPeak = 0;
    const render = (now: number) => {
      if (stream && monitor) frame = requestAnimationFrame(render);
      if (now - last < 30) return;
      last = now;
      const reading = stream && monitor?.read(id, now);
      const { width, height } = canvas;
      pen.clearRect(0, 0, width, height);
      const step = width * HISTORY_BUCKET_MS / (seconds * 1000);
      const middle = height / 2;
      if (reading) {
        // A square-root display scale makes conversational levels legible.
        // The numeric peak and RMS bar remain calibrated in dBFS.
        for (const point of reading.history) {
          const x = width * (1 - (now - point.at) / (seconds * 1000));
          if (x < -step) continue;
          const top = Math.sqrt(Math.max(0, point.max));
          const bottom = Math.sqrt(Math.max(0, -point.min));
          pen.fillStyle = point.max >= .99 || point.min <= -.99 ? '#ff705e' : color;
          pen.fillRect(x, middle - top * middle, Math.max(1, step - devicePixelRatio * .55),
            Math.max(devicePixelRatio, (top + bottom) * middle));
        }
      }
      shownPeak = Math.max(reading?.peak ?? 0, shownPeak * .87);
      const value = reading ? db(shownPeak) : '— dB';
      if (output.value !== value) output.value = value;
      const level = Math.max(0, 1 + 20 * Math.log10(reading?.rms || .001) / 60);
      bar.style.transform = 'scaleX(' + level + ')';
      bar.title = 'RMS ' + (reading ? db(reading.rms) : 'unavailable');
      const message = !reading && stream ? 'No meter' : reading?.clipping ? 'Clip'
        : reading?.silent && !quiet ? 'Silent' : '';
      if (badge.textContent !== message) badge.textContent = message;
    };
    render(performance.now());
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [color, id, seconds, quiet, monitor, stream]);

  return <article className="studio-lane" style={{ '--track': color } as React.CSSProperties}>
    <div className="studio-strip">
      <div><strong title={name}>{name}</strong><output aria-label="Peak dBFS" ref={peak}>— dB</output></div>
      <div><small data-warning={warning}>{status}</small><span ref={alert} title="Silent means five seconds below the meter threshold. Solo only affects guest playback." /></div>
      <div className="studio-meter"><div ref={rms} /></div>
      {children}
    </div>
    <div className="studio-wave">
      <canvas aria-label={name + ' live waveform'} ref={wave} />
    </div>
  </article>;
}
