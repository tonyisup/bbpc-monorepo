'use client';

import { useEffect, useState } from 'react';
import type { Manifest, RecordingUploadMetadata, SounderAsset } from '@/types';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { buildSessionMergeBundle, downloadSessionMergeBundle } from '@/lib/export-labels';

interface ExportBarProps {
  manifest: Manifest;
  studio?: boolean;
}

export function ExportBar({ manifest, studio }: ExportBarProps) {
  const [bundleStatus, setBundleStatus] = useState<'idle' | 'preparing' | 'ok' | 'error'>('idle');

  const [canMerge, setCanMerge] = useState(false);
  const [message, setMessage] = useState('');
  const busy = bundleStatus === 'preparing';
  const running = manifest.recording_runs?.at(-1)?.stopped_at_epoch_ms === null;
  useEffect(() => {
    // Older Studio builds still support the original bundle download.
    if (studio && isTauri()) void invoke<boolean>('studio_merge_available').then(setCanMerge).catch(() => {});
  }, [studio]);

  const buildSounderAssets = async (): Promise<SounderAsset[]> => {
    const usedIds = new Set(manifest.sounders_used.map(sounder => sounder.id));
    if (usedIds.size === 0) return [];

    const res = await fetch('/api/sounders/list');
    if (!res.ok) throw new Error(`Sounders fetch failed: ${res.status}`);
    const body = await res.json() as { sounders?: Array<Omit<SounderAsset, 'downloadUrl'>> };
    const origin = window.location.origin;

    return (body.sounders ?? [])
      .filter(sounder => usedIds.has(sounder.id))
      .map(sounder => ({
        ...sounder,
        downloadUrl: new URL(sounder.url, origin).toString(),
      }));
  };

  const exportSession = async (merge: boolean) => {
    if (busy || (merge && (!canMerge || running))) return;
    setBundleStatus('preparing');
    setMessage(merge ? 'Checking uploads…' : '');
    try {
      if (!manifest.session_id) throw new Error('No session selected');
      const res = await fetch(`/api/sessions/${manifest.session_id}/recordings`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`Recordings fetch failed: ${res.status}`);
      const body = await res.json() as { recordings?: RecordingUploadMetadata[] };
      const recordings = body.recordings ?? [];
      // The native mixer uses recorded sounders first. A catalog outage
      // must not block merging when all sounder audio is already present.
      const bundle = buildSessionMergeBundle(manifest, recordings, []);
      const recorded = bundle.recordings.some(r => r.trackType === 'sounders' && r.timeline_offset_ms !== null);
      if (!merge || !recorded || manifest.sounders_used.some(cue => cue.reconstruct_only)) {
        bundle.sounder_assets = await buildSounderAssets();
      }
      if (merge) {
        // Each participant uploads mic and sounders independently. A host
        // pausing and merging immediately can catch only the first upload.
        const placed = bundle.recordings.filter(r => r.timeline_offset_ms !== null);
        for (const track of placed) {
          if (track.trackType !== 'mic' || !track.clientId) continue;
          if (!placed.some(r => r.trackType === 'sounders' && r.clientId === track.clientId && r.startedAt === track.startedAt)) {
            bundle.merge_notes.push(`Warning: no sounder upload yet for ${track.hostName} in this take.`);
          }
        }
        const progress = new Channel<string>();
        progress.onmessage = setMessage;
        setMessage('Confirm merge in Studio…');
        const folder = await invoke<string>('merge_session', { json: JSON.stringify(bundle), progress });
        setMessage(`Saved to Downloads/BBPC Studio/${folder}/merged.flac`);
      } else if (isTauri()) {
        await invoke('save_bundle', { name: manifest.episode, json: JSON.stringify(bundle, null, 2) });
        setMessage('Saved bundle in Downloads/BBPC Studio');
      } else {
        downloadSessionMergeBundle(manifest, recordings, bundle.sounder_assets);
      }
      setBundleStatus('ok');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
      setBundleStatus('error');
    }
  };

  return (
    <div className="studio-export flex gap-3 p-4 border-t border-[var(--card-border)] bg-[var(--card-bg)]">
      {canMerge ? <>
        {message && <div className="studio-merge-message" role={bundleStatus === 'error' ? 'alert' : 'status'}>
          {message}
          {!busy && <button aria-label="Dismiss" onClick={() => setMessage('')}>×</button>}
        </div>}
        <div className="studio-merge">
          <button disabled={busy || running || !manifest.recording_runs?.length}
            title={running ? 'Pause and wait for uploads before merging' : 'Save the source tracks, Audacity labels and merged FLAC'}
            onClick={() => void exportSession(true)}>
            {busy ? 'Working…' : 'Download & merge'}
          </button>
          <details>
            <summary aria-label="More export options" title="More export options">▾</summary>
            <button disabled={busy} onClick={event => {
              event.currentTarget.closest('details')?.removeAttribute('open');
              void exportSession(false);
            }}>Save bundle only</button>
          </details>
        </div>
      </> : (
        <button
          onClick={() => void exportSession(false)}
          disabled={busy}
          className={`px-4 py-2 text-sm font-medium rounded-lg border transition-colors ${
            bundleStatus === 'ok'
              ? 'border-[var(--success)] text-[var(--success)]'
              : bundleStatus === 'error'
              ? 'border-[var(--danger)] text-[var(--danger)]'
              : 'border-[var(--accent)] bg-[var(--accent)] text-white hover:opacity-90 disabled:opacity-50'
          }`}
        >
          {bundleStatus === 'preparing' ? 'Preparing Bundle...'
            : bundleStatus === 'ok' ? 'Bundle Downloaded'
            : bundleStatus === 'error' ? 'Bundle Failed'
            : 'Download Merge Bundle'}
        </button>
      )}
      <span className="ml-auto text-xs text-[var(--muted)] self-center">
        {manifest.episode} · {manifest.recording_participants.length} recording intervals · {manifest.audio_participants.length} audio intervals · {manifest.sounders_used.length} sounders · {manifest.notes.length} notes
      </span>
    </div>
  );
}
