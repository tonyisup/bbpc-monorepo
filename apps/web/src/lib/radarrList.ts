import type { CompleteEpisode } from "@/types/episode";

/**
 * One entry in a Radarr "Custom Lists" import list. Radarr reads only `id`
 * (the TMDB id) and ignores entries without a positive one; `title` is there
 * for people reading the feed.
 */
export type RadarrListMovie = { id: number; title: string };

/**
 * Map an episode's assignments to a Radarr custom list: movies without a
 * TMDB id are skipped and a movie assigned more than once appears once.
 */
export function toRadarrList(
  episode: Pick<CompleteEpisode, "assignments"> | null
): RadarrListMovie[] {
  const seen = new Set<number>();
  const movies: RadarrListMovie[] = [];
  for (const { movie } of episode?.assignments ?? []) {
    const tmdbId = movie.tmdbId;
    if (typeof tmdbId !== "number" || tmdbId <= 0 || seen.has(tmdbId)) {
      continue;
    }
    seen.add(tmdbId);
    movies.push({ id: tmdbId, title: movie.title });
  }
  return movies;
}
