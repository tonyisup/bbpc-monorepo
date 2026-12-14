import { describe, expect, test } from "vitest";

import {
  highlightRuns,
  passageMatches,
  readableTranscript,
} from "./episodeTranscriptModel";

describe("readableTranscript", () => {
  test("drops the segment a passage repeats from the one before it", () => {
    expect(
      readableTranscript([
        { start: 0, end: 10, text: "Welcome back. Tonight we watch Heat." },
        { start: 6, end: 20, text: "Tonight we watch Heat. It is long." },
        { start: 15, end: 30, text: "It is long. Very long." },
      ])
    ).toEqual([
      { start: 0, end: 10, text: "Welcome back. Tonight we watch Heat." },
      { start: 6, end: 20, text: "It is long." },
      { start: 15, end: 30, text: "Very long." },
    ]);
  });

  test("keeps text when passages do not overlap in time", () => {
    const passages = [
      { start: 0, end: 5, text: "Same words." },
      { start: 6, end: 9, text: "Same words. Again." },
    ];
    expect(readableTranscript(passages)).toEqual(passages);
  });

  test("only trims whole words", () => {
    const passages = [
      { start: 0, end: 5, text: "I love a hotdog" },
      { start: 4, end: 9, text: "dog days are here" },
    ];
    expect(readableTranscript(passages)).toEqual(passages);
  });
});

describe("highlightRuns", () => {
  test("marks every case-insensitive match", () => {
    expect(highlightRuns("Heat is heat.", "HEAT")).toEqual([
      { text: "Heat", match: true },
      { text: " is ", match: false },
      { text: "heat", match: true },
      { text: ".", match: false },
    ]);
  });

  test("returns the whole text unmarked for an empty query", () => {
    expect(highlightRuns("Heat", "  ")).toEqual([
      { text: "Heat", match: false },
    ]);
  });
});

test("passageMatches ignores case and blank queries", () => {
  expect(passageMatches("Pacino yells", "pacino")).toBe(true);
  expect(passageMatches("Pacino yells", "de niro")).toBe(false);
  expect(passageMatches("Pacino yells", " ")).toBe(true);
});
