import { expect, it } from 'vitest';
import { guestRecording } from './guest-recording';

it('ignores a lingering REC heartbeat until this guest joins the resumed take', () => {
  const guest = { clientId: 'a', recording: true, connectionState: 'connected' } as const;
  const first = { client_id: 'a', joined_at_epoch_ms: 101, left_at_epoch_ms: null };
  const resumed = { ...first, joined_at_epoch_ms: 200 };
  expect(guestRecording(guest, 100, [first])).toBe(true);
  expect(guestRecording(guest, 200, [first, { ...resumed, client_id: 'b' }])).toBe(false);
  expect(guestRecording(guest, 200, [resumed])).toBe(true);
  expect(guestRecording(guest, 200, [{ ...resumed, left_at_epoch_ms: 201 }])).toBe(false);
  expect(guestRecording({ ...guest, recording: false }, 200, [resumed])).toBe(false);
  expect(guestRecording({ ...guest, connectionState: 'stale' }, 200, [resumed])).toBe(false);
});
