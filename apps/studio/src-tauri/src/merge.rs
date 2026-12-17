// Download into a fresh private workspace. Never pass remote URLs, user
// supplied paths or executable arguments from the webview to FFmpeg.
use super::{label, origin};
use reqwest::{blocking::Client, redirect::Policy};
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Url;

#[derive(Deserialize)]
pub struct Bundle {
    pub session_id: String,
    episode: String,
    labels: Labels,
    recordings: Vec<Track>,
    sounder_assets: Vec<Asset>,
    manifest: Manifest,
    merge_notes: Vec<String>,
}

#[derive(Deserialize)]
struct Labels {
    text: String,
}
#[derive(Deserialize)]
struct Manifest {
    sounders_used: Vec<Trigger>,
}
#[derive(Deserialize)]
struct Trigger {
    id: String,
    played_at_ms: u64,
    level: Option<f64>,
    #[serde(default)]
    reconstruct_only: bool,
}
#[derive(Deserialize)]
struct Asset {
    id: String,
    #[serde(rename = "downloadUrl")]
    url: String,
}
#[derive(Deserialize)]
struct Track {
    #[serde(rename = "hostName")]
    name: String,
    #[serde(rename = "trackType")]
    kind: String,
    url: String,
    size: u64,
    timeline_offset_ms: Option<u64>,
    timeline_max_duration_ms: Option<u64>,
}

pub struct Input {
    url: Url,
    file: String,
    delay: u64,
    trim: Option<u64>,
    level: Option<f64>,
    size: Option<u64>,
}

fn recording_url(raw: &str, session: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "Invalid recording URL")?;
    let account = url
        .host_str()
        .and_then(|h| h.strip_suffix(".blob.core.windows.net"));
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !account.is_some_and(|a| !a.is_empty() && a.bytes().all(|b| b.is_ascii_alphanumeric()))
        || url.path_segments().and_then(|mut s| s.nth(1)) != Some(session)
    {
        return Err("Unexpected recording location".into());
    }
    Ok(url)
}

impl Bundle {
    pub fn inputs(&self) -> Result<Vec<Input>, String> {
        let mut inputs = Vec::new();
        let mut sounders = false;
        let mut mic = false;
        for (i, track) in self.recordings.iter().enumerate() {
            let Some(delay) = track.timeline_offset_ms else {
                continue;
            };
            match track.kind.as_str() {
                "mic" => mic = true,
                "sounders" => sounders = true,
                _ => return Err("Unexpected track type".into()),
            }
            let url = recording_url(&track.url, &self.session_id)?;
            let ext = url.path().rsplit('.').next().unwrap_or("");
            if !matches!(ext, "webm" | "ogg" | "m4a") || track.size == 0 || track.size > 1 << 30 {
                return Err("Invalid audio upload".into());
            }
            let file = format!("{i:03}-{}-{}.{ext}", label(&track.name), track.kind);
            inputs.push(Input {
                url,
                file,
                delay,
                trim: track.timeline_max_duration_ms,
                level: None,
                size: Some(track.size),
            });
        }
        if !mic {
            return Err("No microphone uploads yet. Wait for uploads, then retry.".into());
        }
        // With recorded audio, recover only missing segment outros.
        for (i, cue) in self.manifest.sounders_used.iter().enumerate() {
            if sounders && !cue.reconstruct_only {
                continue;
            }
            if cue.level.is_some_and(|level| !(0.0..=1.0).contains(&level)) {
                return Err("Invalid sounder level".into());
            }
            let asset = self
                .sounder_assets
                .iter()
                .find(|a| a.id == cue.id)
                .ok_or("A sounder is missing. Check the catalog before merging.")?;
            let url = Url::parse(&asset.url).map_err(|_| "Invalid sounder URL")?;
            if url.origin().ascii_serialization() != origin() || url.path() != "/api/sounders/play"
            {
                return Err("Unexpected sounder location".into());
            }
            inputs.push(Input {
                url,
                file: format!("sounder-{i:03}.audio"),
                delay: cue.played_at_ms,
                trim: None,
                level: cue.level,
                size: None,
            });
        }
        const DAY: u64 = 86_400_000;
        if inputs.len() > 128
            || inputs
                .iter()
                .any(|t| t.delay > DAY || t.trim.unwrap_or(0) > DAY)
        {
            return Err(
                "This session exceeds desktop merge limits. Use the bundle with the merge CLI."
                    .into(),
            );
        }
        Ok(inputs)
    }

    pub fn prompt(&self, count: usize) -> String {
        let mut warnings: Vec<_> = self
            .merge_notes
            .iter()
            .filter(|s| s.starts_with("Warning:"))
            .cloned()
            .collect();
        if self
            .recordings
            .iter()
            .any(|t| t.timeline_offset_ms.is_none())
        {
            warnings.push(
                "Some uploads fall outside the recording timeline and will be skipped.".into(),
            );
        }
        let mut message = format!("Download {count} audio files and merge to FLAC in Downloads/BBPC Studio? The folder also contains private recording links and Audacity labels.");
        if !warnings.is_empty() {
            message.push_str("\n\nCheck the session before continuing.\n");
            for w in warnings.iter().take(4) {
                message.push_str(&w.chars().take(170).collect::<String>());
                message.push('\n');
            }
            if warnings.len() > 4 {
                message.push_str("Additional warnings in bundle.json.\n");
            }
            message.push_str("Merge available audio anyway?");
        }
        message
    }
}

fn ffmpeg() -> Result<PathBuf, String> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    std::env::split_paths(&path)
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
        .ok_or_else(|| {
            "Install FFmpeg and restart Studio to merge, or save the bundle only.".into()
        })
}

fn download(client: &Client, input: &Input, dir: &Path) -> Result<(), String> {
    let response = client
        .get(input.url.clone())
        .send()
        .map_err(|_| "Audio download failed. Check your connection and retry.")?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "Audio download failed ({}). Retry to refresh private links.",
            response.status()
        ));
    }
    let max = input.size.unwrap_or(1 << 30);
    let mut file =
        File::create_new(dir.join(&input.file)).map_err(|_| "Cannot create audio file")?;
    let bytes = io::copy(&mut response.take(max + 1), &mut file)
        .map_err(|_| "Download interrupted. Check disk space and retry.")?;
    if bytes == 0 || bytes > max || input.size.is_some_and(|n| n != bytes) {
        return Err("Incomplete audio download. Retry before merging.".into());
    }
    Ok(())
}

fn mix(binary: &Path, dir: &Path, inputs: &[Input]) -> Result<(), String> {
    let mut cmd = Command::new(binary);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.current_dir(dir)
        .stdin(Stdio::null())
        .args(["-nostdin", "-n", "-v", "error", "-xerror"]);
    let mut graph = String::new();
    let mut channels = String::new();
    // Keep the timeline trim, delay, unnormalised mix and limiter in sync with the merge CLI.
    for (i, input) in inputs.iter().enumerate() {
        cmd.args([
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,ogg,mp3,wav,aac,flac,asf",
            "-i",
            &input.file,
        ]);
        let trim = input
            .trim
            .map(|ms| format!("atrim=duration={ms}ms,"))
            .unwrap_or_default();
        let gain = input
            .level
            .map(|level| format!("volume={level},"))
            .unwrap_or_default();
        graph.push_str(&format!(
            "[{i}:a:0]{trim}{gain}adelay={}:all=1,aresample=48000,asetpts=PTS-STARTPTS[a{i}];",
            input.delay
        ));
        channels.push_str(&format!("[a{i}]"));
    }
    graph.push_str(&format!("{channels}amix=inputs={}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[out]",inputs.len()));
    let status = cmd
        .args([
            "-filter_complex",
            &graph,
            "-map",
            "[out]",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-codec:a",
            "flac",
            "-sample_fmt",
            "s16",
            "partial.flac",
        ])
        .status()
        .map_err(|_| "Could not start FFmpeg")?;
    if !status.success() {
        return Err("FFmpeg could not merge the audio. Source files were kept.".into());
    }
    fs::rename(dir.join("partial.flac"), dir.join("merged.flac"))
        .map_err(|_| "Cannot finalize merged.flac".into())
}

pub fn run(
    parent: &Path,
    bundle: Bundle,
    inputs: Vec<Input>,
    json: String,
    progress: impl Fn(String),
) -> Result<String, String> {
    let binary = ffmpeg()?;
    let client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|_| "Could not start downloader")?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let name = format!("BBPC-{}-{stamp}", label(&bundle.episode));
    let dir = parent.join(&name);
    fs::create_dir_all(parent)
        .and_then(|_| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new().mode(0o700).create(&dir)
            }
            #[cfg(not(unix))]
            fs::create_dir(&dir)
        })
        .and_then(|_| fs::write(dir.join("bundle.json"), json))
        .and_then(|_| fs::write(dir.join("labels.txt"), bundle.labels.text))
        .map_err(|_| "Could not save the merge folder in Downloads")?;
    for (i, input) in inputs.iter().enumerate() {
        progress(format!("Downloading {} of {}", i + 1, inputs.len()));
        download(&client, input, &dir)?;
    }
    progress("Merging audio…".into());
    mix(&binary, &dir, &inputs)?;
    #[cfg(target_os = "macos")]
    let _ = Command::new("/usr/bin/open").arg(&dir).spawn();
    #[cfg(windows)]
    let _ = Command::new("explorer.exe").arg(&dir).spawn();
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Bundle {
        serde_json::from_value(json!({
            "session_id": "sess_test", "episode":"test","labels":{"text":"marker"},
            "manifest":{"sounders_used":[{"id":"bell","played_at_ms":200}]},
            "merge_notes":["Warning: missing upload"],
            "sounder_assets":[{"id":"bell","downloadUrl":format!("{}/api/sounders/play?path=bell.mp3",origin())}],
            "recordings":[{"trackType":"mic","hostName":"../Test","size":100,
                "url":"https://test.blob.core.windows.net/recordings/sess_test/mic.webm?sig=fake",
                "timeline_offset_ms":100, "timeline_max_duration_ms":500}]
        })).unwrap()
    }

    #[test]
    fn only_local_filenames_and_trusted_sources() {
        let mut bundle = fixture();
        let plan = bundle.inputs().unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[1].delay, 200);
        assert!(!plan[0].file.contains('/'));
        assert!(bundle.prompt(2).contains("missing upload"));
        bundle.sounder_assets[0].url = "https://example.invalid/api/sounders/play".into();
        assert!(bundle.inputs().is_err());
        for url in [
            "file:///etc/passwd",
            "https://127.0.0.1/recordings/sess_test/a.webm",
            "https://test.blob.core.windows.net.evil.test/recordings/sess_test/a.webm",
            "https://test.blob.core.windows.net/recordings/other/a.webm",
        ] {
            assert!(recording_url(url, "sess_test").is_err());
        }
    }

    #[test]
    fn only_reconstructed_sounders_use_the_trigger_level() {
        let mut bundle = fixture();
        assert_eq!(bundle.inputs().unwrap()[1].level, None);
        bundle.manifest.sounders_used[0].level = Some(0.35);
        let inputs = bundle.inputs().unwrap();
        assert_eq!(inputs[0].level, None);
        assert_eq!(inputs[1].level, Some(0.35));
        bundle.manifest.sounders_used[0].level = Some(2.0);
        assert!(bundle.inputs().is_err());
    }

    #[test]
    fn recovers_only_the_missing_outro_alongside_recorded_sounders() {
        let mut bundle = fixture();
        let mut sounders = fixture().recordings.remove(0);
        sounders.kind = "sounders".into();
        bundle.recordings.push(sounders);
        bundle.manifest.sounders_used.push(Trigger {
            id: "bell".into(),
            played_at_ms: 900,
            level: Some(0.0),
            reconstruct_only: true,
        });
        let inputs = bundle.inputs().unwrap();
        assert_eq!(inputs.len(), 3);
        assert_eq!(inputs[2].delay, 900);
        assert_eq!(inputs[2].level, Some(0.0));
    }

    #[test]
    fn recorded_sounders_replace_reconstruction_and_unplaced_audio_is_skipped() {
        let mut bundle = fixture();
        let mut sounders = fixture().recordings.remove(0);
        sounders.kind = "sounders".into();
        bundle.recordings.push(sounders);
        bundle.sounder_assets.clear();
        assert!(bundle.inputs().unwrap()[1].file.ends_with("sounders.webm"));
        bundle.recordings[0].timeline_offset_ms = None;
        assert!(bundle.inputs().is_err());
    }

    #[test]
    fn refuses_truncated_downloads_and_preserves_valid_tracks() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("studio-download-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut con, _) = listener.accept().unwrap();
                let mut req = [0; 1024];
                let _ = con.read(&mut req).unwrap();
                con.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc",
                )
                .unwrap();
            }
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let mut input = fixture().inputs().unwrap().remove(0);
        input.url = url;
        input.size = Some(3);
        download(&client, &input, &dir).unwrap();
        assert_eq!(fs::read(dir.join(&input.file)).unwrap(), b"abc");
        input.file = "truncated.webm".into();
        input.size = Some(100);
        assert!(download(&client, &input, &dir).is_err());
        server.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn merges_real_takes_to_stereo_flac_with_trim_and_delay() {
        let Ok(bin) = ffmpeg() else { return };
        let dir = std::env::temp_dir().join(format!("studio-merge-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let mut inputs = fixture().inputs().unwrap();
        for (i, (fmt, codec)) in [("webm", "libopus"), ("mp4", "aac")].iter().enumerate() {
            assert!(Command::new(&bin)
                .current_dir(&dir)
                .args([
                    "-nostdin",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=1",
                    "-c:a",
                    codec,
                    "-f",
                    fmt,
                    &inputs[i].file
                ])
                .status()
                .unwrap()
                .success());
        }
        inputs[1].delay = 600;
        inputs[1].trim = Some(400);
        mix(&bin, &dir, &inputs).unwrap();
        let flac = fs::read(dir.join("merged.flac")).unwrap();
        assert_eq!(&flac[..4], b"fLaC");
        // FLAC STREAMINFO contains 20 bits of sample rate, 3 of channel
        // count minus one, 5 of bit depth minus one and 36 of sample count.
        let info = u64::from_be_bytes(flac[18..26].try_into().unwrap());
        assert_eq!(info >> 44, 48000);
        assert_eq!((info >> 41) & 7, 1);
        assert_eq!(info & ((1 << 36) - 1), 48000);
        fs::remove_dir_all(dir).unwrap();
    }
}
