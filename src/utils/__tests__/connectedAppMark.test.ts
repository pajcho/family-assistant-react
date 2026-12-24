import { describe, expect, it } from "vitest";

import { occurrenceChangeCaption } from "@/utils/connectedAppMark";

describe("occurrenceChangeCaption", () => {
  it("names the member and the connected app for a cancel made through one", () => {
    expect(
      occurrenceChangeCaption({
        action: "cancel",
        author: "Nikola",
        viaConnectedApp: true,
        when: "pre 2 sata",
      }),
    ).toBe("Otkazano: Nikola · preko povezane aplikacije · pre 2 sata");
  });

  it("names only the member for a move made in the app", () => {
    expect(
      occurrenceChangeCaption({
        action: "reschedule",
        author: "Marija",
        viaConnectedApp: false,
        when: "pre 1 dan",
      }),
    ).toBe("Pomereno: Marija · pre 1 dan");
  });

  it("drops the name when the author is unknown", () => {
    expect(
      occurrenceChangeCaption({
        action: "cancel",
        author: null,
        viaConnectedApp: false,
        when: "pre 3 dana",
      }),
    ).toBe("Otkazano · pre 3 dana");
  });
});
