import { createRequire } from 'node:module';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createInitialState, sessionStateToManifest } from '@/lib/session-state';
import { ExportBar } from './ExportBar';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: class {},
}));
afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

const session = sessionStateToManifest(createInitialState('EP', 'test', 'Host'), 'sess_test');
const run = { started_at_epoch_ms: 1000, stopped_at_epoch_ms: 2500, timeline_start_ms: 0 };

it('offers native merge only for a finished take and passes fresh uploads with placement and warnings', async () => {
  invoke.mockResolvedValueOnce(true).mockResolvedValueOnce('BBPC-test');
  const recordings = [{ clientId: 'host', hostName: 'Host', trackType: 'mic', startedAt: 1200 }];
  const fetch = vi.fn(async () => Response.json({ recordings }));
  vi.stubGlobal('fetch', fetch);
  let root: ReturnType<typeof create>;
  const render = (stopped: number | null) => createElement(ExportBar, {
    studio: true, manifest: { ...session, recording_runs: [{ ...run, stopped_at_epoch_ms: stopped }] },
  });
  await act(async () => { root = create(render(null)); });
  const primary = () => root.root.findByProps({ className: 'studio-merge' }).findAllByType('button')[0];
  expect(primary().props.disabled).toBe(true);
  await act(async () => { root.update(render(2500)); });
  expect(primary().props.disabled).toBe(false);
  await act(async () => primary().props.onClick());
  expect(fetch).toHaveBeenCalledWith('/api/sessions/sess_test/recordings', { cache: 'no-store' });
  expect(invoke.mock.calls[1][0]).toBe('merge_session');
  const bundle = JSON.parse(invoke.mock.calls[1][1].json);
  expect(bundle.recordings[0]).toMatchObject({ timeline_offset_ms: 200, timeline_max_duration_ms: 1300 });
  expect(bundle.merge_notes.join(' ')).toContain('no sounder upload yet for Host');
  expect(JSON.stringify(root.toJSON())).toContain('BBPC-test/merged.flac');
  await act(async () => root.unmount());
});

it('includes catalog assets for missing outros even when a sounder track exists', async () => {
  invoke.mockResolvedValueOnce(true).mockResolvedValueOnce('BBPC-test');
  vi.stubGlobal('window', { location: { origin: 'https://studio.test' } });
  const recordings = ['mic', 'sounders'].map(trackType => ({
    clientId: 'host', hostName: 'Host', trackType, startedAt: 1200,
  }));
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ recordings }))
    .mockResolvedValueOnce(Response.json({ sounders: [{ id: 'bell', url: '/api/sounders/play?path=bell' }] })));
  const manifest = {
    ...session, recording_runs: [run],
    sounders_used: [{ id: 'bell', name: 'Bell', played_at_ms: 800, played_by: 'Segment', reconstruct_only: true }],
  };
  let root: ReturnType<typeof create>;
  await act(async () => { root = create(createElement(ExportBar, { studio: true, manifest })); });
  await act(async () => root.root.findByProps({ className: 'studio-merge' }).findAllByType('button')[0].props.onClick());
  const bundle = JSON.parse(invoke.mock.calls[1][1].json);
  expect(bundle.sounder_assets).toMatchObject([{ id: 'bell', downloadUrl: 'https://studio.test/api/sounders/play?path=bell' }]);
  await act(async () => root.unmount());
});

it('preserves bundle export on older native builds', async () => {
  invoke.mockRejectedValueOnce(new Error('unsupported'));
  let root: ReturnType<typeof create>;
  await act(async () => { root = create(createElement(ExportBar, { studio: true, manifest: session })); });
  expect(JSON.stringify(root.toJSON())).toContain('Download Merge Bundle');
  await act(async () => root.unmount());
});
