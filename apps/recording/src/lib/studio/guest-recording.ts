import type { MeshAudioParticipant } from '@/hooks/useMeshAudioRoom';
import type { RecordingParticipantInterval } from '@/types';

// The recording heartbeat can outlive a take. Require a join for this run
// before showing REC or copying any guest audio.
export function guestRecording(
  guest: Pick<MeshAudioParticipant, 'clientId' | 'recording' | 'connectionState'>,
  start: number | null,
  participants: readonly Pick<RecordingParticipantInterval, 'client_id' | 'joined_at_epoch_ms' | 'left_at_epoch_ms'>[],
) {
  return start !== null && guest.connectionState === 'connected' && guest.recording &&
    participants.some(p => p.client_id === guest.clientId && p.left_at_epoch_ms === null &&
      p.joined_at_epoch_ms >= start);
}
