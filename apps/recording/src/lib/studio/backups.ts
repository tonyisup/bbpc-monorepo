import { invoke } from '@tauri-apps/api/core';
import { recordingExtension } from '../recordings/upload';

type Chunk = { key: string; seq: number; ext: string; data: string };
type WriteChunk = (chunk: Chunk) => Promise<void>;

// Files are independent per connection. Never stop the borrowed call tracks or
// let a disk failure or a slow IPC queue interfere with the primary recording.
export function backUpGuest(
  stream: MediaStream,
  name: string,
  onFailure: () => void,
  onClosed: () => void,
  write: WriteChunk = chunk => invoke('backup_chunk', chunk),
) {
  const recorder = new MediaRecorder(stream);
  const key = name.slice(0, 24) + '-' + crypto.randomUUID();
  let pending = Promise.resolve();
  let seq = 0;
  let queuedBytes = 0;
  let failed = false;
  let stopping = false;
  let ext: string | null = null;

  function stop() {
    stopping = true;
    if (recorder.state !== 'inactive') recorder.stop();
  }
  function fail() {
    if (!failed) onFailure();
    failed = true;
    stop();
  }
  recorder.onerror = fail;
  recorder.ondataavailable = ({ data }) => {
    if (failed || !data.size) return;
    ext ??= recordingExtension(data.type || recorder.mimeType);
    queuedBytes += data.size;
    if (!ext || queuedBytes > 8 * 1024 * 1024) return fail();
    pending = pending.then(async () => {
      // Suspended devices can deliver a large final blob. Split for bounded IPC.
      for (let offset = 0; !failed && offset < data.size; offset += 256 * 1024) {
        const bytes = new Uint8Array(await data.slice(offset, offset + 256 * 1024).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        await write({ key, ext: ext!, seq: seq++, data: btoa(binary) });
      }
      queuedBytes -= data.size;
    }).catch(fail);
  };
  recorder.onstop = () => {
    if (!stopping || !seq && !queuedBytes) fail();
    void pending.then(async () => {
      if (seq && ext) await write({ key, ext, seq, data: '' });
    }).catch(fail).finally(onClosed);
  };
  recorder.start(1000);
  return stop;
}
