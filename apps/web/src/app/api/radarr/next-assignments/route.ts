import { NextResponse } from "next/server";

import { toRadarrList } from "@/lib/radarrList";
import { getNextScheduledEpisode } from "@/server/convex/episodes";

/**
 * Radarr "Custom Lists" feed: the movies assigned on the next scheduled
 * episode (status "next", or "recording" when that episode is newer), as
 * `[{ id: <TMDB id>, title }]`. Radarr pulls this URL itself, so the media
 * server needs no inbound access. The data is already public on the site,
 * so the route needs no key. Failures return 503, never an empty list,
 * because Radarr treats an empty 200 as "the list is now empty".
 */
export async function GET() {
  try {
    const episode = await getNextScheduledEpisode();
    return NextResponse.json(toRadarrList(episode), {
      headers: {
        "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
      },
    });
  } catch (error) {
    console.error("Radarr assignment list failed:", error);
    return NextResponse.json(
      { error: "The assignment list is unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
