import React from "react";
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  client: {},
  load: vi.fn(),
  writeText: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));
vi.mock("convex/react", () => ({ useConvex: () => mocks.client }));
vi.mock("@/convex/episodeDetails", () => ({
  loadConvexAdminEpisodeTranscript: mocks.load,
}));

import { EpisodeTranscript } from "./EpisodeTranscript";

const transcript = {
  hash: "hash",
  version: "passages-v1",
  passageCount: 2,
  updatedAt: Date.UTC(2026, 10, 30, 18),
  passages: [
    { start: 5, end: 3730, text: "Welcome back. Tonight we watch Heat." },
    { start: 3725, end: 3740, text: "Tonight we watch Heat. Pacino yells." },
  ],
};

let renderer: ReactTestRenderer;

function nodeText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(nodeText).join("");
}

function pageText(): string {
  return nodeText(renderer.root);
}

async function render(props: { isPublished?: boolean } = {}) {
  await act(async () => {
    renderer = create(
      <EpisodeTranscript
        episodeId="episode-1"
        isPublished={props.isPublished ?? true}
        revision={0}
      />
    );
  });
}

function button(label: string): ReactTestInstance {
  return renderer.root.find(
    (node) => node.type === "button" && nodeText(node).includes(label)
  );
}

beforeEach(() => {
  mocks.load.mockResolvedValue(transcript);
  mocks.writeText.mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: mocks.writeText } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("shows the passages with timestamps and without repeated boundary text", async () => {
  await render();

  expect(mocks.load).toHaveBeenCalledWith(mocks.client, "episode-1");
  const rows = renderer.root.findAll((node) => node.type === "li");
  expect(rows.map(nodeText)).toEqual([
    "0:05Welcome back. Tonight we watch Heat.",
    "1:02:05Pacino yells.",
  ]);
  expect(pageText()).toContain("2 passages");
  expect(pageText()).not.toContain("public transcript search");
});

test("filters and highlights passages that match the search", async () => {
  await render();
  const input = renderer.root.find(
    (node) =>
      node.props["aria-label"] === "Find in transcript" && node.type === "input"
  );

  await act(async () => {
    (input.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "pacino" },
    });
  });

  expect(renderer.root.findAll((node) => node.type === "li")).toHaveLength(1);
  expect(renderer.root.findByType("mark").children).toEqual(["Pacino"]);
  expect(pageText()).toContain("1 of 2 passages match.");
});

test("copies the readable transcript with timestamps", async () => {
  await render();

  await act(async () => {
    (button("Copy transcript").props.onClick as () => void)();
  });

  expect(mocks.writeText).toHaveBeenCalledWith(
    "[0:05] Welcome back. Tonight we watch Heat.\n\n[1:02:05] Pacino yells."
  );
  expect(mocks.toastSuccess).toHaveBeenCalledWith("Transcript copied.");
});

test("explains a missing transcript and notes unpublished search visibility", async () => {
  mocks.load.mockResolvedValueOnce(null);
  await render();
  expect(pageText()).toContain("This episode has no transcript yet.");

  mocks.load.mockResolvedValueOnce(transcript);
  await render({ isPublished: false });
  expect(pageText()).toContain(
    "It stays out of public transcript search until the episode is published."
  );
});

test("offers a retry when loading fails", async () => {
  mocks.load.mockRejectedValueOnce(new Error("offline"));
  await render();
  expect(pageText()).toContain("The transcript could not be loaded.");

  await act(async () => {
    (button("Retry").props.onClick as () => void)();
  });

  expect(mocks.load).toHaveBeenCalledTimes(2);
  expect(renderer.root.findAll((node) => node.type === "li")).toHaveLength(2);
});
