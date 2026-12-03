export interface TranscriptPassage {
  start: number;
  end: number;
  text: string;
}

/**
 * Drop the text each stored passage repeats from the one before it.
 *
 * The importer carries the last source segment of a passage into the next one
 * so search hits keep their context. Read straight through, that repeats a
 * sentence at every boundary. The repeat is the longest word-aligned prefix of
 * a passage that also ends the previous passage, and only passages whose time
 * ranges overlap can share one.
 */
export function readableTranscript(
  passages: readonly TranscriptPassage[]
): TranscriptPassage[] {
  return passages.map((passage, index) => {
    const previous = index === 0 ? undefined : passages[index - 1];
    if (previous === undefined || passage.start > previous.end) {
      return passage;
    }
    let repeated = 0;
    for (
      let boundary = passage.text.indexOf(" ");
      boundary !== -1;
      boundary = passage.text.indexOf(" ", boundary + 1)
    ) {
      const prefix = passage.text.slice(0, boundary);
      if (previous.text === prefix || previous.text.endsWith(` ${prefix}`)) {
        repeated = boundary + 1;
      }
    }
    return repeated === 0
      ? passage
      : { ...passage, text: passage.text.slice(repeated) };
  });
}

/** Split text into plain and matching runs for case-insensitive highlighting. */
export function highlightRuns(
  text: string,
  query: string
): { text: string; match: boolean }[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) {
    return [{ text, match: false }];
  }
  const haystack = text.toLocaleLowerCase();
  // Lowercasing can change length for a few scripts; fall back to no marks.
  if (haystack.length !== text.length) {
    return [{ text, match: haystack.includes(needle) }];
  }
  const runs: { text: string; match: boolean }[] = [];
  let from = 0;
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    if (at > from) runs.push({ text: text.slice(from, at), match: false });
    runs.push({ text: text.slice(at, at + needle.length), match: true });
    from = at + needle.length;
  }
  if (from < text.length) runs.push({ text: text.slice(from), match: false });
  return runs;
}

/** Return whether a passage contains the query, ignoring case. */
export function passageMatches(text: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return needle.length === 0 || text.toLocaleLowerCase().includes(needle);
}
