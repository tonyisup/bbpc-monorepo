import { expect, it } from 'vitest';
import { visibleCue } from './visible-cue';

it('places active and completed cues in the visible part of the take', () => {
  const cue = { start_ms: 5000, end_ms: null };
  expect(visibleCue(cue, 0, 10000, 10)).toEqual({ right: '0%', width: '50%' });
  expect(visibleCue({ ...cue, end_ms: 8000 }, 0, 10000, 10)).toEqual({ right: '20%', width: '30%' });
  expect(visibleCue(cue, 0, 20000, 10)?.width).toBe('100%');
  expect(visibleCue(cue, 9000, 10000, 10)?.width).toBe('10%');
  expect(visibleCue({ ...cue, end_ms: 9000 }, 9000, 10000, 10)).toBeNull();
  expect(visibleCue({ ...cue, end_ms: 6000 }, 0, 20000, 10)).toBeNull();
});
