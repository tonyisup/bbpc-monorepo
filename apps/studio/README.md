# BBPC Studio

BBPC Studio is the host desktop client for BBPC Recording. The application bundles a local microphone test. **Open studio** loads the BBPC recording service inside the native window. The host can sign in, create or reopen the last room, send the existing invite link, record and export without a separate browser tab. Guests keep their browser workflow.

## Running a session

1. Test the microphone, then open the studio and sign in with a linked BBPC Host or Administrator account. Use the microphone selector in the room to choose the recording input. The standalone check releases the mic and its device selection does not carry into the room.
2. Create a recording session, edit the episode and host names, join audio and copy the invite. Ask each guest to join audio. The monitor shows the audio arriving at this computer. Peak values and RMS bars use dBFS, and the waveform uses a square-root scale for legibility. Set the visible window to 10, 30 or 60 seconds. Solo and volume affect host playback only.
3. To keep extra guest copies, get everyone's agreement and turn on **Call backups** before the take. Confirm the native prompt. This is optional and off on launch.
4. Start recording. Guests must select **Join Recording** on every take. Check each row for REC. A moving waveform only proves that the call is carrying sound. REC reflects the reported recorder state and does not verify the final upload. Clip indicates a recent near-full-scale sample. Silent indicates five quiet seconds and can be normal.
5. Press **M** or **Mark** to add an edit marker. Markers are timestamped notes in the session and the Audacity labels. Sounders, favorites, notes, segments and edit cues are available in the right panel. The sounder lane meters the host's recorded sounders during a take.
6. **Pause & upload** ends the take. The episode clock freezes while the call monitor keeps moving. Resume starts the next take on the same episode timeline. Wait for all guests to finish uploading before ending the session. Download the merge bundle and use the existing [merge workflow](../recording/README.md#merge-bundle-workflow).

## Storage and failure modes

- The original microphone and sounder recordings use the existing device recovery and upload paths. Reopen the last studio session on the same device to recover an interrupted take. The desktop webview has separate cookies and storage from Chrome.
- Native exports and optional call copies go to the system Downloads folder under **BBPC Studio**. Treat them as private. Local files remain until you delete them. The bundle contains temporary access links.
- A backup starts only after the guest joins the current take and reports recording over a connected call. It can start later than the local master. Each reconnection or new take creates a separate file. A dropout, stalled disk, interrupted container or failed recorder can leave a gap or an incomplete backup. The merge does not automatically substitute these files.
- The app uses the existing Clerk, Convex, WebRTC, TURN and Azure services. Rust restricts native commands to the selected recording origin and checks the current session URL. Web content cannot supply a filesystem path. No backend deployment or new secrets are needed.

## Development

Use Node 22+, the pinned pnpm version and stable Rust. On Windows install the C++ build tools and WebView2 runtime. On macOS install Xcode command line tools. Run workspace commands from the repository root. Configure the recording service as described in [BBPC Recording](../recording/README.md#development).

```sh
pnpm install --frozen-lockfile
pnpm run build:contracts
pnpm run dev:recording
```

In a second terminal, select the local recording service for the debug app.

```sh
BBPC_STUDIO_LOCAL=1 pnpm --filter @bbpc/studio run dev
```

In PowerShell set `$env:BBPC_STUDIO_LOCAL = '1'` before the pnpm command. The local service must be on http://localhost:3000. For a browser-only layout check, an owner can append `?studio=1` to a session URL. This does not grant access or enable native commands.

## Release and checks

Release builds always open https://record.badboyspodcast.com. **The recording web application from the same revision must be deployed for the desktop mixer to appear.** With an older service, the client displays that service's existing dashboard. The standalone microphone check is available offline.

```sh
pnpm --filter @bbpc/studio run check
pnpm --filter bbpc-recording run typecheck
pnpm --filter bbpc-recording run lint
pnpm --filter bbpc-recording test
pnpm --filter bbpc-recording run build
```

On Windows use `pnpm --filter @bbpc/studio run build --bundles nsis`. On macOS use `pnpm --filter @bbpc/studio run build --bundles app`. Packaged output is under `src-tauri/target/release/bundle`. For a portable Windows x64 build extract the entire ZIP and keep both DLLs next to the executable.

For a brief production smoke test, use the packaged client and consenting testers. Before using Studio for a show, run the full [recording rehearsal](../../docs/recording-rehearsal.md) on staging. For this rehearsal substitute the debug desktop host for Chrome, configure the local recording service for staging, and give guests a reachable staging invite URL for that same backend. Check sign-in, microphone permission, playback, reconnects during solo, backup files, close protection, pause and resume, recovery, and the final merged audio. Also check a guest who joins audio but never joins recording. Their row should show a warning and no backup should be written.
