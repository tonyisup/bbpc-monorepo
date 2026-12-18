# BBPC Recording

Browser-based podcast recording for one host plus invited guests. Session state and metadata are stored in Convex; audio blobs stay in Azure storage.

Host desktop setup and rollout are in [BBPC Studio](../studio/README.md). Guests still join through an invite link. **Join Lobby** connects audio and opts the guest into automatic capture on live host starts and resumes for this session. **Join Audio** alone keeps the manual **Join Recording** flow.

## Development

```bash
pnpm install --frozen-lockfile
pnpm run dev:recording
```

Run these commands from the monorepo root.

Open `http://localhost:3000`.

Useful commands:

```bash
pnpm --filter bbpc-recording run lint
pnpm --filter bbpc-recording test
pnpm --filter bbpc-recording run build
```

Copy `apps/recording/.env.example` to `apps/recording/.env.local`. Point `NEXT_PUBLIC_CONVEX_URL` at the
shared `bbpc-convex` deployment, and configure the same Clerk application used
by the primary BBPC applications. Clerk must have a JWT template named
`convex` with audience `convex`.

Creating a session requires a linked BBPC Host or Administrator identity.
Invited guests do not need a Clerk account. The invite link works until the
session ends and can be shared with every guest. Opening it shows a Join page;
pressing Join exchanges the invite capability for a session-scoped participant
capability stored in an HTTP-only cookie. Nothing joins on a plain visit, so
link previews and crawlers cannot use up the session's 12 places, and a browser
that already joined goes straight to the session. Invite and participant
capabilities are never stored in plaintext by Convex.

The old standalone `SESSION_ADMIN_SECRET` maintenance boundary is retired.
Sounder/template administration and ended-session retention use the shared
Convex Administrator mutations and the global cutover write gate. Linked
administrators can run those bounded operations from `/admin`.

After deploying this consumer, set `NEXT_PUBLIC_BBPC_RECORDING_URL` in
`bbpc-admin` to its public HTTP(S) root URL. In Convex mode the admin `/record`
route and administrator sidebar then hand off to this app. If the variable is
absent, the admin route remains fail-closed behind its unavailable-page flow.

This app contains no deployable Convex function directory. All recording schema
and server functions live under `packages/convex-backend/convex/recording` in this
monorepo. The legacy standalone deployment is retained only through its approved
private backup archive and must not receive new deployments or imports.

## Capture and Upload

Each participant records their own microphone and sounders in the browser. Every second of audio is written to the browser's IndexedDB as it is captured, so a crash, reload or closed tab does not lose the take: the next time the session opens in that browser, it offers the recording to upload, download or discard. A take stays on the device until it has uploaded.

Uploads go to Azure Blob Storage in 3 MiB blocks through `/api/recordings/blocks`, then `/api/recordings/commit` joins them and records the upload. Every request stays under Vercel's 4.5 MB body limit, and a retry resumes from the blocks already staged. If the browser cannot store the take (for example, IndexedDB is unavailable), the header says so and the take exists only in that tab until it uploads.

## Clock Alignment

Participants' device clocks can differ by seconds, and every timeline timestamp is compared across devices. Each browser estimates its offset from the server clock (`/api/time`, keeping the fastest of several round trips) when a session opens, every 10 minutes, and when the tab becomes visible again, and stamps takes, joins, leaves, disconnects, sounders and event order with server-referenced time. The same clock drives call presence and signaling windows, so a skewed device no longer drops signals or reports false disconnects. A take is stamped when capture actually begins, after microphone startup. Start Recording and Join Recording wait for a successful clock sync (one from the last 10 minutes, or a fresh one); if the server cannot be reached they refuse with an error rather than record a take that would sit on the timeline by the device clock's error.

The offset is only as accurate as half the fastest round trip, typically tens of milliseconds. Drift between a device's audio clock and real time over a long take is not measured or corrected; the real-device rehearsal should listen for it at the end of a long recording.

## Studio rollout and rollback

Deploy the shared Convex changes through the approved backend process before releasing the recording client. The event log retains its previous payload format. Convex writes cue assignments and levels to `recordingEventAudio` in the same transaction and joins them when reading history. An older reader can still open those sessions, but it cannot see the audio settings.

Roll back the recording client first. Keep the owner check and the audio metadata reader and cleanup code in place on the backend. A full rollback to the previous backend would also restore guest access to the recording list. Preserve the metadata table when rolling forward.

## Audio Privacy and Retention

Recordings are private. The recordings container is created without public access, and the app gives only the session owner read-only links that expire after 24 hours (`RECORDING_URL_TTL_HOURS`, at most 7 days). A merge bundle's links expire with them; download a new bundle if the merge CLI reports an expired link. Signing needs the account key in `AZURE_STORAGE_ACCOUNT_CONNECTION_STRING`.

Check the existing recordings container's anonymous access setting before rollout. It must be private. Creating the container leaves an existing policy unchanged. Previously issued signed URLs continue to work until expiry. An operator can disable anonymous reads with the following command.

```bash
az storage container set-permission --name recordings --public-access off --connection-string "$AZURE_STORAGE_ACCOUNT_CONNECTION_STRING"
```

Deleting a recording session, by retention cleanup or explicitly, queues its audio for deletion. Large sessions finish deleting in background transactions, so the admin page's cleanup keeps deleting queued audio from storage until none has arrived for two seconds (at most 15 seconds), and keeps anything it could not delete queued for the next run.

## Merge Bundle Workflow

Only the host can download a session bundle. In Studio 0.2, use **Download & merge** after uploads finish to save a lossless FLAC and its sources. To run the CLI instead, choose **Save bundle only** under the arrow or use **Download Merge Bundle** in the browser. The bundle includes the manifest, Audacity labels, uploaded recording URLs, participant join/leave intervals, and sounder asset URLs.

To merge locally:

```bash
pnpm --filter bbpc-recording run merge-session -- --bundle ./EP-merge-bundle.json --out ./merged/EP
```

The default output is `<episode>-merged.flac`, a lossless 48 kHz, 16-bit stereo file for editing in Audacity. Use `--format=wav` or `--format=mp3` for other formats.

```bash
pnpm --filter bbpc-recording run merge-session -- --help
pnpm --filter bbpc-recording run merge-session -- --bundle ./EP-merge-bundle.json --format=mp3
pnpm --filter bbpc-recording run merge-session -- --bundle ./EP-merge-bundle.json --sounders=reconstruct
pnpm --filter bbpc-recording run merge-session -- --bundle ./EP-merge-bundle.json --dry-run
```

Option values may follow `=` or a space.

A session has one timeline. Stopping pauses it and starting again resumes it: paused time is not part of the timeline, the timer and every label keep counting from where the pause began, and a `⏸ Paused` label marks each resume point. The merge places each upload on that timeline and trims it at its run's stop, so repeated Start/Stop runs play back to back. The bundle warns when a participant who recorded in a run has no upload for that run, or when a segment or edit cue was never ended.

Recorded sounders include live level changes. Catalog reconstruction uses the level at trigger time, defaulting to 100% for older cues. The merge sums every track at its recorded level, so a voice stays at the same loudness across runs, late joins and sounders; a limiter catches overlapping peaks.

Sounder modes:

- `auto` uses uploaded sounder tracks when available. Without them, it reconstructs all cues from the catalog. In either case, if the ending tab closed before publishing an outro, the merge recovers that cue at the saved segment end.
- `recorded`: use uploaded sounder tracks only.
- `reconstruct`: download sounder assets and place them using manifest timestamps.
- `both`: include uploaded sounder tracks and reconstructed sounders.
- `none`: mix participant mic tracks only.

Sounder tracks recorded before December 15, 2026 left out the silence before and between sounders, so `auto` and `recorded` play those sounders too early. Merge those sessions with `--sounders=reconstruct`.

The merge script requires `ffmpeg` on your PATH. Sounder asset URLs point at the app's `/api/sounders/play` route, so keep the app running when using `--sounders=reconstruct` unless those URLs are replaced with direct blob URLs.

## TURN Server

The app is the call: participants talk over a peer-to-peer WebRTC audio mesh, and recording always captures the call's microphone. There is no mode for recording alongside a separate call service.

The mesh room uses WebRTC audio only. V1 targets Chrome on Windows 10 and Chrome on iOS; Chrome on iOS uses the iOS WebKit runtime, so autoplay and mic permission must be verified on a real iPhone before relying on it for a live show.

The app expects a coturn-compatible TURN server using short-lived REST credentials:

```bash
STUN_URLS=stun:turn.example.com:3478
TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp
TURN_STATIC_AUTH_SECRET=replace-me
TURN_TTL_SECONDS=3600
```

`TURN_STATIC_AUTH_SECRET` is used only by `/api/sessions/[sessionId]/rtc/ice`; browsers receive temporary usernames and HMAC credentials, never the static secret. See [docs/turn-server.md](docs/turn-server.md) for local setup and production firewall rules.
