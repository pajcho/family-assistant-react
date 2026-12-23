import { describe, expect, it } from "vitest";

import { ageOnOccurrence } from "../birthday";

describe("ageOnOccurrence", () => {
  it("reads an age off the occurrence year, not off today", () => {
    expect(ageOnOccurrence("1958-10-14", "2026-10-14")).toBe(68);
    expect(ageOnOccurrence("2026-10-14", "2026-10-14")).toBeNull();
  });
});
