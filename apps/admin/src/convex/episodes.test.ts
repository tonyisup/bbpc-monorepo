import type { ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import { describe, expect, test, vi } from "vitest";

import { BBPC_CLIENT_API_VERSION } from "./identity";
import {
  ADMIN_EPISODES_PAGE_SIZE,
  EpisodeDateNotSavedError,
  createConvexAdminEpisode,
  loadConvexAdminEpisodesPage,
  loadLatestConvexAdminEpisodeNumber,
  loadConvexAdminEpisodeSearchCatalog,
  searchConvexAdminEpisodeTranscripts,
  searchConvexAdminEpisodes,
} from "./episodes";

const episode = {
  id: "episode-1",
  number: 123,
  title: "Episode",
  recording: null,
  date: "2026-07-24",
  description: null,
  status: "pending",
  slug: "episode-123",
  assignments: [],
  extras: [],
  links: [],
};

describe("Convex admin episode catalog adapter", () => {
  test("validates native pagination and versions creation", async () => {
    const query = vi.fn().mockResolvedValue({
      page: [episode],
      isDone: true,
      continueCursor: "done",
    });
    const mutation = vi.fn().mockResolvedValue(episode);
    const client = { query, mutation } as unknown as ConvexReactClient;

    await expect(loadConvexAdminEpisodesPage(client, null)).resolves.toEqual({
      episodes: [episode],
      isDone: true,
      continueCursor: "done",
    });
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      paginationOpts: {
        cursor: null,
        numItems: ADMIN_EPISODES_PAGE_SIZE,
      },
    });
    const listCall = query.mock.calls[0];
    if (listCall === undefined) {
      throw new Error("Expected the episode list query to run.");
    }
    expect(getFunctionName(listCall[0])).toBe("episodes/admin:listPage");

    await expect(
      createConvexAdminEpisode(client, {
        number: episode.number,
        title: episode.title,
      })
    ).resolves.toEqual(episode);
    expect(mutation).toHaveBeenCalledWith(expect.anything(), {
      clientApiVersion: BBPC_CLIENT_API_VERSION,
      number: episode.number,
      title: episode.title,
    });
  });

  test("loads the latest episode number from the top of the number index", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ page: [episode], isDone: false, continueCursor: "next" })
      .mockResolvedValueOnce({ page: [], isDone: true, continueCursor: "done" });
    const client = { query } as unknown as ConvexReactClient;

    await expect(loadLatestConvexAdminEpisodeNumber(client)).resolves.toBe(123);
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      sortBy: "number",
      sortDirection: "desc",
      paginationOpts: { cursor: null, numItems: 1 },
    });
    await expect(loadLatestConvexAdminEpisodeNumber(client)).resolves.toBeNull();
  });

  test("sets the date on a newly created episode", async () => {
    const dated = { ...episode, date: "2026-12-14" };
    const mutation = vi
      .fn()
      .mockResolvedValueOnce({ ...episode, date: null })
      .mockResolvedValueOnce(dated);
    const client = { mutation } as unknown as ConvexReactClient;

    await expect(
      createConvexAdminEpisode(client, {
        number: episode.number,
        title: "Next",
        date: "2026-12-14",
      })
    ).resolves.toEqual(dated);
    const updateCall = mutation.mock.calls[1];
    if (updateCall === undefined) {
      throw new Error("Expected the date update to run.");
    }
    expect(getFunctionName(updateCall[0])).toBe("episodes/admin:updateEpisode");
    expect(updateCall[1]).toEqual({
      clientApiVersion: BBPC_CLIENT_API_VERSION,
      id: episode.id,
      date: "2026-12-14",
    });
  });

  test("reports a created episode whose date could not be saved", async () => {
    const created = { ...episode, date: null };
    const mutation = vi
      .fn()
      .mockResolvedValueOnce(created)
      .mockRejectedValueOnce(new Error("offline"));
    const client = { mutation } as unknown as ConvexReactClient;

    const failure = await createConvexAdminEpisode(client, {
      number: episode.number,
      title: "Next",
      date: "2026-12-14",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EpisodeDateNotSavedError);
    expect((failure as EpisodeDateNotSavedError).episode).toEqual(created);
  });

  test("rejects drifted episode relationship collections", async () => {
    const query = vi.fn().mockResolvedValue({
      page: [{ ...episode, assignments: null }],
      isDone: true,
      continueCursor: "done",
    });
    const client = { query } as unknown as ConvexReactClient;

    await expect(loadConvexAdminEpisodesPage(client, null)).rejects.toThrow();
  });

  test("passes sorting and date filters through to subsequent pages", async () => {
    const query = vi.fn().mockResolvedValue({
      page: [episode],
      isDone: true,
      continueCursor: "done",
    });
    const client = { query } as unknown as ConvexReactClient;
    await loadConvexAdminEpisodesPage(client, "next-page", {
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      sortBy: "date",
      sortDirection: "asc",
    });
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      sortBy: "date",
      sortDirection: "asc",
      paginationOpts: { cursor: "next-page", numItems: ADMIN_EPISODES_PAGE_SIZE },
    });
  });

  test("validates bounded episode target search", async () => {
    const query = vi.fn().mockResolvedValue([episode]);
    const client = { query } as unknown as ConvexReactClient;

    await expect(searchConvexAdminEpisodes(client, "episode")).resolves.toEqual(
      [episode]
    );
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      query: "episode",
      limit: 10,
    });
  });

  test("search catalog follows every admin page and deduplicates canonical IDs", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        page: [episode],
        isDone: false,
        continueCursor: "next",
      })
      .mockResolvedValueOnce({
        page: [episode, { ...episode, id: "episode-2", status: "recording" }],
        isDone: true,
        continueCursor: "done",
      });
    const client = { query } as unknown as ConvexReactClient;
    const result = await loadConvexAdminEpisodeSearchCatalog(
      client,
      new AbortController().signal
    );
    expect(result.map((row) => row.id)).toEqual(["episode-1", "episode-2"]);
    expect(query.mock.calls.map((call) => getFunctionName(call[0]))).toEqual([
      "episodes/admin:listPage",
      "episodes/admin:listPage",
    ]);
    expect(query.mock.calls[1]?.[1].paginationOpts.cursor).toBe("next");
  });

  test("preserves date bounds through every catalog page and transcript search", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        page: [episode],
        isDone: false,
        continueCursor: "next",
      })
      .mockResolvedValueOnce({ page: [], isDone: true, continueCursor: "done" });
    const client = { query } as unknown as ConvexReactClient;
    const dateRange = { dateFrom: "2026-09-01", dateTo: "2026-09-15" };
    await loadConvexAdminEpisodeSearchCatalog(
      client,
      new AbortController().signal,
      dateRange
    );
    expect(query.mock.calls.map((call) => call[1])).toEqual([
      {
        ...dateRange,
        paginationOpts: { cursor: null, numItems: ADMIN_EPISODES_PAGE_SIZE },
      },
      {
        ...dateRange,
        paginationOpts: { cursor: "next", numItems: ADMIN_EPISODES_PAGE_SIZE },
      },
    ]);
    query.mockResolvedValueOnce({ results: [], limited: false });
    await searchConvexAdminEpisodeTranscripts(client, "hello", dateRange);
    expect(query).toHaveBeenLastCalledWith(expect.anything(), {
      query: "hello",
      ...dateRange,
    });
  });

  test("rejects incomplete catalogs and stops pagination after cancellation", async () => {
    const query = vi
      .fn()
      .mockResolvedValue({
        page: [episode],
        isDone: false,
        continueCursor: "repeated",
      });
    const client = { query } as unknown as ConvexReactClient;
    await expect(
      loadConvexAdminEpisodeSearchCatalog(client, new AbortController().signal)
    ).rejects.toThrow("did not advance");
    expect(query).toHaveBeenCalledTimes(2);
    const controller = new AbortController();
    query.mockImplementationOnce(async () => {
      controller.abort();
      return { page: [episode], isDone: false, continueCursor: "next" };
    });
    await expect(
      loadConvexAdminEpisodeSearchCatalog(client, controller.signal)
    ).rejects.toThrow();
    expect(query).toHaveBeenCalledTimes(3);
  });

  test("validates the existing transcript search contract and canonical episode ID", async () => {
    const response = {
      results: [{ episode, passages: [{ start: 65, end: 80, text: "Hello" }] }],
      limited: true,
    };
    const query = vi.fn().mockResolvedValue(response);
    const client = { query } as unknown as ConvexReactClient;
    await expect(
      searchConvexAdminEpisodeTranscripts(client, "hello")
    ).resolves.toEqual(response);
    expect(getFunctionName(query.mock.calls[0]?.[0])).toBe(
      "episodes/transcripts:search"
    );
    query.mockResolvedValue({
      ...response,
      results: [{ episode, passages: [{ start: -1, end: 80, text: "Hello" }] }],
    });
    await expect(
      searchConvexAdminEpisodeTranscripts(client, "hello")
    ).rejects.toThrow();
  });
});
