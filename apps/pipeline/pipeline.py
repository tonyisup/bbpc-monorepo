import argparse
import contextlib
import os
import sys
from pathlib import Path

from azure.storage.blob import BlobServiceClient

from lib import clipper, cowork_handoff, cowork_headless, laughter_hints, movie_extractor, parser, publisher, review_clipper, run_checks, stage_journal, thumbnail, transcriber, transcript_importer
from lib.data_dir import require_data_dir
from lib.redaction import redact
from lib.runtime_config import get_azure_connection_string, load_config, secret_values
from lib.stage_status import STAGES

JOURNAL_DETAIL_CHARS = 500

def _resolve_episode(path_arg: str, episodes_dir: Path) -> Path:
    candidate = Path(path_arg).expanduser()
    if candidate.is_file():
        return candidate.resolve()

    within_dir = episodes_dir / path_arg
    if within_dir.is_file():
        return within_dir.resolve()

    raise SystemExit(f"Episode file not found: {path_arg}")


def _resolve_latest_episode_from_azure(episodes_dir: Path, container_name: str = "episodes") -> Path:
    connection_string = get_azure_connection_string()
    blob_service_client = BlobServiceClient.from_connection_string(connection_string)
    container_client = blob_service_client.get_container_client(container_name)

    blobs = [blob for blob in container_client.list_blobs() if getattr(blob, "name", "")]
    if not blobs:
        raise SystemExit(f"No blobs found in Azure container: {container_name}")

    latest_blob = max(blobs, key=lambda blob: blob.last_modified or 0)
    local_filename = Path(latest_blob.name).name
    local_episode_path = episodes_dir / local_filename
    episodes_dir.mkdir(parents=True, exist_ok=True)

    if not local_episode_path.is_file():
        blob_client = container_client.get_blob_client(latest_blob.name)
        with local_episode_path.open("wb") as f:
            f.write(blob_client.download_blob().readall())

    return local_episode_path.resolve()


def _should_run(stage: str, only: str | None, start: str | None = None) -> bool:
    if only is not None:
        return only == stage
    if start is not None:
        return STAGES.index(stage) >= STAGES.index(start)
    return True


def main() -> None:
    parser_obj = argparse.ArgumentParser(description="Podcast Content Factory Pipeline")
    parser_obj.add_argument(
        "episode",
        nargs="?",
        help="Path or filename of the episode (relative to episodes_dir). If omitted, uses latest episode from Azure.",
    )
    parser_obj.add_argument("--config", default="config.json", help="Path to config.json")
    parser_obj.add_argument("--only", choices=STAGES, help="Run a single pipeline stage")
    parser_obj.add_argument("--transcript", help="Optional override for transcript output path")
    parser_obj.add_argument("--fresh-transcript", action="store_true", help="Ignore any existing partial transcript")
    parser_obj.add_argument("--episode-id", help="Verified Convex episode ID for transcript import when filename-date lookup is unsuitable")
    parser_obj.add_argument("--confirm-complete", action="store_true", help="Confirm an existing transcript is complete for --only import_transcript")
    parser_obj.add_argument("--dry-run", action="store_true", help="Validate and inspect without writes; requires --only import_transcript")
    parser_obj.add_argument("--from", dest="from_stage", choices=STAGES, help="Run this stage and every stage after it (--from transcribe transcribes again)")
    parser_obj.add_argument("--no-cowork-headless", action="store_true", help="Stop for Cowork (exit 75) even when settings.cowork_headless is on")
    args = parser_obj.parse_args()
    if args.only and args.from_stage:
        parser_obj.error("--only and --from are mutually exclusive")
    if args.dry_run and args.only != "import_transcript":
        parser_obj.error("--dry-run requires --only import_transcript")
    if args.only == "import_transcript" and not args.confirm_complete:
        parser_obj.error("--only import_transcript requires --confirm-complete after reviewing the transcript")

    config_path = Path(args.config)
    config = load_config(config_path)
    require_data_dir()
    if args.no_cowork_headless:
        config.setdefault("settings", {})["cowork_headless"] = False

    episodes_dir = Path(config.get("paths", {}).get("episodes_dir", "./episodes")).expanduser().resolve()
    if args.episode:
        episode_path = _resolve_episode(args.episode, episodes_dir)
    else:
        episode_path = _resolve_latest_episode_from_azure(episodes_dir)
        # Unattended runs: skip finished episodes and resume ones handed to Cowork.
        status = cowork_handoff.episode_status(config, episode_path.stem)
        if status == cowork_handoff.STATUS_DONE:
            print(f"{episode_path.stem} is already processed; pass the episode explicitly to rerun it.")
            return
        if status == cowork_handoff.STATUS_AWAITING and not (args.only or args.from_stage):
            if cowork_handoff.outputs_ready(config, episode_path.stem):
                print(f"Cowork outputs ready for {episode_path.stem}; resuming from the movies stage.")
            elif cowork_headless.enabled(config):
                print(f"{episode_path.stem} is waiting for Cowork; resuming from the movies stage to run it headlessly.")
            else:
                print(f"{episode_path.stem} is waiting for Cowork; nothing to do yet.")
                sys.exit(cowork_handoff.EXIT_AWAITING_COWORK)
            args.from_stage = "movies"

    if _should_run("import_transcript", args.only, args.from_stage):
        transcript_importer.check_configuration()

    transcripts_dir = Path(config.get("paths", {}).get("transcripts_dir", "./transcripts")).expanduser().resolve()
    transcript_output_path = (
        Path(args.transcript).expanduser().resolve()
        if args.transcript
        else transcripts_dir / f"{episode_path.stem}.json"
    )

    print(f"Processing episode: {episode_path}")
    print(f"Transcript path: {transcript_output_path}")
    seo_output_path = Path(config.get("paths", {}).get("seo_dir", "./output/seo")).expanduser().resolve() / f"{episode_path.stem}.seo.json"

    context: dict = {
        "config": config,
        "config_path": config_path.resolve(),
        "episode_path": str(episode_path),
        "transcript_path": str(transcript_output_path),
        "seo_path": str(seo_output_path),
        "episode_id": args.episode_id,
        "transcript_complete": args.confirm_complete,
        "transcript_dry_run": args.dry_run,
    }

    try:
        _run_stages(args, context, episode_path, transcript_output_path)
    except cowork_handoff.AwaitingCowork as exc:
        cowork_handoff.mark_episode(
            config, episode_path.stem, cowork_handoff.STATUS_AWAITING,
            episodePath=str(episode_path), transcriptPath=context["transcript_path"],
            waitingOn=exc.stage,
        )
        print(f"{exc}\nRe-run with --from movies once Cowork has written its files.")
        sys.exit(cowork_handoff.EXIT_AWAITING_COWORK)
    except cowork_handoff.CoworkOutputInvalid as exc:
        cowork_handoff.mark_episode(
            config, episode_path.stem, cowork_handoff.STATUS_AWAITING,
            episodePath=str(episode_path), transcriptPath=context["transcript_path"],
            lastError=str(exc),
        )
        print(exc)
        sys.exit(cowork_handoff.EXIT_AWAITING_COWORK)

    if _should_run("publish", args.only, args.from_stage):
        cowork_handoff.mark_episode(config, episode_path.stem, cowork_handoff.STATUS_DONE)
    print("Pipeline complete.")


def _ensure_cowork_outputs(context: dict, episode_path: Path, stage: str) -> None:
    """Before the stage that reads missing Cowork files: note the laughs for Cowork and, with
    settings.cowork_headless on, write the files."""
    config, stem = context["config"], episode_path.stem
    if cowork_handoff.outputs_ready(config, stem):
        return
    if not Path(context["transcript_path"]).is_file():
        return  # nothing for Cowork to read; the stage decides what that means
    _write_laughter_hints(context, episode_path)
    if not cowork_headless.enabled(config):
        return
    # Recorded first: the validator finds the transcript through state.json, and
    # an interrupted run stays resumable.
    cowork_handoff.mark_episode(
        config, stem, cowork_handoff.STATUS_AWAITING,
        episodePath=str(episode_path), transcriptPath=context["transcript_path"],
        waitingOn=stage,
    )
    cowork_headless.run(config, stem, context["transcript_path"], context.get("config_path"))


def _write_laughter_hints(context: dict, episode_path: Path) -> None:
    """Write where the audio laughs, once, for Cowork (lib/laughter_hints.py). A hint never stops the run."""
    config, stem = context["config"], episode_path.stem
    path = laughter_hints.hints_path(config, stem)
    if not laughter_hints.enabled(config) or path.is_file():
        return
    if not episode_path.is_file():
        print(f"Laughter hints skipped: no audio at {episode_path}.")
        return
    print(f"Listening to {episode_path.name} for laughter, for Cowork...")
    try:
        hints = laughter_hints.detect(config, stem, episode_path)
    except Exception as exc:  # noqa: BLE001 - the detector is a hint, never a reason to stop
        print(f"Warning: laughter detection failed ({type(exc).__name__}: {exc}); Cowork works without it.")
        return
    if hints is not None:
        print(f"Laughter hints: {len(hints['moments'])} moments in {path}")


def _journal(context: dict, stem: str, stage: str, outcome: str, started: str, detail: str | None = None) -> None:
    """Write one journal line; a journal that cannot be written never stops the run or hides its error."""
    try:
        if detail:  # no .env value is ever written to the journal
            detail = redact(detail, secret_values(run_checks.CREDENTIAL_NAMES))[:JOURNAL_DETAIL_CHARS]
        stage_journal.record(context["config"], stem, stage, outcome, started_at=started, detail=detail)
    except Exception as exc:  # noqa: BLE001 - the journal is a record, never a reason to stop
        print(f"Warning: could not write the stage journal ({type(exc).__name__}).", file=sys.stderr)


@contextlib.contextmanager
def _journaled(context: dict, episode_path: Path, stage: str):
    """Run one stage and journal how it ended (lib/stage_journal.py)."""
    stem, started = episode_path.stem, stage_journal.now()
    try:
        yield
    except (cowork_handoff.AwaitingCowork, cowork_handoff.CoworkOutputInvalid) as exc:
        _journal(context, stem, stage, "awaiting_cowork", started, str(exc))
        raise
    except KeyboardInterrupt:
        _journal(context, stem, stage, "interrupted", started)
        raise
    except BaseException as exc:
        _journal(context, stem, stage, "failed", started, f"{type(exc).__name__}: {exc}")
        raise
    dry_run = stage == "import_transcript" and context.get("transcript_dry_run")
    _journal(context, stem, stage, "dry_run" if dry_run else "done", started)


def _run_stages(args, context: dict, episode_path: Path, transcript_output_path: Path) -> None:
    for stage in STAGES:
        if _should_run(stage, args.only, args.from_stage):
            with _journaled(context, episode_path, stage):
                _run_stage(stage, args, context, episode_path, transcript_output_path)


def _run_stage(stage: str, args, context: dict, episode_path: Path, transcript_output_path: Path) -> None:
    if stage == "transcribe":
        engine, model_name = transcriber.engine_from_settings(context["config"].get("settings", {}))
        print(f"[1/8] Transcribing with {engine} ({model_name})...")
        progress_file = os.environ.get("BACKFILL_PROGRESS_FILE")
        transcript_path = transcriber.run(
            context["episode_path"],
            output_path=str(transcript_output_path),
            resume=not args.fresh_transcript,
            engine=engine,
            model_name=model_name,
            progress_file=progress_file or None,
            require_complete=True,
            # Asking for this stage by name means transcribe again; a partial transcript still resumes.
            redo_complete="transcribe" in (args.only, args.from_stage),
        )
        context["transcript_path"] = transcript_path
        context["transcript_complete"] = True
        print(f"Transcript saved to {transcript_path}")

    elif stage == "import_transcript":
        print(f"[2/8] Importing transcript for {episode_path.name}...")
        transcript_importer.run(context)

    elif stage == "movies":
        print(f"[3/8] Extracting reviewed movies from {episode_path.name}...")
        _ensure_cowork_outputs(context, episode_path, "movies")
        movie_extractor.run(context)

    elif stage == "review_clip":
        print(f"[4/8] Creating movie review clips for {episode_path.name}...")
        review_clipper.run(context)

    elif stage == "parse":
        print(f"[5/8] Parsing {episode_path.name}...")
        _ensure_cowork_outputs(context, episode_path, "parse")
        parser.run(context)

    elif stage == "clip":
        print(f"[6/8] Clipping {episode_path.name}...")
        clipper.run(context)

    elif stage == "thumbnail":
        print(f"[7/8] Generating thumbnail for {episode_path.name}...")
        thumbnail.run(context)

    elif stage == "publish":
        print(f"[8/8] Publishing {episode_path.name}...")
        publisher.run(context)


if __name__ == "__main__":
    main()
