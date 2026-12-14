import { formatTranscriptTime } from "@bbpc/episode-search";
import { useConvex } from "convex/react";
import { Clipboard, Loader2, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  type ConvexAdminEpisodeTranscript,
  loadConvexAdminEpisodeTranscript,
} from "@/convex/episodeDetails";
import { formatInstantLocal } from "@/lib/dates";

import { Button } from "../ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../ui/card";
import { Input } from "../ui/input";
import {
  highlightRuns,
  passageMatches,
  readableTranscript,
} from "./episodeTranscriptModel";

type TranscriptState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "loaded"; transcript: ConvexAdminEpisodeTranscript | null };

/**
 * Read-only view of an episode's imported transcript. It loads the first time
 * the tab opens and again whenever the page refreshes.
 */
export function EpisodeTranscript({
  episodeId,
  isPublished,
  revision,
}: {
  episodeId: string;
  isPublished: boolean;
  revision: number;
}) {
  const convex = useConvex();
  const [state, setState] = useState<TranscriptState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    void loadConvexAdminEpisodeTranscript(convex, episodeId)
      .then((transcript) => {
        if (active) setState({ kind: "loaded", transcript });
      })
      .catch(() => {
        if (active) setState({ kind: "failed" });
      });
    return () => {
      active = false;
    };
  }, [attempt, convex, episodeId, revision]);

  const passages = useMemo(
    () =>
      state.kind === "loaded" && state.transcript !== null
        ? readableTranscript(state.transcript.passages)
        : [],
    [state]
  );
  const visible = useMemo(
    () =>
      passages
        .map((passage, index) => ({ ...passage, index }))
        .filter((passage) => passageMatches(passage.text, query)),
    [passages, query]
  );

  if (state.kind === "loading") {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (state.kind === "failed") {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-4 py-10 text-center">
          <p className="text-sm text-muted-foreground">
            The transcript could not be loaded.
          </p>
          <Button
            className="gap-2"
            onClick={() => setAttempt((value) => value + 1)}
            variant="outline"
          >
            <RefreshCw className="h-4 w-4" />
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { transcript } = state;
  if (transcript === null) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Transcript</CardTitle>
          <CardDescription>
            This episode has no transcript yet. Transcripts are imported by the
            episode pipeline.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const filtering = query.trim().length > 0;

  return (
    <Card>
      <CardHeader className="gap-4 md:flex-row md:items-start md:justify-between md:space-y-0">
        <div className="space-y-1.5">
          <CardTitle>Transcript</CardTitle>
          <CardDescription>
            {transcript.passageCount} passages, imported{" "}
            {formatInstantLocal(new Date(transcript.updatedAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
            . Read-only here; the pipeline replaces it on re-import.
            {!isPublished &&
              " It stays out of public transcript search until the episode is published."}
          </CardDescription>
        </div>
        <Button
          className="shrink-0 gap-2"
          onClick={() => {
            const text = passages
              .map(
                (passage) =>
                  `[${formatTranscriptTime(passage.start)}] ${passage.text}`
              )
              .join("\n\n");
            void navigator.clipboard
              .writeText(text)
              .then(() => toast.success("Transcript copied."))
              .catch(() => toast.error("The transcript could not be copied."));
          }}
          variant="outline"
        >
          <Clipboard className="h-4 w-4" />
          Copy transcript
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Find in transcript"
            className="pl-9"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find in transcript"
            value={query}
          />
        </div>
        {filtering && (
          <p aria-live="polite" className="text-sm text-muted-foreground">
            {visible.length} of {passages.length} passages match.
          </p>
        )}
        <ol className="max-h-[70vh] divide-y overflow-y-auto rounded-xl border">
          {visible.map((passage) => (
            <li
              className="grid grid-cols-[4.5rem_1fr] gap-3 p-4 text-sm"
              key={passage.index}
            >
              <span className="pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {formatTranscriptTime(passage.start)}
              </span>
              <p className="whitespace-pre-wrap leading-relaxed">
                {highlightRuns(passage.text, query).map((run, index) =>
                  run.match ? (
                    <mark
                      className="rounded-sm bg-amber-200 px-0.5 text-foreground"
                      key={index}
                    >
                      {run.text}
                    </mark>
                  ) : (
                    run.text
                  )
                )}
              </p>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}
