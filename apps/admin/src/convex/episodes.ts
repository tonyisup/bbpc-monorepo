import { api } from "@tonyisup/bbpc-convex-api";
import { documentId } from "@tonyisup/bbpc-convex-api/contracts";
import type { ConvexReactClient } from "convex/react";

import { z } from "zod";

import { BBPC_CLIENT_API_VERSION } from "./identity";

const episodeMovieSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  year: z.number(),
  poster: z.string().nullable(),
  url: z.string(),
  tmdbId: z.number().nullable(),
});

const episodeShowSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  year: z.number(),
  poster: z.string().nullable(),
  url: z.string(),
});

const episodeUserSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable(),
  image: z.string().nullable(),
});

const episodeAssignmentSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["HOMEWORK", "EXTRA_CREDIT", "BONUS"]),
  playable: z.boolean(),
  slug: z.string().nullable(),
  user: episodeUserSchema,
  movie: episodeMovieSchema,
});

const episodeExtraSchema = z
  .object({
    id: z.string().min(1),
    review: z.object({
      id: z.string().min(1),
      movie: episodeMovieSchema.nullable(),
      show: episodeShowSchema.nullable(),
    }),
  })
  .superRefine((extra, context) => {
    if ((extra.review.movie === null) === (extra.review.show === null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "An episode extra must have exactly one media target.",
      });
    }
  });

const episodeLinkSchema = z.object({
  id: z.string().min(1),
  url: z.string().url(),
  text: z.string(),
});

export const adminEpisodeSummarySchema = z.object({
  id: z.string().min(1),
  number: z.number(),
  title: z.string(),
  recording: z.string().nullable(),
  date: z.string().nullable(),
  description: z.string().nullable(),
  status: z.string().nullable(),
  slug: z.string().nullable(),
  assignments: z.array(episodeAssignmentSchema),
  extras: z.array(episodeExtraSchema),
  links: z.array(episodeLinkSchema),
});

const episodesPageSchema = z.object({
  page: z.array(adminEpisodeSummarySchema),
  isDone: z.boolean(),
  continueCursor: z.string(),
  splitCursor: z.string().nullable().optional(),
  pageStatus: z
    .enum(["SplitRecommended", "SplitRequired"])
    .nullable()
    .optional(),
});

const listEpisodesReference = api.episodes.admin.listPage;

const searchEpisodesReference = api.episodes.public.search;

const createEpisodeReference = api.episodes.admin.createEpisode;

const updateEpisodeReference = api.episodes.admin.updateEpisode;

export const ADMIN_EPISODES_PAGE_SIZE = 20;

export type ConvexAdminEpisode = z.infer<typeof adminEpisodeSummarySchema>;

export interface EpisodeDateRange {
  dateFrom?: string;
  dateTo?: string;
}

export interface EpisodeSort {
  sortBy: "number" | "date";
  sortDirection: "asc" | "desc";
}

export interface ConvexAdminEpisodesPage {
  episodes: ConvexAdminEpisode[];
  isDone: boolean;
  continueCursor: string;
}

export async function loadConvexAdminEpisodesPage(
  client: ConvexReactClient,
  cursor: string | null,
  options: EpisodeDateRange & Partial<EpisodeSort> = {}
): Promise<ConvexAdminEpisodesPage> {
  const result = episodesPageSchema.parse(
    await client.query(listEpisodesReference, {
      ...options,
      paginationOpts: {
        cursor,
        numItems: ADMIN_EPISODES_PAGE_SIZE,
      },
    })
  );
  return {
    episodes: result.page,
    isDone: result.isDone,
    continueCursor: result.continueCursor,
  };
}

/** Load every authenticated catalog page for listener-style metadata matching. */
export async function loadConvexAdminEpisodeSearchCatalog(
  client: ConvexReactClient,
  signal: AbortSignal,
  dateRange: EpisodeDateRange = {}
): Promise<ConvexAdminEpisode[]> {
  const episodes = new Map<string, ConvexAdminEpisode>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    signal.throwIfAborted();
    const result = await loadConvexAdminEpisodesPage(client, cursor, dateRange);
    signal.throwIfAborted();
    for (const episode of result.episodes) episodes.set(episode.id, episode);
    if (result.isDone) return [...episodes.values()];
    if (!result.continueCursor || seenCursors.has(result.continueCursor)) {
      throw new Error("Episode catalog pagination did not advance.");
    }
    seenCursors.add(result.continueCursor);
    cursor = result.continueCursor;
  }
}

const transcriptSearchSchema = z.object({
  results: z
    .array(
      z.object({
        episode: adminEpisodeSummarySchema,
        passages: z
          .array(
            z.object({
              start: z.number().finite().nonnegative(),
              end: z.number().finite().nonnegative(),
              text: z.string(),
            })
          )
          .max(3),
      })
    )
    .max(20),
  limited: z.boolean(),
});

export async function searchConvexAdminEpisodeTranscripts(
  client: ConvexReactClient,
  query: string,
  dateRange: EpisodeDateRange = {}
) {
  return transcriptSearchSchema.parse(
    await client.query(api.episodes.transcripts.search, { query, ...dateRange })
  );
}

/** The highest episode number in the catalog, or null when it is empty. */
export async function loadLatestConvexAdminEpisodeNumber(
  client: ConvexReactClient
): Promise<number | null> {
  const result = episodesPageSchema.parse(
    await client.query(listEpisodesReference, {
      sortBy: "number",
      sortDirection: "desc",
      paginationOpts: { cursor: null, numItems: 1 },
    })
  );
  return result.page[0]?.number ?? null;
}

/** The episode was created, but its date could not be saved afterwards. */
export class EpisodeDateNotSavedError extends Error {
  constructor(
    readonly episode: ConvexAdminEpisode,
    cause: unknown
  ) {
    super("The episode was created without its date.", { cause });
    this.name = "EpisodeDateNotSavedError";
  }
}

export async function createConvexAdminEpisode(
  client: ConvexReactClient,
  input: { number: number; title: string; date?: string }
): Promise<ConvexAdminEpisode> {
  const episode = adminEpisodeSummarySchema.parse(
    await client.mutation(createEpisodeReference, {
      clientApiVersion: BBPC_CLIENT_API_VERSION,
      number: input.number,
      title: input.title,
    })
  );
  if (input.date === undefined) return episode;
  // Creation takes no date, so set it on the new pending episode right after.
  try {
    return adminEpisodeSummarySchema.parse(
      await client.mutation(updateEpisodeReference, {
        clientApiVersion: BBPC_CLIENT_API_VERSION,
        id: documentId("episodes", episode.id),
        date: input.date,
      })
    );
  } catch (error) {
    throw new EpisodeDateNotSavedError(episode, error);
  }
}

export async function searchConvexAdminEpisodes(
  client: ConvexReactClient,
  query: string
): Promise<ConvexAdminEpisode[]> {
  return z
    .array(adminEpisodeSummarySchema)
    .parse(await client.query(searchEpisodesReference, { query, limit: 10 }));
}
