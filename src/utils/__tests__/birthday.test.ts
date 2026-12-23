import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ageOnOccurrence, birthdayLabel, nextAge } from "../birthday";

describe("ageOnOccurrence", () => {
  it.each([
    ["a first birthday", "2025-08-04", "2026-08-04", 1],
    ["a birthday years back", "1984-08-04", "2025-08-04", 41],
    ["a birthday years ahead", "2025-08-04", "2028-08-04", 3],
    ["Feb 28, for someone born on Feb 29", "2024-02-29", "2027-02-28", 3],
  ])("reads the age off the occurrence year: %s", (_label, birthDate, occurrence, age) => {
    expect(ageOnOccurrence(birthDate, occurrence)).toBe(age);
  });

  it("has no age on the day of birth", () => {
    expect(ageOnOccurrence("2026-08-04", "2026-08-04")).toBeNull();
    expect(birthdayLabel("2026-08-04", "2026-08-04")).toBe("rođendan");
  });
});

describe("nextAge", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Born 2025-08-04. The whole of the birthday belongs to that birthday; the
  // one after it takes over only at the next midnight.
  it.each([
    ["the evening before", new Date(2026, 7, 3, 23, 59), 1],
    ["midnight on the day", new Date(2026, 7, 4, 0, 0), 1],
    ["the last minute of the day", new Date(2026, 7, 4, 23, 59), 1],
    ["the day after", new Date(2026, 7, 5, 0, 0), 2],
  ])("%s", (_label, now, age) => {
    vi.setSystemTime(now);
    expect(nextAge("2025-08-04")).toBe(age);
  });
});
