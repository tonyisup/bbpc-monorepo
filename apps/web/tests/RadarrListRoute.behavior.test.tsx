import { beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({ next: vi.fn() }));
vi.mock("@/server/convex/episodes", () => ({
  getNextScheduledEpisode: mocks.next,
}));
import { GET } from "@/app/api/radarr/next-assignments/route";

const assignment = (id: string, title: string, tmdbId: number | null) => ({
  id: `assignment-${id}`,
  type: "HOMEWORK",
  playable: true,
  slug: null,
  user: { id: "user-1", name: "Tony", image: null },
  movie: {
    id: `movie-${id}`,
    title,
    year: 1995,
    poster: null,
    url: "https://www.themoviedb.org/movie/1",
    tmdbId,
  },
});

beforeEach(() => mocks.next.mockReset());

test("lists the next scheduled episode's assigned movies as a Radarr custom list", async () => {
  mocks.next.mockResolvedValueOnce({
    assignments: [
      assignment("a", "Bad Boys", 9737),
      assignment("b", "No TMDB match", null),
      assignment("c", "Bad Boys again", 9737),
      assignment("d", "Heat", 949),
    ],
  });

  const response = await GET();

  expect(mocks.next).toHaveBeenCalledOnce();
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe(
    "public, s-maxage=300, stale-while-revalidate=600"
  );
  expect(await response.json()).toEqual([
    { id: 9737, title: "Bad Boys" },
    { id: 949, title: "Heat" },
  ]);
});

test("returns an empty list when no episode is scheduled", async () => {
  mocks.next.mockResolvedValueOnce(null);

  const response = await GET();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([]);
});

test("fails with 503 instead of an empty list when Convex is unavailable", async () => {
  mocks.next.mockRejectedValueOnce(new Error("convex down"));

  const response = await GET();

  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: "The assignment list is unavailable.",
  });
});
