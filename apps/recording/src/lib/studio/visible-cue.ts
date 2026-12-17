import type { EditCue } from '@/types';

// Live history includes the call during pauses. Clip to the current take so
// an earlier cue never slides into that unrecorded space on resume.
export function visibleCue(cue: Pick<EditCue, 'start_ms' | 'end_ms'>, runStart: number, now: number, seconds: number) {
  const windowMs = seconds * 1000;
  const start = Math.max(cue.start_ms, runStart, now - windowMs);
  const end = Math.min(cue.end_ms ?? now, now);
  if (end < start || (end === runStart && cue.start_ms < runStart && cue.end_ms !== null)) return null;
  return { right: (now - end) / windowMs * 100 + '%', width: (end - start) / windowMs * 100 + '%' };
}
