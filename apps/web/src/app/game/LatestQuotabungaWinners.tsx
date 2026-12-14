"use client";

import Link from "next/link";
import { useState } from "react";

import { quoted } from "@/lib/quotabungaArchive";
import { getEpisodePath } from "@/lib/routes";
import type { QuotabungaEntry, QuotabungaRound } from "@/types/quotabunga";

import { useClipPlayback } from "./quotabunga/ClipPlayback";
import { EntryByline, PlaceBadge } from "./quotabunga/QuotabungaParts";
import { ClipButton, ClipPlayer } from "./quotabunga/QuoteClip";

/**
 * The newest Quotabunga round's placed quotes, folded away like the season
 * standings so the current round stays near the top of the game page.
 */
export function LatestQuotabungaWinners({
  round,
  placed,
}: {
  round: QuotabungaRound;
  placed: QuotabungaEntry[];
}) {
  const [isOpen, setIsOpen] = useState(false);
  const playback = useClipPlayback();
  const { episode } = round;
  const episodeLabel = `Ep. ${episode.number}, ${episode.title}`;

  return (
    <details
      className="bbpc-panel overflow-hidden"
      open={isOpen}
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 px-4 text-lg font-bold text-white hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 [&::-webkit-details-marker]:hidden">
        <span>
          Latest Quotabunga winners
          <span className="ml-2 text-sm font-medium text-zinc-400">
            · Ep. {episode.number}
          </span>
        </span>
        <span className="shrink-0 text-sm font-medium text-zinc-400">
          {isOpen ? "Hide quotes" : "Show quotes"}
        </span>
      </summary>
      {isOpen && (
        <div className="border-t border-white/10 px-4 pb-2 pt-3 sm:px-5">
          <p className="text-[13px] text-zinc-400">
            {episode.slug === null ? (
              episodeLabel
            ) : (
              <Link
                href={getEpisodePath(episode.slug)}
                className="rounded underline decoration-white/30 underline-offset-4 hover:decoration-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
              >
                {episodeLabel}
              </Link>
            )}
          </p>
          <ol role="list" className="mt-1">
            {placed.map((entry) => {
              const key = `game:${entry.id}`;
              const playing = playback.playingKey === key;
              return (
                <li
                  key={entry.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-t border-white/[0.12] py-3 first:border-t-0 md:grid-cols-[6rem_minmax(0,1fr)_auto]"
                >
                  <div className="col-span-full md:col-span-1">
                    {entry.placement !== null && (
                      <PlaceBadge placement={entry.placement} />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="break-words text-[15px] font-medium leading-snug text-white">
                      {quoted(entry.quoteText)}
                    </p>
                    <EntryByline entry={entry} className="mt-0.5" />
                  </div>
                  <ClipButton
                    entry={entry}
                    playing={playing}
                    onToggle={() => playback.toggle(key)}
                  />
                  {playing && (
                    <ClipPlayer
                      entry={entry}
                      onStop={playback.stop}
                      className="col-span-full"
                    />
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </details>
  );
}
