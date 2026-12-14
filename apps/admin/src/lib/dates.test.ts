import { describe, expect, test } from "vitest";

import { addDaysToPlainDate } from "./dates";

describe("addDaysToPlainDate", () => {
  test("adds a week across month and year boundaries", () => {
    expect(addDaysToPlainDate("2026-12-07", 7)).toBe("2026-12-14");
    expect(addDaysToPlainDate("2026-12-28", 7)).toBe("2027-01-04");
    expect(addDaysToPlainDate("2028-02-25", 7)).toBe("2028-03-03");
  });
});
